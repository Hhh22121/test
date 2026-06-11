import { describe, expect, test } from "bun:test";
import { pickFlashloanPool, computeBorrow } from "../executor.ts";

describe("pickFlashloanPool", () => {
  test("skips the trade pool itself", () => {
    const r = pickFlashloanPool("USDC", "SUI_USDC");
    expect(r.poolKey).toBe("USDT_USDC");
  });
  test("uses first preference when trade pool differs", () => {
    const r = pickFlashloanPool("USDC", "WAL_USDC");
    expect(r.poolKey).toBe("SUI_USDC");
    expect(r.side).toBe("quote");
  });
  test("SUI funding", () => {
    expect(pickFlashloanPool("SUI", "WAL_SUI").poolKey).toBe("SUI_USDC");
    expect(pickFlashloanPool("SUI", "SUI_USDC").poolKey).toBe("WAL_SUI");
  });
});

describe("computeBorrow", () => {
  test("adds deep cost and 0.1% buffer", () => {
    expect(computeBorrow(1000, 2)).toBeCloseTo(1003.002, 6);
  });
});
