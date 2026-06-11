import { describe, expect, test } from "bun:test";
import { walkTiers } from "../book.ts";
import type { BookLevel } from "../types.ts";

const asks: BookLevel[] = [
  { price: 1.0, quantity: 100 },
  { price: 1.0005, quantity: 200 }, // 5 bps above best
  { price: 1.002, quantity: 300 },  // 20 bps above best
];
const bids: BookLevel[] = [
  { price: 0.999, quantity: 100 },
  { price: 0.9985, quantity: 200 }, // ~5 bps below best
  { price: 0.997, quantity: 300 },  // ~20 bps below best
];

describe("walkTiers asks (buy base)", () => {
  test("tier 0 bps takes only best level", () => {
    const tiers = walkTiers(asks, "ask", [0], 1e9, 0.1, 1);
    expect(tiers[0]!.amountBase).toBe(100);
    expect(tiers[0]!.amountQuote).toBeCloseTo(100 * 1.0, 9);
  });
  test("tier 10 bps includes second level, exact quote walk", () => {
    const [t] = walkTiers(asks, "ask", [10], 1e9, 0.1, 1);
    expect(t!.amountBase).toBe(300);
    expect(t!.amountQuote).toBeCloseTo(100 * 1.0 + 200 * 1.0005, 9);
  });
  test("tier 30 bps includes all three", () => {
    const [t] = walkTiers(asks, "ask", [30], 1e9, 0.1, 1);
    expect(t!.amountBase).toBe(600);
  });
  test("capQuote truncates and lot-rounds partial level", () => {
    // cap 150 quote: 100@1.0 + 50/1.0005 = 49.975 base -> lot 0.1 -> 49.9
    const [t] = walkTiers(asks, "ask", [10], 150, 0.1, 1);
    expect(t!.amountBase).toBeCloseTo(149.9, 9);
    expect(t!.amountQuote).toBeCloseTo(100 * 1.0 + 49.9 * 1.0005, 9);
  });
  test("below minSize returns null tier", () => {
    const [t] = walkTiers([{ price: 1, quantity: 0.5 }], "ask", [0], 1e9, 0.1, 1);
    expect(t).toBeNull();
  });
});

describe("walkTiers bids (sell base)", () => {
  test("tier 10 bps: levels within 10bps BELOW best bid", () => {
    const [t] = walkTiers(bids, "bid", [10], 1e9, 0.1, 1);
    expect(t!.amountBase).toBe(300);
    expect(t!.amountQuote).toBeCloseTo(100 * 0.999 + 200 * 0.9985, 9);
  });
  test("empty book returns null", () => {
    const [t] = walkTiers([], "bid", [10], 1e9, 0.1, 1);
    expect(t).toBeNull();
  });
});
