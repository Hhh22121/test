import { describe, expect, test } from "bun:test";
import { netProfitQuote, pickBest } from "../profit.ts";

describe("netProfitQuote", () => {
  test("buyOnDeepBook profitable", () => {
    // buy 100 base for 100 quote on DB, agg sells 100 base for 101.5 quote
    const net = netProfitQuote("buyOnDeepBook", { bookQuote: 100, aggQuote: 101.5, deepFeeQuote: 0.2, gasQuote: 0.1 });
    expect(net).toBeCloseTo(1.2, 9);
  });
  test("sellOnDeepBook profitable", () => {
    // agg buys base for 100 quote, DB bids pay 101
    const net = netProfitQuote("sellOnDeepBook", { bookQuote: 101, aggQuote: 100, deepFeeQuote: 0.2, gasQuote: 0.1 });
    expect(net).toBeCloseTo(0.7, 9);
  });
});

describe("pickBest", () => {
  test("returns highest net candidate above threshold", () => {
    const best = pickBest([
      { net: 0.5, id: "a" }, { net: 1.5, id: "b" }, { net: -2, id: "c" },
    ], 0);
    expect((best as any).id).toBe("b");
  });
  test("returns null when all below threshold", () => {
    expect(pickBest([{ net: -0.1 }], 0)).toBeNull();
  });
});
