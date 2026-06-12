/**
 * legs.ts — per-DEX swap-leg PTB builders for the local router.
 *
 * buildHopLeg appends one swap move-call for a single hop (cetus | flowx_v2 |
 * flowx_v3) and returns the output coin. buildRouteLegs chains hops (each
 * hop's coinOut feeds the next) and asserts a min-out on the LAST hop's output
 * via the split/merge trick (same precedent as the executor's profit guard) —
 * the FlowX legs carry no native min-out, so this caller-side check is the
 * binding protection.
 *
 * Move-call shapes were verified against SDK sources + live chain (Task 8);
 * keep them verbatim.
 *
 * Mid-route abort semantics (deliberate — do NOT "fix"):
 *   Cetus hops pass the quote-time `amountIn` as the swap `amount`. If pool
 *   state moved adversely between quote and execution, a later hop's input
 *   coin can hold less than its quoted `amountIn` and the hop aborts → the
 *   whole tx reverts, gas-bounded. This is the same failure class as the
 *   executor's on-chain profit guard and is the intended protection model.
 */

import type { Transaction, TransactionObjectArgument } from "@mysten/sui/transactions";
import { IDS, ROUTER_POOLS, type RouterPool } from "./pools.ts";
import type { RouteMeta } from "./localRouter.ts";

// ---------------------------------------------------------------------------
// buildHopLeg
// ---------------------------------------------------------------------------

export interface HopLeg {
  pool: RouterPool;
  aToB: boolean;
  amountIn: bigint;
}

/**
 * Append one swap hop to the PTB. `coinIn` must be (at least) `amountIn` of
 * the hop's input coin type. Returns the output-side coin.
 */
export function buildHopLeg(
  tx: Transaction,
  hop: HopLeg,
  coinIn: TransactionObjectArgument,
  signer: string,
): TransactionObjectArgument {
  const { pool, aToB, amountIn } = hop;

  switch (pool.dex) {
    case "cetus": {
      // ${CETUS_INTEGRATE}::router::swap returns BOTH coins (in pool A/B order).
      // The side NOT being swapped in is passed as a zero coin.
      const otherType = aToB ? pool.coinB : pool.coinA;
      const zero = tx.moveCall({
        target: "0x2::coin::zero",
        typeArguments: [otherType],
      });
      const coinA = aToB ? coinIn : zero;
      const coinB = aToB ? zero : coinIn;
      const result = tx.moveCall({
        target: `${IDS.CETUS_INTEGRATE}::router::swap`,
        typeArguments: [pool.coinA, pool.coinB], // pool order, regardless of direction
        arguments: [
          tx.object(IDS.CETUS_GLOBAL_CONFIG),
          tx.object(pool.poolId),
          coinA,
          coinB,
          tx.pure.bool(aToB),
          tx.pure.bool(true), // by_amount_in
          tx.pure.u64(amountIn),
          tx.pure.u128(aToB ? IDS.MIN_SQRT_PRICE + 1n : IDS.MAX_SQRT_PRICE - 1n),
          tx.pure.bool(false), // is_middle_step
          tx.object(IDS.CLOCK),
        ],
      });
      // a2b: [0]=A remainder, [1]=B out; b2a: [0]=A out, [1]=B remainder
      const coinOut = aToB ? result[1]! : result[0]!;
      const remainder = aToB ? result[0]! : result[1]!;
      tx.transferObjects([remainder], signer); // input-side dust back to signer
      return coinOut;
    }

    case "flowx_v2": {
      // Swaps the WHOLE input coin; returns the out coin. No min-out here —
      // enforced by buildRouteLegs' last-hop assertion.
      const [typeIn, typeOut] = aToB
        ? [pool.coinA, pool.coinB]
        : [pool.coinB, pool.coinA];
      return tx.moveCall({
        target: `${IDS.FLOWX_V2_PKG}::router::swap_exact_input_direct`,
        typeArguments: [typeIn, typeOut],
        arguments: [tx.object(IDS.FLOWX_V2_CONTAINER), coinIn],
      });
    }

    case "flowx_v3": {
      // Swaps the WHOLE input coin; returns Balance<Out> — wrap to Coin.
      const fn = aToB ? "swap_exact_x_to_y" : "swap_exact_y_to_x";
      const bal = tx.moveCall({
        target: `${IDS.FLOWX_V3_PKG_CALL}::swap_router::${fn}`,
        typeArguments: [pool.coinA, pool.coinB], // ALWAYS pool (X,Y) order, both variants
        arguments: [
          tx.object(pool.poolId),
          coinIn,
          tx.pure.u128(aToB ? IDS.MIN_SQRT_PRICE + 1n : IDS.MAX_SQRT_PRICE - 1n),
          tx.object(IDS.FLOWX_V3_VERSIONED),
          tx.object(IDS.CLOCK),
        ],
      });
      const outType = aToB ? pool.coinB : pool.coinA;
      return tx.moveCall({
        target: "0x2::coin::from_balance",
        typeArguments: [outType],
        arguments: [bal],
      });
    }
  }
}

// ---------------------------------------------------------------------------
// buildRouteLegs
// ---------------------------------------------------------------------------

/**
 * Chain a quoted route's hops into the PTB: each hop's coinOut feeds the next.
 * After the LAST hop, assert `minOutLast` via split/merge — aborts on-chain
 * (InsufficientCoinBalance) if the route under-delivers.
 */
export function buildRouteLegs(
  tx: Transaction,
  meta: RouteMeta,
  coinIn: TransactionObjectArgument,
  minOutLast: bigint,
  signer: string,
): TransactionObjectArgument {
  if (meta.hops.length === 0) throw new Error("buildRouteLegs: empty route");

  let coin = coinIn;
  for (const hop of meta.hops) {
    const pool = ROUTER_POOLS.find((p) => p.poolId === hop.poolId);
    if (!pool) throw new Error(`buildRouteLegs: unknown pool ${hop.poolId}`);
    coin = buildHopLeg(tx, { pool, aToB: hop.aToB, amountIn: hop.amountIn }, coin, signer);
  }

  // Last-hop min-out assertion (FlowX legs carry no native min-out).
  const [probe] = tx.splitCoins(coin, [minOutLast]);
  tx.mergeCoins(coin, [probe!]);
  return coin;
}
