/**
 * state.ts — PoolStateStore: live on-chain state per router pool.
 *
 * Holds per-pool decoded state ({amm | clmm}) + fetchedAt (ms). Refreshes via
 * sui_getObject(showContent); CLMM pools additionally maintain an initialized-
 * tick window of ±SETTINGS.tickWindow * tickSpacing around tickCurrent.
 *
 * Tick discovery strategy (startup-only): one paginated getDynamicFields pass
 * over the pool's tick parent learns WHICH tick indices exist and their
 * objectIds (cached per pool). Per-refresh we multiGetObjects ONLY the cached
 * objectIds whose index falls inside the window. invalidateTicks(poolId)
 * forces re-discovery on the next refresh (use when a quote reports
 * insufficientTickData).
 *
 * applySwapEvent keeps state fresh between RPC polls (wired in Task 10).
 */

import { SETTINGS } from "../config.ts";
import { IDS, type DexType, type RouterPool } from "./pools.ts";
import { tickAtSqrtPrice, type ClmmState } from "./math/clmm.ts";
import {
  coinTypesFromPoolType,
  decodeCetusPool,
  decodeCetusTick,
  decodeFlowxV2Pair,
  decodeFlowxV3Pool,
  decodeFlowxV3Tick,
  decodeI32,
  normalizeCoinType,
} from "./decode.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface AmmPoolState {
  kind: "amm";
  reserveX: bigint;
  reserveY: bigint;
  feeRate: bigint; // BPS over 10_000
}

export interface ClmmPoolState extends ClmmState {
  kind: "clmm";
}

export type PoolState = AmmPoolState | ClmmPoolState;

export interface RefreshResult {
  state: PoolState;
  /** coin type params read from the on-chain object type (A/B verification) */
  typeParams: string[];
  /** cetus is_pause / flowx_v3 locked */
  halted: boolean;
}

/** Minimal structural RPC surface (SuiJsonRpcClient satisfies this). */
export interface StateRpc {
  getObject(input: { id: string; options?: Record<string, boolean> }): Promise<any>;
  multiGetObjects(input: { ids: string[]; options?: Record<string, boolean> }): Promise<any[]>;
  getDynamicFields(input: {
    parentId: string;
    cursor?: string | null;
    limit?: number;
  }): Promise<any>;
}

interface Entry {
  state: PoolState;
  fetchedAt: number;
}

const MULTI_GET_CHUNK = 50;

// ---------------------------------------------------------------------------
// PoolStateStore
// ---------------------------------------------------------------------------

export class PoolStateStore {
  readonly #client: StateRpc;
  readonly #pools = new Map<string, RouterPool>();
  readonly #entries = new Map<string, Entry>();
  readonly #dirty = new Set<string>();
  /** per-pool tick directory: tick index -> dyn-field objectId (startup discovery) */
  readonly #tickDirs = new Map<string, Map<number, string>>();

  constructor(client: StateRpc, pools: RouterPool[]) {
    this.#client = client;
    for (const p of pools) this.#pools.set(p.poolId, p);
  }

  // -- reads ----------------------------------------------------------------

  getState(poolId: string): { state: PoolState; fetchedAt: number } | undefined {
    const e = this.#entries.get(poolId);
    return e ? { state: e.state, fetchedAt: e.fetchedAt } : undefined;
  }

  /** min fetchedAt across the path's pools; 0 if any pool has no state yet. */
  oldestOnPath(poolIds: string[]): number {
    let min = Infinity;
    for (const id of poolIds) {
      const e = this.#entries.get(id);
      if (!e) return 0;
      if (e.fetchedAt < min) min = e.fetchedAt;
    }
    return min === Infinity ? 0 : min;
  }

  /** true if an event moved the pool outside its cached tick window (needs full refresh). */
  isDirty(poolId: string): boolean {
    return this.#dirty.has(poolId);
  }

  /** Force tick re-discovery on the next refresh (after insufficientTickData). */
  invalidateTicks(poolId: string): void {
    this.#tickDirs.delete(poolId);
    this.#dirty.add(poolId);
  }

  /** Seed state directly (tests / bootstrap). */
  seed(poolId: string, state: PoolState, fetchedAt: number = Date.now()): void {
    this.#entries.set(poolId, { state, fetchedAt });
  }

