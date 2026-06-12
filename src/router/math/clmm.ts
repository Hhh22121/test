/**
 * clmm.ts — CLMM tick-walk quote math (pure).
 *
 * Uniswap-v3 style concentrated liquidity quoting over a cached tick window,
 * with Q64.64 sqrt prices (both Cetus and FlowX v3 on Sui use Q64.64).
 *
 * API:
 *   sqrtPriceAtTick(tick)            — TickMath.getSqrtRatioAtTick ported to Q64.64
 *   clmmQuoteOut(state, amountIn, aToB)
 *
 * Conventions (verified against live Cetus / FlowX swap events):
 *   - aToB=true:  input token A, sqrtP moves DOWN.
 *     bToA:       input token B, sqrtP moves UP.
 *   - Within-range deltas between sqrt prices a < b with liquidity L:
 *       ΔA = L * (b - a) * Q64 / (b * a)   [input side: ceil; output side: floor]
 *       ΔB = L * (b - a) / Q64             [input side: ceil; output side: floor]
 *   - Fee (feeRate over 1_000_000) is taken from the input before the price math.
 *
 * This module is intentionally pure: zero imports, no side effects.
 */

const Q64 = 1n << 64n;
const FEE_DENOM = 1_000_000n;
const MAX_TICK = 443636; // Sui CLMM tick range is ±443636 (Q64.64)

function ceilDiv(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}

// ---------------------------------------------------------------------------
// sqrtPriceAtTick
// ---------------------------------------------------------------------------

/**
 * sqrtPriceAtTick computes sqrt(1.0001^tick) in Q64.64.
 *
 * Standard integer bit-decomposition (Uniswap TickMath.getSqrtRatioAtTick):
 * accumulate a Q128.128 ratio via magic-constant multiplications, invert for
 * positive ticks, then shift down 64 bits (rounding up) to land in Q64.64.
 * (Uniswap shifts 32 for its Q64.96 output; we shift 64.)
 */
export function sqrtPriceAtTick(tick: number): bigint {
  const absTick = tick < 0 ? -tick : tick;
  if (absTick > MAX_TICK || !Number.isInteger(tick)) {
    throw new Error(`sqrtPriceAtTick: tick out of range: ${tick}`);
  }

  // Q128.128 accumulator; each constant is sqrt(1.0001^-(2^i)) << 128.
  let ratio =
    (absTick & 0x1) !== 0
      ? 0xfffcb933bd6fad37aa2d162d1a594001n
      : 0x100000000000000000000000000000000n;
  if (absTick & 0x2) ratio = (ratio * 0xfff97272373d413259a46990580e213an) >> 128n;
  if (absTick & 0x4) ratio = (ratio * 0xfff2e50f5f656932ef12357cf3c7fdccn) >> 128n;
  if (absTick & 0x8) ratio = (ratio * 0xffe5caca7e10e4e61c3624eaa0941cd0n) >> 128n;
  if (absTick & 0x10) ratio = (ratio * 0xffcb9843d60f6159c9db58835c926644n) >> 128n;
  if (absTick & 0x20) ratio = (ratio * 0xff973b41fa98c081472e6896dfb254c0n) >> 128n;
  if (absTick & 0x40) ratio = (ratio * 0xff2ea16466c96a3843ec78b326b52861n) >> 128n;
  if (absTick & 0x80) ratio = (ratio * 0xfe5dee046a99a2a811c461f1969c3053n) >> 128n;
  if (absTick & 0x100) ratio = (ratio * 0xfcbe86c7900a88aedcffc83b479aa3a4n) >> 128n;
  if (absTick & 0x200) ratio = (ratio * 0xf987a7253ac413176f2b074cf7815e54n) >> 128n;
  if (absTick & 0x400) ratio = (ratio * 0xf3392b0822b70005940c7a398e4b70f3n) >> 128n;
  if (absTick & 0x800) ratio = (ratio * 0xe7159475a2c29b7443b29c7fa6e889d9n) >> 128n;
  if (absTick & 0x1000) ratio = (ratio * 0xd097f3bdfd2022b8845ad8f792aa5825n) >> 128n;
  if (absTick & 0x2000) ratio = (ratio * 0xa9f746462d870fdf8a65dc1f90e061e5n) >> 128n;
  if (absTick & 0x4000) ratio = (ratio * 0x70d869a156d2a1b890bb3df62baf32f7n) >> 128n;
  if (absTick & 0x8000) ratio = (ratio * 0x31be135f97d08fd981231505542fcfa6n) >> 128n;
  if (absTick & 0x10000) ratio = (ratio * 0x9aa508b5b7a84e1c677de54f3e99bc9n) >> 128n;
  if (absTick & 0x20000) ratio = (ratio * 0x5d6af8dedb81196699c329225ee604n) >> 128n;
  if (absTick & 0x40000) ratio = (ratio * 0x2216e584f5fa1ea926041bedfe98n) >> 128n;
  // 0x80000 bit unreachable below MAX_TICK = 443636 < 524288, kept for safety:
  if (absTick & 0x80000) ratio = (ratio * 0x48a170391f7dc42444e8fa2n) >> 128n;

  if (tick > 0) ratio = ((1n << 256n) - 1n) / ratio;

  // Q128.128 -> Q64.64, rounding up (mirrors Uniswap's round-up at the >>32).
  return (ratio >> 64n) + ((ratio & (Q64 - 1n)) === 0n ? 0n : 1n);
}

