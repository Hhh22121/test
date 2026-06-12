/**
 * localRouter.ts — LocalRouter implements RouterLike using the local quote engine.
 *
 * - Owns a PoolStateStore constructed from a SuiClient passed to the constructor.
 * - Precomputes all paths for each pair direction at construction time.
 * - quoteBest runs bestRoute over the precomputed paths and returns a CachedQuote
 *   whose quotedAt is the OLDEST pool-state timestamp on the winning route.
 * - ensureFresh force-refreshes all pools on a route's hops.
 * - buildLeg appends the route's swap legs (legs.ts) with a last-hop min-out.
 */

import type { Transaction, TransactionObjectArgument } from "@mysten/sui/transactions";
import type { CachedQuote, RouterLike } from "../types.ts";
import { PAIRS, SETTINGS, TOKENS } from "../config.ts";
import { buildRouteLegs } from "./legs.ts";
import { ROUTER_POOLS } from "./pools.ts";
import { PoolStateStore } from "./state.ts";
import { enumeratePaths, type Hop } from "./graph.ts";
import { bestRoute } from "./quote.ts";
import type { StateRpc } from "./state.ts";

// ---------------------------------------------------------------------------
// RouteMeta — shape consumed by Task 8's buildRouteLegs
// ---------------------------------------------------------------------------

export interface RouteMeta {
  hops: {
    poolId: string;
    aToB: boolean;
    amountIn: bigint;
    amountOut: bigint;
  }[];
}

// ---------------------------------------------------------------------------
// directionKey — keys a (tokenIn → tokenOut) direction. NOT the bot's
// "poolKey" concept (e.g. "SUI_USDC"); that lives in #dirToPoolKey values.
// ---------------------------------------------------------------------------

function directionKey(tokenIn: string, tokenOut: string): string {
  return `${tokenIn}->${tokenOut}`;
}

// ---------------------------------------------------------------------------
// LocalRouter
// ---------------------------------------------------------------------------

export class LocalRouter implements RouterLike {
  /** PoolStateStore (public for the poll loop and watcher hook in Task 10). */
  readonly store: PoolStateStore;

  /** Precomputed paths keyed by `${tokenIn}->${tokenOut}`. */
  readonly #paths = new Map<string, Hop[][]>();

  /**
   * Maps direction key (`${tokenIn}->${tokenOut}`) → bot poolKey (e.g. "SUI_USDC").
   * Only populated for PAIRS-configured directions (not lazily-computed extras in quoteBest).
   */
  readonly #dirToPoolKey = new Map<string, string>();

  constructor(client: StateRpc) {
    this.store = new PoolStateStore(client, ROUTER_POOLS);
    this.#precomputePaths();
  }

  // ---------------------------------------------------------------------------
  // Precompute paths for all configured pair directions
  // ---------------------------------------------------------------------------