  // -- refresh (RPC) ----------------------------------------------------------

  async refreshPool(pool: RouterPool): Promise<RefreshResult> {
    const resp = await this.#client.getObject({
      id: pool.poolId,
      options: { showContent: true, showType: true },
    });
    const content = resp?.data?.content;
    if (!content || content.dataType !== "moveObject") {
      throw new Error(`refreshPool(${pool.poolId}): no content (${JSON.stringify(resp?.error ?? resp)})`);
    }
    const typeParams = coinTypesFromPoolType(content.type ?? resp.data.type ?? "");

    let result: RefreshResult;
    if (pool.dex === "flowx_v2") {
      const p = decodeFlowxV2Pair(content);
      result = {
        state: { kind: "amm", reserveX: p.reserveX, reserveY: p.reserveY, feeRate: p.feeRate },
        typeParams,
        halted: false,
      };
    } else {
      const d =
        pool.dex === "cetus" ? decodeCetusPool(content) : decodeFlowxV3Pool(content);
      const ticks = await this.#fetchTickWindow(pool, d.tickParentId, d.tickCurrent, d.tickSpacing);
      const halfWindow = SETTINGS.tickWindow * d.tickSpacing;
      result = {
        state: {
          kind: "clmm",
          sqrtPriceX64: d.sqrtPriceX64,
          liquidity: d.liquidity,
          tickCurrent: d.tickCurrent,
          tickSpacing: d.tickSpacing,
          feeRate: d.feeRate,
          ticks,
          tickWindowLo: d.tickCurrent - halfWindow,
          tickWindowHi: d.tickCurrent + halfWindow,
        },
        typeParams,
        halted: "paused" in d ? d.paused : d.locked,
      };
    }

    this.#entries.set(pool.poolId, { state: result.state, fetchedAt: Date.now() });
    // Halted pools (cetus is_pause / flowx_v3 locked) stay dirty so quotePath
    // skips them; cleared once a refresh sees the pool un-halted.
    if (result.halted) this.#dirty.add(pool.poolId);
    else this.#dirty.delete(pool.poolId);
    return result;
  }

  /** Cached tick objectIds inside the window -> decoded ticks (sorted ascending). */
  async #fetchTickWindow(
    pool: RouterPool,
    tickParentId: string,
    tickCurrent: number,
    tickSpacing: number,
  ): Promise<{ index: number; liquidityNet: bigint }[]> {
    let dir = this.#tickDirs.get(pool.poolId);
    if (!dir) {
      dir = await this.#discoverTicks(pool.dex, tickParentId);
      this.#tickDirs.set(pool.poolId, dir);
    }

    const half = SETTINGS.tickWindow * tickSpacing;
    const lo = tickCurrent - half;
    const hi = tickCurrent + half;
    const ids: string[] = [];
    for (const [index, objectId] of dir) {
      if (index >= lo && index <= hi) ids.push(objectId);
    }

    const ticks: { index: number; liquidityNet: bigint }[] = [];
    for (let i = 0; i < ids.length; i += MULTI_GET_CHUNK) {
      const chunk = ids.slice(i, i + MULTI_GET_CHUNK);
      const resps = await this.#client.multiGetObjects({
        ids: chunk,
        options: { showContent: true },
      });
      for (const r of resps) {
        const content = r?.data?.content;
        if (!content) continue; // tick removed since discovery — skip
        const f = content.fields;
        ticks.push(
          pool.dex === "cetus"
            ? decodeCetusTick(f.value)
            : decodeFlowxV3Tick(f.name, f.value),
        );
      }
    }
    ticks.sort((a, b) => a.index - b.index);
    return ticks;
  }

  /** One full getDynamicFields pagination: tick index -> dyn-field objectId. */
  async #discoverTicks(dex: DexType, tickParentId: string): Promise<Map<number, string>> {
    const dir = new Map<number, string>();
    let cursor: string | null = null;
    do {
      const page: any = await this.#client.getDynamicFields({
        parentId: tickParentId,
        cursor,
        limit: 50,
      });
      for (const df of page.data ?? []) {
        const index =
          dex === "cetus"
            ? Number(df.name.value) - IDS.CETUS_TICK_BOUND // u64 score = tick + 443636
            : decodeI32(df.name.value.bits); // flowx_v3: i32::I32 {bits}
        dir.set(index, df.objectId);
      }
      cursor = page.hasNextPage ? page.nextCursor : null;
    } while (cursor);
    return dir;
  }

  // -- event updates (pure; wired to the watcher in Task 10) -----------------

  /**
   * Apply a parsed swap event to cached state. Returns false if the pool is
   * unknown or has no state yet. If the new tick lands outside the cached
   * window the pool is marked dirty (full refresh on next access).
   */
  applySwapEvent(parsedJson: any, dex: DexType): boolean {
    const poolId = this.#resolvePoolId(parsedJson, dex);
    if (!poolId) return false;
    const entry = this.#entries.get(poolId);
    if (!entry) return false;

    const st = entry.state;
    if (dex === "flowx_v2") {
      if (st.kind !== "amm") return false;
      const d = (v: any) => BigInt(v ?? 0);
      st.reserveX += d(parsedJson.amount_x_in) - d(parsedJson.amount_x_out);
      st.reserveY += d(parsedJson.amount_y_in) - d(parsedJson.amount_y_out);
    } else if (dex === "cetus") {
      if (st.kind !== "clmm") return false;
      const newSqrt = BigInt(parsedJson.after_sqrt_price);
      const newTick = tickAtSqrtPrice(newSqrt);
      st.liquidity += this.#crossingDelta(st, st.tickCurrent, newTick);
      st.sqrtPriceX64 = newSqrt;
      st.tickCurrent = newTick;
      if (newTick < st.tickWindowLo || newTick > st.tickWindowHi) this.#dirty.add(poolId);
    } else {
      // flowx_v3: event carries the full post-swap state
      if (st.kind !== "clmm") return false;
      st.sqrtPriceX64 = BigInt(parsedJson.sqrt_price_after);
      st.liquidity = BigInt(parsedJson.liquidity);
      st.tickCurrent = decodeI32(parsedJson.tick_index?.fields?.bits ?? parsedJson.tick_index?.bits);
      if (st.tickCurrent < st.tickWindowLo || st.tickCurrent > st.tickWindowHi) {
        this.#dirty.add(poolId);
      }
    }
    entry.fetchedAt = Date.now();
    return true;
  }

  /**
   * Net liquidity delta from crossing cached initialized ticks, matching the
   * clmmQuoteOut walk convention:
   *   moving down crosses ticks in (new, old] with L -= liquidityNet;
   *   moving up   crosses ticks in (old, new] with L += liquidityNet.
   */
  #crossingDelta(st: ClmmPoolState, oldTick: number, newTick: number): bigint {
    let delta = 0n;
    if (newTick < oldTick) {
      for (const t of st.ticks) {
        if (t.index > newTick && t.index <= oldTick) delta -= t.liquidityNet;
      }
    } else if (newTick > oldTick) {
      for (const t of st.ticks) {
        if (t.index > oldTick && t.index <= newTick) delta += t.liquidityNet;
      }
    }
    return delta;
  }

  #resolvePoolId(parsedJson: any, dex: DexType): string | undefined {
    const id = parsedJson.pool ?? parsedJson.pool_id ?? parsedJson.pair_id ?? parsedJson.pair;
    if (typeof id === "string" && id.length > 0) return id;
    if (dex === "flowx_v2") {
      // v2 pair::Swapped events carry NO pool object id; identify the pair by
      // matching the event's coin_x / coin_y type strings against each pool's
      // coinA / coinB. The types arrive WITHOUT a leading 0x — normalizeCoinType
      // handles both forms so the comparison is canonical.
      const eventX = typeof parsedJson.coin_x === "string" ? normalizeCoinType(parsedJson.coin_x) : null;
      const eventY = typeof parsedJson.coin_y === "string" ? normalizeCoinType(parsedJson.coin_y) : null;
      for (const p of this.#pools.values()) {
        if (p.dex !== "flowx_v2") continue;
        if (
          eventX !== null &&
          eventY !== null &&
          normalizeCoinType(p.coinA) === eventX &&
          normalizeCoinType(p.coinB) === eventY
        ) {
          return p.poolId;
        }
      }
    }
    return undefined;
  }
}