// ---------------------------------------------------------------------------
// tickAtSqrtPrice
// ---------------------------------------------------------------------------

/**
 * tickAtSqrtPrice returns the greatest tick t with sqrtPriceAtTick(t) <= sqrtP
 * (binary search over the full tick range — ~20 iterations).
 * Used to recompute tickCurrent after applying a swap event's after_sqrt_price.
 *
 * Throws if sqrtPriceX64 is below the min-tick price (invalid on-chain state).
 * If sqrtPriceX64 exceeds the max-tick price the result is silently clamped to
 * MAX_TICK — the binary search naturally saturates at the upper boundary.
 */
export function tickAtSqrtPrice(sqrtPriceX64: bigint): number {
  if (sqrtPriceX64 < sqrtPriceAtTick(-MAX_TICK)) {
    throw new Error(`tickAtSqrtPrice: sqrt price below min tick: ${sqrtPriceX64}`);
  }
  let lo = -MAX_TICK;
  let hi = MAX_TICK;
  while (lo < hi) {
    const mid = lo + Math.ceil((hi - lo) / 2);
    if (sqrtPriceAtTick(mid) <= sqrtPriceX64) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

// ---------------------------------------------------------------------------
// clmmQuoteOut
// ---------------------------------------------------------------------------

export interface ClmmState {
  sqrtPriceX64: bigint; // Q64.64
  liquidity: bigint;
  tickCurrent: number;
  tickSpacing: number;
  feeRate: bigint; // over 1_000_000
  // initialized ticks sorted ascending, covering a window around tickCurrent
  ticks: { index: number; liquidityNet: bigint }[];
  tickWindowLo: number; // lowest tick index covered by `ticks` (inclusive)
  tickWindowHi: number;
}

export type ClmmResult =
  | { amountOut: bigint; ok: true }
  | { ok: false; reason: "insufficientTickData" | "zeroLiquidity" };

/**
 * clmmQuoteOut walks initialized ticks in the move direction, consuming input
 * segment by segment until exhausted. Returns insufficientTickData if the
 * cached window edge is reached with input remaining, zeroLiquidity if active
 * liquidity hits zero with no further ticks to cross.
 */
export function clmmQuoteOut(state: ClmmState, amountIn: bigint, aToB: boolean): ClmmResult {
  let sqrtP = state.sqrtPriceX64;
  let L = state.liquidity;
  let remaining = amountIn;
  let out = 0n;

  const ticks = state.ticks;
  const feeMul = FEE_DENOM - state.feeRate;

  // Tick pointer (Uniswap semantics): aToB scans indices <= tickCurrent
  // descending; bToA scans indices > tickCurrent ascending.
  let ptr: number;
  if (aToB) {
    ptr = ticks.length - 1;
    while (ptr >= 0 && ticks[ptr]!.index > state.tickCurrent) ptr--;
  } else {
    ptr = 0;
    while (ptr < ticks.length && ticks[ptr]!.index <= state.tickCurrent) ptr++;
  }

  while (remaining > 0n) {
    const hasTick = aToB ? ptr >= 0 : ptr < ticks.length;
    if (!hasTick && L <= 0n) return { ok: false, reason: "zeroLiquidity" };

    // Segment target: next initialized tick, else the cached window edge.
    let target = hasTick
      ? sqrtPriceAtTick(ticks[ptr]!.index)
      : sqrtPriceAtTick(aToB ? state.tickWindowLo : state.tickWindowHi);

    // Clamp degenerate targets (e.g. window edge at/behind current price) so
    // the segment contributes zero and we fall through to cross/exhaust logic.
    if (aToB ? target > sqrtP : target < sqrtP) target = sqrtP;

    // Net input capacity of this segment (ceil on the input side), grossed up for fee.
    let netCap = 0n;
    if (L > 0n && target !== sqrtP) {
      netCap = aToB
        ? ceilDiv(L * (sqrtP - target) * Q64, sqrtP * target)
        : ceilDiv(L * (target - sqrtP), Q64);
    }
    const grossCap = ceilDiv(netCap * FEE_DENOM, feeMul);

    if (remaining >= grossCap) {
      // Consume the full segment and land exactly on target.
      if (L > 0n && target !== sqrtP) {
        out += aToB
          ? (L * (sqrtP - target)) / Q64
          : (L * (target - sqrtP) * Q64) / (target * sqrtP);
      }
      remaining -= grossCap;
      sqrtP = target;
      if (hasTick) {
        // Cross the tick: entering from above subtracts liquidityNet, from below adds it.
        const t = ticks[ptr]!;
        L += aToB ? -t.liquidityNet : t.liquidityNet;
        ptr += aToB ? -1 : 1;
      } else {
        // Window edge reached.
        if (remaining > 0n) return { ok: false, reason: "insufficientTickData" };
        break;
      }
    } else {
      // Partial step within the segment: take fee, move sqrtP by the net input.
      const net = (remaining * feeMul) / FEE_DENOM;
      if (aToB) {
        const newSqrt = ceilDiv(L * sqrtP * Q64, L * Q64 + net * sqrtP);
        out += (L * (sqrtP - newSqrt)) / Q64;
      } else {
        const newSqrt = sqrtP + (net * Q64) / L;
        out += (L * (newSqrt - sqrtP) * Q64) / (newSqrt * sqrtP);
      }
      remaining = 0n;
    }
  }

  return { amountOut: out, ok: true };
}
