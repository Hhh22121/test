import { describe, expect, test } from "bun:test";
import { ROUTER_POOLS, IDS, USDT_TYPE } from "../router/pools.ts";
import { PAIRS, TOKENS } from "../config.ts";

describe("ROUTER_POOLS", () => {
  test("contains exactly 12 pools", () => {
    expect(ROUTER_POOLS.length).toBe(12);
  });

  test("no duplicate poolIds", () => {
    const ids = ROUTER_POOLS.map((p) => p.poolId);
    const unique = new Set(ids);
    expect(unique.size).toBe(ids.length);
  });

  test("every pool has non-empty poolId, coinA, coinB", () => {
    for (const p of ROUTER_POOLS) {
      expect(p.poolId.length).toBeGreaterThan(0);
      expect(p.coinA.length).toBeGreaterThan(0);
      expect(p.coinB.length).toBeGreaterThan(0);
    }
  });

  test("dex is one of the allowed DexType values", () => {
    const allowed = new Set(["cetus", "flowx_v2", "flowx_v3"]);
    for (const p of ROUTER_POOLS) {
      expect(allowed.has(p.dex)).toBe(true);
    }
  });

  test("feeRate and feeDenom are bigint", () => {
    for (const p of ROUTER_POOLS) {
      expect(typeof p.feeRate).toBe("bigint");
      expect(typeof p.feeDenom).toBe("bigint");
    }
  });

  test("feeDenom matches expected value per dex", () => {
    for (const p of ROUTER_POOLS) {
      if (p.dex === "flowx_v2") {
        expect(p.feeDenom).toBe(10_000n);
      } else {
        // cetus and flowx_v3
        expect(p.feeDenom).toBe(1_000_000n);
      }
    }
  });

  test("every bot token (excluding SEND) appears in at least one pool", () => {
    // Derive bot tokens from PAIRS/TOKENS, excluding SEND.
    // A bot token is any token that appears as base or quote in a PAIR.
    const botTokenTypes = new Set<string>();
    for (const pair of PAIRS) {
      if (pair.base.symbol !== "SEND") botTokenTypes.add(pair.base.type);
      if (pair.quote.symbol !== "SEND") botTokenTypes.add(pair.quote.type);
    }

    const poolCoinTypes = new Set<string>();
    for (const p of ROUTER_POOLS) {
      poolCoinTypes.add(p.coinA);
      poolCoinTypes.add(p.coinB);
    }

    for (const tokenType of botTokenTypes) {
      expect(poolCoinTypes.has(tokenType)).toBe(true);
    }
  });
});

describe("IDS", () => {
  test("MIN_SQRT_PRICE and MAX_SQRT_PRICE are bigint", () => {
    expect(typeof IDS.MIN_SQRT_PRICE).toBe("bigint");
    expect(typeof IDS.MAX_SQRT_PRICE).toBe("bigint");
  });

  test("MIN_SQRT_PRICE < MAX_SQRT_PRICE", () => {
    expect(IDS.MIN_SQRT_PRICE < IDS.MAX_SQRT_PRICE).toBe(true);
  });

  test("CLOCK is 0x6", () => {
    expect(IDS.CLOCK).toBe("0x6");
  });
});

describe("USDT_TYPE", () => {
  test("is the live-verified USDT coin type", () => {
    expect(USDT_TYPE).toBe(
      "0x375f70cf2ae4c00bf37117d0c85a2c71545e6ee05c4a5c7d282cd66a4504b068::usdt::USDT",
    );
  });
});
