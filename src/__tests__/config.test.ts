import { describe, expect, test } from "bun:test";
import { PAIRS, toRaw, toHuman, SETTINGS } from "../config.ts";

describe("config", () => {
  test("8 pairs, quote is SUI or USDC", () => {
    expect(PAIRS.length).toBe(8);
    for (const p of PAIRS) expect(["SUI", "USDC"]).toContain(p.quote.symbol);
  });
  test("toRaw/toHuman roundtrip", () => {
    expect(toRaw(1.5, 9)).toBe(1_500_000_000n);
    expect(toHuman(1_500_000n, 6)).toBe(1.5);
    expect(toRaw(0.1, 6)).toBe(100_000n);
  });
  test("tiers ascending", () => {
    const t = SETTINGS.depthTiersBps;
    expect([...t].sort((a, b) => a - b)).toEqual(t);
  });
});
