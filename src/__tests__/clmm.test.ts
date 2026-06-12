import { describe, expect, test } from "bun:test";
import { clmmQuoteOut, sqrtPriceAtTick, tickAtSqrtPrice, type ClmmState } from "../router/math/clmm.ts";

const Q64 = 1n << 64n;

function ceilDiv(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}

function absBig(x: bigint): bigint {
  return x < 0n ? -x : x;
}

// ---------------------------------------------------------------------------
// 1. sqrtPriceAtTick vectors
// ---------------------------------------------------------------------------

describe("sqrtPriceAtTick", () => {
  test("tick 0 is exactly Q64", () => {
    expect(sqrtPriceAtTick(0)).toBe(18446744073709551616n);
  });

  test("tick 71820 matches reference within 1e-9 relative", () => {
    const expected = 668949347769486659409n;
    const got = sqrtPriceAtTick(71820);
    // |got - expected| * 1e9 <= expected
    expect(absBig(got - expected) * 1_000_000_000n <= expected).toBe(true);
  });

  test("negative tick symmetry: sqrtPriceAtTick(-t) ~ Q64^2 / sqrtPriceAtTick(t)", () => {
    for (const t of [1, 100, 1000, 10000, 100000, 443636]) {
      const pos = sqrtPriceAtTick(t);
      const neg = sqrtPriceAtTick(-t);
      const inv = (Q64 * Q64) / pos;
      expect(absBig(neg - inv) <= 4n).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Cetus live-event fixture (b->a, single partial step)
// ---------------------------------------------------------------------------

describe("clmmQuoteOut — Cetus live event fixture", () => {
  test("b->a swap reproduces on-chain amount_out within ±2", () => {
    const before = 2402015140569570840n;
    const after = 2402276574896558048n;
    const amountIn = 2756684922n;
    const expectedOut = 162549035589n;
    const fee = 275669n;

    // Derive liquidity from the event: net b-side input over the sqrtP move.
    const L = ((amountIn - fee) * Q64) / (after - before);

    const state: ClmmState = {
      sqrtPriceX64: before,
      liquidity: L,
      tickCurrent: -40774,
      tickSpacing: 60,
      feeRate: 100n,
      ticks: [],
      tickWindowLo: -41000,
      tickWindowHi: -40000,
    };

    const res = clmmQuoteOut(state, amountIn, false);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const delta = absBig(res.amountOut - expectedOut);
    expect(delta <= 2n).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 3. FlowX v3 live-event fixture (x_for_y -> aToB=true, single partial step)
// ---------------------------------------------------------------------------

describe("clmmQuoteOut — FlowX v3 live event fixture", () => {
  test("a->b swap reproduces on-chain amount_y within ±2", () => {
    const before = 18446675266087794966n;
    const amountIn = 6088237n;
    const expectedOut = 6088127n;
    const L = 10471589187605n;

    const state: ClmmState = {
      sqrtPriceX64: before,
      liquidity: L,
      tickCurrent: -1,
      tickSpacing: 1,
      feeRate: 10n, // fee 61 on 6088237 => 0.001%
      ticks: [],
      tickWindowLo: -1000,
      tickWindowHi: 1000,
    };

    const res = clmmQuoteOut(state, amountIn, true);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const delta = absBig(res.amountOut - expectedOut);
    expect(delta <= 2n).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 4. Tick crossing (synthetic, both directions, feeRate 0 for exact math)
// ---------------------------------------------------------------------------

describe("clmmQuoteOut — tick crossing", () => {
  const L1 = 1_000_000_000_000_000_000n; // 1e18
  const liqNet = 500_000_000_000_000_000n; // +5e17 stored on the tick
  const extra = 1_000_000_000_000_000n; // 1e15 spills into segment 2

  test("b->a: crosses tick upward, L += liquidityNet", () => {
    const p0 = sqrtPriceAtTick(0);
    const p100 = sqrtPriceAtTick(100);

    // Segment 1: p0 -> p100 with L1. Input is B (ceil), output is A (floor).
    const in1 = ceilDiv(L1 * (p100 - p0), Q64);
    const out1 = (L1 * (p100 - p0) * Q64) / (p100 * p0);

    // Segment 2 (partial) with L2 = L1 + liqNet (crossing up adds liquidityNet).
    const L2 = L1 + liqNet;
    const newSqrt = p100 + (extra * Q64) / L2;
    const out2 = (L2 * (newSqrt - p100) * Q64) / (newSqrt * p100);

    // Wrong-sign control: crossing with L1 - liqNet must give a different answer.
    const L2wrong = L1 - liqNet;
    const newSqrtWrong = p100 + (extra * Q64) / L2wrong;
    const out2wrong = (L2wrong * (newSqrtWrong - p100) * Q64) / (newSqrtWrong * p100);
    expect(out2).not.toBe(out2wrong);

    const state: ClmmState = {
      sqrtPriceX64: p0,
      liquidity: L1,
      tickCurrent: 0,
      tickSpacing: 1,
      feeRate: 0n,
      ticks: [{ index: 100, liquidityNet: liqNet }],
      tickWindowLo: -1000,
      tickWindowHi: 1000,
    };

    const res = clmmQuoteOut(state, in1 + extra, false);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.amountOut).toBe(out1 + out2);
  });

  test("a->b: crosses tick downward, L -= liquidityNet", () => {
    const p200 = sqrtPriceAtTick(200);
    const p100 = sqrtPriceAtTick(100);

    // Segment 1: p200 -> p100 with L1. Input is A (ceil), output is B (floor).
    const in1 = ceilDiv(L1 * (p200 - p100) * Q64, p200 * p100);
    const out1 = (L1 * (p200 - p100)) / Q64;

    // Segment 2 (partial) with L2 = L1 - liqNet (crossing down subtracts liquidityNet).
    const L2 = L1 - liqNet;
    const newSqrt = ceilDiv(L2 * p100 * Q64, L2 * Q64 + extra * p100);
    const out2 = (L2 * (p100 - newSqrt)) / Q64;

    // Wrong-sign control.
    const L2wrong = L1 + liqNet;
    const newSqrtWrong = ceilDiv(L2wrong * p100 * Q64, L2wrong * Q64 + extra * p100);
    const out2wrong = (L2wrong * (p100 - newSqrtWrong)) / Q64;
    expect(out2).not.toBe(out2wrong);

    const state: ClmmState = {
      sqrtPriceX64: p200,
      liquidity: L1,
      tickCurrent: 200,
      tickSpacing: 1,
      feeRate: 0n,
      ticks: [{ index: 100, liquidityNet: liqNet }],
      tickWindowLo: -1000,
      tickWindowHi: 1000,
    };

    const res = clmmQuoteOut(state, in1 + extra, true);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.amountOut).toBe(out1 + out2);
  });
});

// ---------------------------------------------------------------------------
// 5. Window exhaustion -> insufficientTickData
// ---------------------------------------------------------------------------

describe("clmmQuoteOut — window exhaustion", () => {
  test("a->b: input remains after reaching window lo edge", () => {
    const state: ClmmState = {
      sqrtPriceX64: Q64,
      liquidity: 1_000_000_000_000n, // tiny L, huge input
      tickCurrent: 0,
      tickSpacing: 1,
      feeRate: 100n,
      ticks: [],
      tickWindowLo: -100,
      tickWindowHi: 100,
    };
    const res = clmmQuoteOut(state, 1_000_000_000_000_000n, true);
    expect(res).toEqual({ ok: false, reason: "insufficientTickData" });
  });

  test("b->a: input remains after reaching window hi edge", () => {
    const state: ClmmState = {
      sqrtPriceX64: Q64,
      liquidity: 1_000_000_000_000n,
      tickCurrent: 0,
      tickSpacing: 1,
      feeRate: 100n,
      ticks: [],
      tickWindowLo: -100,
      tickWindowHi: 100,
    };
    const res = clmmQuoteOut(state, 1_000_000_000_000_000n, false);
    expect(res).toEqual({ ok: false, reason: "insufficientTickData" });
  });
});

// ---------------------------------------------------------------------------
// 6. Zero liquidity -> zeroLiquidity
// ---------------------------------------------------------------------------

describe("clmmQuoteOut — zero liquidity", () => {
  test("zero liquidity from the start with no ticks", () => {
    const state: ClmmState = {
      sqrtPriceX64: Q64,
      liquidity: 0n,
      tickCurrent: 0,
      tickSpacing: 1,
      feeRate: 100n,
      ticks: [],
      tickWindowLo: -100,
      tickWindowHi: 100,
    };
    expect(clmmQuoteOut(state, 1_000_000n, true)).toEqual({ ok: false, reason: "zeroLiquidity" });
    expect(clmmQuoteOut(state, 1_000_000n, false)).toEqual({ ok: false, reason: "zeroLiquidity" });
  });

  test("zero amountIn returns zero out", () => {
    const state: ClmmState = {
      sqrtPriceX64: Q64,
      liquidity: 1_000_000_000_000n,
      tickCurrent: 0,
      tickSpacing: 1,
      feeRate: 100n,
      ticks: [],
      tickWindowLo: -100,
      tickWindowHi: 100,
    };
    expect(clmmQuoteOut(state, 0n, true)).toEqual({ amountOut: 0n, ok: true });
  });
});

// ---------------------------------------------------------------------------
// tickAtSqrtPrice (inverse of sqrtPriceAtTick)
// ---------------------------------------------------------------------------

describe("tickAtSqrtPrice", () => {
  const samples = [-443636, -71858, -60, -1, 0, 1, 60, 71868, 200000, 443635, 443636];

  test("round trip: tickAtSqrtPrice(sqrtPriceAtTick(t)) === t", () => {
    for (const t of samples) {
      expect(tickAtSqrtPrice(sqrtPriceAtTick(t))).toBe(t);
    }
  });

  test("just above a tick boundary still maps to that tick", () => {
    for (const t of samples) {
      if (t === 443636) continue; // +1 above max tick price is out of domain semantics
      expect(tickAtSqrtPrice(sqrtPriceAtTick(t) + 1n)).toBe(t);
    }
  });

  test("just below a tick boundary maps to the previous tick", () => {
    for (const t of samples) {
      if (t === -443636) continue;
      expect(tickAtSqrtPrice(sqrtPriceAtTick(t) - 1n)).toBe(t - 1);
    }
  });

  test("live cetus USDC/SUI sqrt price maps to live tick", () => {
    // current_sqrt_price / current_tick_index captured from mainnet 2026-06-12
    expect(tickAtSqrtPrice(670574432529371635091n)).toBe(71868);
  });

  test("throws below the minimum tick's sqrt price", () => {
    expect(() => tickAtSqrtPrice(sqrtPriceAtTick(-443636) - 1n)).toThrow();
  });
});
