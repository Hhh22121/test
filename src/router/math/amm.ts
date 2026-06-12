/**
 * amm.ts — constant-product AMM quote math (pure).
 *
 * API: ammQuoteOut(amountIn, reserveIn, reserveOut, feeRate, feeDenom)
 *   Computes output amount for a given input using the formula:
 *     inAfterFee = amountIn * (feeDenom - feeRate) / feeDenom  [integer floor]
 *     out = reserveOut * inAfterFee / (reserveIn + inAfterFee) [integer floor]
 *
 * This module is intentionally pure: zero imports, no side effects.
 * On-chain rounding order is verified by Task 7/8's accuracy smoke;
 * if off, mirror FlowX's exact integer order.
 */

/**
 * ammQuoteOut computes the output amount for a constant-product AMM swap.
 *
 * @param amountIn - input amount (e.g. 1 SUI = 1_000_000_000n with 9 decimals)
 * @param reserveIn - reserve of the input token
 * @param reserveOut - reserve of the output token
 * @param feeRate - numerator of fee rate (e.g. 30 for 30/10000 = 0.3%)
 * @param feeDenom - denominator of fee rate (e.g. 10000)
 * @returns output amount (integer floor at each step)
 */
export function ammQuoteOut(
  amountIn: bigint,
  reserveIn: bigint,
  reserveOut: bigint,
  feeRate: bigint,
  feeDenom: bigint,
): bigint {
  if (amountIn === 0n) return 0n;

  // Step 1: Apply fee to input amount (integer floor)
  const inAfterFee = (amountIn * (feeDenom - feeRate)) / feeDenom;

  // Step 2: Apply constant-product formula (integer floor)
  const out = (reserveOut * inAfterFee) / (reserveIn + inAfterFee);

  return out;
}
