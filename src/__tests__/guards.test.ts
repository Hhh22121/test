import { describe, expect, test } from "bun:test";
import { PairGuard } from "../guards.ts";

describe("PairGuard", () => {
  test("lock blocks concurrent fire, release unblocks", () => {
    const g = new PairGuard({ maxReverts: 3, cooldownMs: 30000 });
    expect(g.tryAcquire("p", 0)).toBe(true);
    expect(g.tryAcquire("p", 0)).toBe(false);
    g.release("p");
    expect(g.tryAcquire("p", 1)).toBe(true);
  });
  test("3 consecutive reverts -> cooldown, success resets", () => {
    const g = new PairGuard({ maxReverts: 3, cooldownMs: 30000 });
    for (let i = 0; i < 3; i++) { g.tryAcquire("p", 0); g.onRevert("p", 0); g.release("p"); }
    expect(g.tryAcquire("p", 10_000)).toBe(false);  // cooling down
    expect(g.tryAcquire("p", 31_000)).toBe(true);   // cooldown over
    g.onSuccess("p"); g.release("p");
    g.tryAcquire("p", 31_001); g.onRevert("p", 31_001); g.release("p");
    expect(g.tryAcquire("p", 31_002)).toBe(true);   // counter was reset by success
  });
});
