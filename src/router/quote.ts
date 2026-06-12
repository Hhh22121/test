/**
 * quote.ts — pure path-quoting logic over a PoolStateStore-like interface.
 *
 * quotePath: quote a single ordered hop sequence, returning per-hop breakdown
 *   or null if ANY hop is missing/stale/dirty/failed.
 * bestRoute: max-amountOut route across multiple candidate paths.
 *
 * Pure given the store; no RPC, no config side effects.
 */

import { SETTINGS } from "../config.ts";
import { ammQuoteOut } from "./math/amm.ts";
import { clmmQuoteOut } from "./math/clmm.ts";
import type { Hop } from "./graph.ts";
import type { ClmmPoolState, PoolState } from "./state.ts";

// ---------------------------------------------------------------------------
// Store-like interface (minimal surface so tests can stub it)
// ---------------------------------------------------------------------------

export interface StoreView {
  getState(poolId: string): { state: PoolState; fetchedAt: number } | undefined;
  isDirty(poolId: string): boolean;
  oldestOnPath(poolIds: string[]): number;
}

// ---------------------------------------------------------------------------
// Per-hop quoting result
// ---------------------------------------------------------------------------

export interface HopResult {
  poolId: string;
  aToB: boolean;
  amountIn: bigint;
  amountOut: bigint;
}

export interface PathResult {
  amountOut: bigint;
  perHop: HopResult[];
}

// ---------------------------------------------------------------------------
// quotePath
// ---------------------------------------------------------------------------

/**
 * Quote a sequence of hops.
 *
 * Returns null if ANY hop:
 *   - state missing from the store
 *   - state stale (now − fetchedAt > SETTINGS.stateDetectMs)
 *   - pool dirty (store.isDirty)
 *   - CLMM result not ok (insufficientTickData / zeroLiquidity)
 *   - running amountIn/amountOut hits 0
 *
 * @param hops          ordered hop list (from enumeratePaths)
 * @param amountIn      raw amount of the first token
 * @param store         pool state store (or stub)
 * @param now           epoch ms; defaults to Date.now() (injectable for tests)
 * @param onTickDataGap invoked with the poolId when a CLMM hop returns
 *                      insufficientTickData (so the caller can invalidate the
 *                      pool's tick directory for re-discovery)
 */
export function quotePath(
  hops: Hop[],
  amountIn: bigint,
  store: StoreView,
  now: number = Date.now(),
  onTickDataGap?: (poolId: string) => void,
): PathResult | null {
  if (hops.length === 0) return null;

  let running = amountIn;
  const perHop: HopResult[] = [];

  for (const hop of hops) {
    const poolId = hop.pool.poolId;

    // Missing state
    const entry = store.getState(poolId);
    if (!entry) return null;

    // Stale state
    if (now - entry.fetchedAt > SETTINGS.stateDetectMs) return null;

    // Dirty (tick window blown, needs full refresh)
    if (store.isDirty(poolId)) return null;

    // Zero input guard
    if (running === 0n) return null;

    const st = entry.state;
    let amountOut: bigint;

    if (st.kind === "amm") {
      // AMM: aToB means coinA is the input side → reserveIn = reserveX
      const reserveIn  = hop.aToB ? st.reserveX : st.reserveY;
      const reserveOut = hop.aToB ? st.reserveY : st.reserveX;
      amountOut = ammQuoteOut(running, reserveIn, reserveOut, st.feeRate, hop.pool.feeDenom);
    } else {
      // CLMM
      const result = clmmQuoteOut(st as ClmmPoolState, running, hop.aToB);
      if (!result.ok) {
        // insufficientTickData or zeroLiquidity
        if (result.reason === "insufficientTickData") onTickDataGap?.(poolId);
        return null;
      }
      amountOut = result.amountOut;
    }

    // Zero output guard
    if (amountOut === 0n) return null;

    perHop.push({ poolId, aToB: hop.aToB, amountIn: running, amountOut });
    running = amountOut;
  }

  return { amountOut: running, perHop };
}

// ---------------------------------------------------------------------------
// bestRoute
// ---------------------------------------------------------------------------

export interface RouteResult extends PathResult {
  path: Hop[];
}

/**
 * Find the path with the highest amountOut. Returns null if all paths fail.
 */
export function bestRoute(
  paths: Hop[][],
  amountIn: bigint,
  store: StoreView,
  now: number = Date.now(),
  onTickDataGap?: (poolId: string) => void,
): RouteResult | null {
  let best: RouteResult | null = null;

  for (const path of paths) {
    const result = quotePath(path, amountIn, store, now, onTickDataGap);
    if (!result) continue;
    if (!best || result.amountOut > best.amountOut) {
      best = { ...result, path };
    }
  }

  return best;
}
