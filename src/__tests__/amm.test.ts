import { describe, expect, test } from "bun:test";
import { ammQuoteOut } from "../router/math/amm.ts";

describe("ammQuoteOut", () => {
  test("known small numbers: 1000 in, 1M/1M reserves, 30/10000 fee", () => {
    const amountIn = 1000n;
    const reserveIn = 1_000_000n;
    const reserveOut = 1_000_000n;
    const feeRate = 30n;
    const feeDenom = 10_000n;

    // Manual calculation:
    // inAfterFee = 1000 * (10000 - 30) / 10000 = 1000 * 9970 / 10000 = 997
    // out = 1000000 * 997 / (1000000 + 997)
    //     = 997000000 / 1000997 = 996 (floor division)
    const expected = 996n;

    const result = ammQuoteOut(amountIn, reserveIn, reserveOut, feeRate, feeDenom);
    expect(result).toBe(expected);
  });

  test("zero amount returns zero", () => {
    const result = ammQuoteOut(0n, 1_000_000n, 1_000_000n, 30n, 10_000n);
    expect(result).toBe(0n);
  });

  test("fee rate zero: out = reserveOut * amountIn / (reserveIn + amountIn)", () => {
    const amountIn = 1000n;
    const reserveIn = 1_000_000n;
    const reserveOut = 1_000_000n;
    const feeRate = 0n;
    const feeDenom = 10_000n;

    // inAfterFee = 1000 * (10000 - 0) / 10000 = 1000 * 10000 / 10000 = 1000
    // out = 1000000 * 1000 / (1000000 + 1000) = 1000000000 / 1001000 = 999 (floor division)
    const expected = 999n;

    const result = ammQuoteOut(amountIn, reserveIn, reserveOut, feeRate, feeDenom);
    expect(result).toBe(expected);
  });

  test("real fixture: 16030333263099 SUI / 12123430716 USDC, 1B SUI in, 30/10000 fee", () => {
    const amountIn = 1_000_000_000n; // 1 SUI (9 decimals)
    const reserveIn = 16030333263099n; // SUI side
    const reserveOut = 12123430716n; // USDC side (6 decimals)
    const feeRate = 30n;
    const feeDenom = 10_000n;

    // Manual calculation:
    // inAfterFee = 1000000000 * (10000 - 30) / 10000 = 1000000000 * 9970 / 10000 = 997000000
    // out = 12123430716 * 997000000 / (16030333263099 + 997000000)
    //     = 12094917183652 / 16031330263099 = 753964 (floor division)
    const expected = 753964n;

    const result = ammQuoteOut(amountIn, reserveIn, reserveOut, feeRate, feeDenom);
    expect(result).toBe(expected);
    // Also assert in range as sanity check
    expect(result).toBeGreaterThanOrEqual(754_000n - 1000n);
    expect(result).toBeLessThanOrEqual(757_000n);
  });
});
