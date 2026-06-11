import { describe, expect, test } from "bun:test";
import { QuoteCache } from "../quoteCache.ts";

const q = (amountIn: bigint, amountOut: bigint, quotedAt: number) =>
  ({ provider: "cetus", amountIn, amountOut, meta: {}, quotedAt });

describe("QuoteCache", () => {
  test("exact-amount fresh quote -> band fire", () => {
    const c = new QuoteCache({ fireTtlMs: 3000, detectTtlMs: 5000 });
    c.put("SUI_USDC:buyOnDeepBook", [q(100n, 360n, 1000)]);
    const r = c.lookup("SUI_USDC:buyOnDeepBook", 100n, 2000);
    expect(r?.band).toBe("fire");
    expect(r?.estAmountOut).toBe(360n);
  });
  test("scales amountOut linearly for different amountIn", () => {
    const c = new QuoteCache({ fireTtlMs: 3000, detectTtlMs: 5000 });
    c.put("k", [q(100n, 360n, 0)]);
    const r = c.lookup("k", 50n, 1000);
    expect(r?.estAmountOut).toBe(180n);
    expect(r?.scaled).toBe(true);
  });
  test("band detect between fire and detect TTL", () => {
    const c = new QuoteCache({ fireTtlMs: 3000, detectTtlMs: 5000 });
    c.put("k", [q(100n, 360n, 0)]);
    expect(c.lookup("k", 100n, 4000)?.band).toBe("detect");
  });
  test("expired -> null", () => {
    const c = new QuoteCache({ fireTtlMs: 3000, detectTtlMs: 5000 });
    c.put("k", [q(100n, 360n, 0)]);
    expect(c.lookup("k", 100n, 6000)).toBeNull();
  });
  test("picks nearest amountIn among entries", () => {
    const c = new QuoteCache({ fireTtlMs: 3000, detectTtlMs: 5000 });
    c.put("k", [q(100n, 360n, 0), q(1000n, 3500n, 0)]);
    const r = c.lookup("k", 900n, 1000);
    expect(r?.estAmountOut).toBe(3150n); // scaled from the 1000 entry
  });
});