  #precomputePaths(): void {
    for (const pair of PAIRS) {
      // Skip SEND — no router-pool paths exist for it
      if (
        pair.base.type === TOKENS.SEND.type ||
        pair.quote.type === TOKENS.SEND.type
      ) {
        const k1 = directionKey(pair.base.type, pair.quote.type);
        const k2 = directionKey(pair.quote.type, pair.base.type);
        if (!this.#paths.has(k1)) this.#paths.set(k1, []);
        if (!this.#paths.has(k2)) this.#paths.set(k2, []);
        continue;
      }

      // base→quote
      const k1 = directionKey(pair.base.type, pair.quote.type);
      if (!this.#paths.has(k1)) {
        this.#paths.set(k1, enumeratePaths(ROUTER_POOLS, pair.base.type, pair.quote.type));
      }
      if (!this.#dirToPoolKey.has(k1)) this.#dirToPoolKey.set(k1, pair.poolKey);

      // quote→base
      const k2 = directionKey(pair.quote.type, pair.base.type);
      if (!this.#paths.has(k2)) {
        this.#paths.set(k2, enumeratePaths(ROUTER_POOLS, pair.quote.type, pair.base.type));
      }
      if (!this.#dirToPoolKey.has(k2)) this.#dirToPoolKey.set(k2, pair.poolKey);
    }
  }

  // ---------------------------------------------------------------------------
  // pairsUsingPool — Task 10 fan-out helper
  // ---------------------------------------------------------------------------

  /**
   * Returns deduped bot poolKeys (e.g. "SUI_USDC") whose precomputed paths
   * traverse poolId.  Only PAIRS-configured directions are considered; lazily-
   * computed extras added inside quoteBest are excluded.
   */
  pairsUsingPool(poolId: string): string[] {
    const seen = new Set<string>();
    for (const [dirKey, botPoolKey] of this.#dirToPoolKey) {
      const dirPaths = this.#paths.get(dirKey);
      if (
        dirPaths &&
        dirPaths.some((hops) => hops.some((h) => h.pool.poolId === poolId))
      ) {
        seen.add(botPoolKey);
      }
    }
    return [...seen];
  }

  // ---------------------------------------------------------------------------
  // quoteBest — RouterLike implementation
  // ---------------------------------------------------------------------------

  async quoteBest(
    coinTypeIn: string,
    coinTypeOut: string,
    amountIn: bigint,
  ): Promise<CachedQuote | null> {
    const key = directionKey(coinTypeIn, coinTypeOut);

    // Look up precomputed; compute lazily if not pre-warmed
    let paths = this.#paths.get(key);
    if (paths === undefined) {
      paths = enumeratePaths(ROUTER_POOLS, coinTypeIn, coinTypeOut);
      this.#paths.set(key, paths);
    }

    if (paths.length === 0) return null;

    // Capture a single clock snapshot for consistent staleness checks across all hops.
    const now = Date.now();
    // insufficientTickData → drop the pool's tick directory so the next
    // refreshPool re-discovers it (idempotent; refresh is ~10 s away).
    const route = bestRoute(paths, amountIn, this.store, now, (poolId) =>
      this.store.invalidateTicks(poolId),
    );
    if (!route) return null;

    const poolIds = route.perHop.map((h) => h.poolId);
    const quotedAt = this.store.oldestOnPath(poolIds);

    const meta: RouteMeta = { hops: route.perHop };

    return {
      provider: "local",
      amountIn,
      amountOut: route.amountOut,
      meta,
      quotedAt,
    };
  }

  // ---------------------------------------------------------------------------
  // ensureFresh — force-refresh all pools on the route
  // ---------------------------------------------------------------------------

  async ensureFresh(meta: unknown): Promise<void> {
    // Defensive: ignore if shape is wrong
    if (
      typeof meta !== "object" ||
      meta === null ||
      !Array.isArray((meta as any).hops)
    ) {
      return;
    }
    const routeMeta = meta as RouteMeta;
    const uniquePoolIds = [...new Set(routeMeta.hops.map((h) => h.poolId))];
    const pools = uniquePoolIds
      .map((id) => ROUTER_POOLS.find((p) => p.poolId === id))
      .filter((p): p is NonNullable<typeof p> => p !== undefined);

    await Promise.all(pools.map((p) => this.store.refreshPool(p)));
  }

  // ---------------------------------------------------------------------------
  // buildLeg — RouterLike implementation
  // ---------------------------------------------------------------------------

  /**
   * Appends the cached route's swap legs to the PTB and returns the output coin.
   *
   * minOutLast = quoted amountOut shaved by SETTINGS.slippageBps, asserted via
   * split/merge after the last hop.
   *
   * Mid-route abort semantics (deliberate — do NOT "fix"): Cetus hops pass the
   * quote-time `amountIn` per hop; if pool state moved adversely since the
   * quote, a later hop's input coin holds less than that amount and the hop
   * aborts → the whole tx reverts, gas-bounded. Same failure class as the
   * executor's on-chain profit guard.
   */
  async buildLeg(
    tx: Transaction,
    signer: string,
    cached: CachedQuote,
    coinIn: TransactionObjectArgument,
  ): Promise<TransactionObjectArgument> {
    const meta = cached.meta as RouteMeta;
    const minOutLast =
      (cached.amountOut * BigInt(10_000 - SETTINGS.slippageBps)) / 10_000n;
    return buildRouteLegs(tx, meta, coinIn, minOutLast, signer);
  }
}
