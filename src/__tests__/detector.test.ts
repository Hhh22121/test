import { describe, expect, test } from "bun:test";
import { findOpportunity } from "../detector.ts";
import { QuoteCache } from "../quoteCache.ts";
import { PAIRS } from "../config.ts";
import type { Book } from "../types.ts";

const pair = PAIRS.find((p) => p.poolKey === "SUI_USDC")!;
// DeepBook asks at 1.00, market (agg) pays 1.02 per base -> buyOnDeepBook profitable
const book: Book = {
  pair: "SUI_USDC", fetchedAt: 0,
  asks: [{ price: 1.0, quantity: 100 }],
  bids: [{ price: 0.99, quantity: 100 }],
};

test("detects buyOnDeepBook when agg pays more than book ask", () => {
  const cache = new QuoteCache({ fireTtlMs: 3000, detectTtlMs: 5000 });
  // selling 100 base (1e9 raw each) yields 102 USDC (1e6 raw each)
  cache.put("SUI_USDC:buyOnDeepBook", [{
    provider: "cetus", amountIn: 100_000_000_000n, amountOut: 102_000_000n, meta: {}, quotedAt: 0,
  }]);
  const op = findOpportunity(pair, book, cache, {
    now: 1000, gasQuote: 0.1, deepPerBase: 0, deepPriceQuote: 0,
    capQuote: 10_000, tiersBps: [0], minNetProfit: 0, takerFeeRate: 0,
  });
  expect(op).not.toBeNull();
  expect(op!.direction).toBe("buyOnDeepBook");
  // Even at fee 0, the 2-lot safety shave applies:
  // effectiveBase = floorToLot(100, 0.1) - 0.2 = 99.8 -> minBaseOut
  expect(op!.minBaseOut).toBeCloseTo(99.8, 9);
  expect(op!.desiredAggIn).toBe(99_800_000_000n);
  // agg out scaled: 102e6 * 99.8/100 = 101.796e6 -> net = 101.796 - 100 - 0.1
  expect(op!.net).toBeCloseTo(1.696, 6);
  // expectedProfitQuote EXCLUDES gas (gas is paid from the gas coin, not from the
  // arb leftover) — it is the on-chain guard baseline: leftover >= this * guardRatio
  expect(op!.expectedProfitQuote).toBeCloseTo(1.796, 6);
  // cached amountIn (100e9) differs from desiredAggIn (99.8e9) by 0.2% > 0.1%
  expect(op!.scaled).toBe(true);
});

test("buy direction applies taker fee to effective base", () => {
  const cache = new QuoteCache({ fireTtlMs: 3000, detectTtlMs: 5000 });
  cache.put("SUI_USDC:buyOnDeepBook", [{
    provider: "cetus", amountIn: 100_000_000_000n, amountOut: 102_000_000n, meta: {}, quotedAt: 0,
  }]);
  const op = findOpportunity(pair, book, cache, {
    now: 1000, gasQuote: 0.1, deepPerBase: 0, deepPriceQuote: 0,
    capQuote: 10_000, tiersBps: [0], minNetProfit: 0, takerFeeRate: 0.001,
  });
  expect(op).not.toBeNull();
  // effectiveBase = floorToLot(100 * 0.999, 0.1) - 0.2 = 99.9 - 0.2 = 99.7
  expect(op!.minBaseOut).toBeCloseTo(99.7, 9);
  expect(op!.desiredAggIn).toBe(99_700_000_000n);
  // agg out: 102e6 * 99.7/100 = 101.694e6 -> net = 101.694 - 100 - 0.1
  expect(op!.net).toBeCloseTo(1.594, 6);
});

test("detects sellOnDeepBook; exact-size cached quote is NOT scaled", () => {
  // DeepBook bids pay 1.05; agg sells 100 USDC -> 100 SUI (price 1.0)
  const book2: Book = {
    pair: "SUI_USDC", fetchedAt: 0,
    asks: [{ price: 1.10, quantity: 100 }],
    bids: [{ price: 1.05, quantity: 100 }],
  };
  const cache = new QuoteCache({ fireTtlMs: 3000, detectTtlMs: 5000 });
  cache.put("SUI_USDC:sellOnDeepBook", [{
    provider: "cetus", amountIn: 100_000_000n /*100 USDC*/, amountOut: 100_000_000_000n /*100 SUI*/, meta: {}, quotedAt: 0,
  }]);
  const op = findOpportunity(pair, book2, cache, {
    now: 1000, gasQuote: 0.1, deepPerBase: 0, deepPriceQuote: 0,
    capQuote: 10_000, tiersBps: [0], minNetProfit: 0, takerFeeRate: 0,
  });
  expect(op).not.toBeNull();
  expect(op!.direction).toBe("sellOnDeepBook");
  // bookQuote = 105 * (1 - 0) * (1 - 1e-4) = 104.9895 -> net = 104.9895 - 100 - 0.1
  expect(op!.net).toBeCloseTo(4.8895, 6);
  expect(op!.desiredAggIn).toBe(100_000_000n);
  // cached entry amountIn matches desiredAggIn -> not scaled, fires without re-quote
  expect(op!.scaled).toBe(false);
});

test("returns null when spread below costs", () => {
  const cache = new QuoteCache({ fireTtlMs: 3000, detectTtlMs: 5000 });
  cache.put("SUI_USDC:buyOnDeepBook", [{
    provider: "cetus", amountIn: 100_000_000_000n, amountOut: 100_000_000n, meta: {}, quotedAt: 0,
  }]);
  const op = findOpportunity(pair, book, cache, {
    now: 1000, gasQuote: 0.1, deepPerBase: 0, deepPriceQuote: 0,
    capQuote: 10_000, tiersBps: [0], minNetProfit: 0, takerFeeRate: 0,
  });
  expect(op).toBeNull();
});
