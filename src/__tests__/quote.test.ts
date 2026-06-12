/**
 * quote.test.ts — unit tests for quotePath / bestRoute.
 *
 * All pool state is seeded via a minimal StoreView stub; no RPC.
 */

import { describe, expect, test } from "bun:test";
import { quotePath, bestRoute, type StoreView } from "../router/quote.ts";
import { LocalRouter } from "../router/localRouter.ts";
import { ammQuoteOut } from "../router/math/amm.ts";
import { clmmQuoteOut, sqrtPriceAtTick } from "../router/math/clmm.ts";
import type { Hop } from "../router/graph.ts";
import type { PoolState, AmmPoolState, ClmmPoolState } from "../router/state.ts";
import { SETTINGS } from "../config.ts";

// ---------------------------------------------------------------------------
// Stub store
// ---------------------------------------------------------------------------

interface StoreEntry {
  state: PoolState;
  fetchedAt: number;
}

function makeStore(
  entries: Record<string, StoreEntry>,
  dirty: Set<string> = new Set(),
): StoreView {
  return {
    getState(id) {
      const e = entries[id];
      return e ? { state: e.state, fetchedAt: e.fetchedAt } : undefined;
    },
    isDirty(id) { return dirty.has(id); },
    oldestOnPath(ids) {
      let min = Infinity;
      for (const id of ids) {
        const e = entries[id];
        if (!e) return 0;
        if (e.fetchedAt < min) min = e.fetchedAt;
      }
      return min === Infinity ? 0 : min;
    },
  };
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

// AMM pool: SUI→USDC direction (reserveX=SUI, reserveY=USDC)
const AMM_STATE: AmmPoolState = {
  kind: "amm",
  reserveX: 1_000_000_000_000n, // 1000 SUI (9 dec)
  reserveY:  3_000_000_000n,    // 3000 USDC (6 dec)
  feeRate: 30n,
};
const AMM_FEE_DENOM = 10_000n;

// AMM pool 2: USDC→DEEP (reserveX=USDC, reserveY=DEEP)
const AMM_STATE2: AmmPoolState = {
  kind: "amm",
  reserveX:  2_000_000_000n,    // 2000 USDC (6 dec)
  reserveY: 10_000_000_000n,    // 10000 DEEP (6 dec)
  feeRate: 30n,
};

function makeAmmHop(poolId: string, aToB: boolean): Hop {
  return {
    pool: {
      poolId,
      dex: "flowx_v2",
      coinA: "0x::sui::SUI",
      coinB: "0x::usdc::USDC",
      feeRate: 30n,
      feeDenom: AMM_FEE_DENOM,
    },
    aToB,
  };
}

function makeClmmHop(poolId: string, aToB: boolean): Hop {
  return {
    pool: {
      poolId,
      dex: "cetus",
      coinA: "0x::a::A",
      coinB: "0x::b::B",
      feeRate: 2500n,
      feeDenom: 1_000_000n,
    },
    aToB,
  };
}

function freshClmmState(): ClmmPoolState {
  const tick = 100;
  return {
    kind: "clmm",
    sqrtPriceX64: sqrtPriceAtTick(tick),
    liquidity: 10_000_000_000_000n,
    tickCurrent: tick,
    tickSpacing: 60,
    feeRate: 2500n,
    ticks: [
      { index: -120, liquidityNet: 1_000_000_000n },
      { index:  120, liquidityNet: -1_000_000_000n },
    ],
    tickWindowLo: -600,
    tickWindowHi:  600,
  };
}

const NOW = Date.now();
const FRESH = NOW - 100; // 100 ms old — well within stateDetectMs

// ---------------------------------------------------------------------------
// quotePath — happy path: single AMM hop
// ---------------------------------------------------------------------------

describe("quotePath — single AMM hop (aToB)", () => {
  test("result equals manual ammQuoteOut call", () => {
    const store = makeStore({ "pool-a": { state: AMM_STATE, fetchedAt: FRESH } });
    const hop = makeAmmHop("pool-a", true);
    const amountIn = 1_000_000_000n; // 1 SUI

    const result = quotePath([hop], amountIn, store, NOW);
    expect(result).not.toBeNull();

    const expected = ammQuoteOut(
      amountIn,
      AMM_STATE.reserveX,
      AMM_STATE.reserveY,
      AMM_STATE.feeRate,
      AMM_FEE_DENOM,
    );
    expect(result!.amountOut).toBe(expected);
    expect(result!.perHop.length).toBe(1);
    expect(result!.perHop[0]!.amountIn).toBe(amountIn);
    expect(result!.perHop[0]!.amountOut).toBe(expected);
  });

  test("reverse direction uses reserveY as reserveIn", () => {
    const store = makeStore({ "pool-a": { state: AMM_STATE, fetchedAt: FRESH } });
    const hop = makeAmmHop("pool-a", false); // bToA: USDC→SUI
    const amountIn = 1_000_000n; // 1 USDC

    const result = quotePath([hop], amountIn, store, NOW);
    expect(result).not.toBeNull();

    const expected = ammQuoteOut(
      amountIn,
      AMM_STATE.reserveY, // USDC is reserveY
      AMM_STATE.reserveX, // SUI is reserveX
      AMM_STATE.feeRate,
      AMM_FEE_DENOM,
    );
    expect(result!.amountOut).toBe(expected);
  });
});

// ---------------------------------------------------------------------------
// quotePath — 2-hop AMM composition
// ---------------------------------------------------------------------------

describe("quotePath — 2-hop AMM composition", () => {
  test("2-hop result equals manual composition of two ammQuoteOut calls", () => {
    const entries: Record<string, StoreEntry> = {
      "pool-1": { state: AMM_STATE,  fetchedAt: FRESH },
      "pool-2": { state: AMM_STATE2, fetchedAt: FRESH },
    };
    const store = makeStore(entries);

    // hop1: SUI→USDC (pool-1 aToB), hop2: USDC→DEEP (pool-2 aToB)
    const hop1: Hop = {
      pool: { poolId: "pool-1", dex: "flowx_v2", coinA: "sui", coinB: "usdc", feeRate: 30n, feeDenom: AMM_FEE_DENOM },
      aToB: true,
    };
    const hop2: Hop = {
      pool: { poolId: "pool-2", dex: "flowx_v2", coinA: "usdc", coinB: "deep", feeRate: 30n, feeDenom: AMM_FEE_DENOM },
      aToB: true,
    };

    const amountIn = 1_000_000_000n;
    const result = quotePath([hop1, hop2], amountIn, store, NOW);
    expect(result).not.toBeNull();

    // Manual composition
    const out1 = ammQuoteOut(amountIn, AMM_STATE.reserveX, AMM_STATE.reserveY, 30n, AMM_FEE_DENOM);
    const out2 = ammQuoteOut(out1,    AMM_STATE2.reserveX, AMM_STATE2.reserveY, 30n, AMM_FEE_DENOM);

    expect(result!.amountOut).toBe(out2);
    expect(result!.perHop[0]!.amountOut).toBe(out1);
    expect(result!.perHop[1]!.amountIn).toBe(out1);
    expect(result!.perHop[1]!.amountOut).toBe(out2);
  });
});

// ---------------------------------------------------------------------------
// quotePath — null conditions
// ---------------------------------------------------------------------------

describe("quotePath — null on stale state", () => {
  test("stale pool → null", () => {
    const staleAt = NOW - SETTINGS.stateDetectMs - 1;
    const store = makeStore({ "pool-a": { state: AMM_STATE, fetchedAt: staleAt } });
    const result = quotePath([makeAmmHop("pool-a", true)], 1_000_000n, store, NOW);
    expect(result).toBeNull();
  });

  test("exactly at stateDetectMs boundary → not null (strict >, not >=)", () => {
    const staleAt = NOW - SETTINGS.stateDetectMs; // exactly at boundary — now - fetchedAt === staleDetectMs → NOT stale (> not >=)
    // Since check is > (strictly greater), exactly at boundary is still ok
    const store = makeStore({ "pool-a": { state: AMM_STATE, fetchedAt: staleAt } });
    const result = quotePath([makeAmmHop("pool-a", true)], 1_000_000n, store, NOW);
    // now - fetchedAt === staleDetectMs, which is NOT > staleDetectMs → ok
    expect(result).not.toBeNull();
  });

  test("1ms past staleDetectMs → null", () => {
    const staleAt = NOW - SETTINGS.stateDetectMs - 1;
    const store = makeStore({ "pool-a": { state: AMM_STATE, fetchedAt: staleAt } });
    const result = quotePath([makeAmmHop("pool-a", true)], 1_000_000n, store, NOW);
    expect(result).toBeNull();
  });
});

describe("quotePath — null on missing state", () => {
  test("pool id not in store → null", () => {
    const store = makeStore({});
    const result = quotePath([makeAmmHop("pool-missing", true)], 1_000_000n, store, NOW);
    expect(result).toBeNull();
  });

  test("second hop missing → null", () => {
    const store = makeStore({ "pool-1": { state: AMM_STATE, fetchedAt: FRESH } });
    const hop1: Hop = { pool: { poolId: "pool-1", dex: "flowx_v2", coinA: "a", coinB: "b", feeRate: 30n, feeDenom: 10_000n }, aToB: true };
    const hop2: Hop = { pool: { poolId: "pool-missing", dex: "flowx_v2", coinA: "b", coinB: "c", feeRate: 30n, feeDenom: 10_000n }, aToB: true };
    const result = quotePath([hop1, hop2], 1_000_000n, store, NOW);
    expect(result).toBeNull();
  });
});

describe("quotePath — null on dirty pool", () => {
  test("dirty pool → null", () => {
    const store = makeStore(
      { "pool-a": { state: AMM_STATE, fetchedAt: FRESH } },
      new Set(["pool-a"]),
    );
    const result = quotePath([makeAmmHop("pool-a", true)], 1_000_000n, store, NOW);
    expect(result).toBeNull();
  });
});

describe("quotePath — null on CLMM failure", () => {
  test("clmm zeroLiquidity → null", () => {
    // Pool with no ticks and zero liquidity causes zeroLiquidity
    const badClmm: ClmmPoolState = {
      kind: "clmm",
      sqrtPriceX64: sqrtPriceAtTick(0),
      liquidity: 0n,
      tickCurrent: 0,
      tickSpacing: 60,
      feeRate: 2500n,
      ticks: [],
      tickWindowLo: -60,
      tickWindowHi: 60,
    };
    const store = makeStore({ "clmm-pool": { state: badClmm, fetchedAt: FRESH } });
    const result = quotePath([makeClmmHop("clmm-pool", true)], 1_000_000_000n, store, NOW);
    expect(result).toBeNull();
  });

  test("clmm with insufficient tick window → null (insufficientTickData)", () => {
    // Tiny window with no ticks but non-zero liquidity → insufficientTickData when input
    // pushes price to window edge
    const tinyWindow: ClmmPoolState = {
      kind: "clmm",
      sqrtPriceX64: sqrtPriceAtTick(0),
      liquidity: 1_000_000_000_000n,
      tickCurrent: 0,
      tickSpacing: 1,
      feeRate: 2500n,
      ticks: [], // no initialized ticks
      tickWindowLo: -1,
      tickWindowHi: 1,
    };
    const store = makeStore({ "clmm-pool": { state: tinyWindow, fetchedAt: FRESH } });
    const result = quotePath([makeClmmHop("clmm-pool", true)], 1_000_000_000_000n, store, NOW);
    expect(result).toBeNull();
  });
});

describe("quotePath — null on zero amounts", () => {
  test("amountIn = 0 → null", () => {
    const store = makeStore({ "pool-a": { state: AMM_STATE, fetchedAt: FRESH } });
    const result = quotePath([makeAmmHop("pool-a", true)], 0n, store, NOW);
    expect(result).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// quotePath / bestRoute — onTickDataGap callback
// ---------------------------------------------------------------------------

/** No ticks, tiny window, non-zero liquidity → insufficientTickData on a big input. */
function tinyWindowState(): ClmmPoolState {
  return {
    kind: "clmm",
    sqrtPriceX64: sqrtPriceAtTick(0),
    liquidity: 1_000_000_000_000n,
    tickCurrent: 0,
    tickSpacing: 1,
    feeRate: 2500n,
    ticks: [],
    tickWindowLo: -1,
    tickWindowHi: 1,
  };
}

describe("quotePath — onTickDataGap callback", () => {
  test("insufficientTickData → callback invoked with the failing poolId", () => {
    const store = makeStore({ "clmm-pool": { state: tinyWindowState(), fetchedAt: FRESH } });
    const gaps: string[] = [];
    const result = quotePath(
      [makeClmmHop("clmm-pool", true)],
      1_000_000_000_000n,
      store,
      NOW,
      (id) => gaps.push(id),
    );
    expect(result).toBeNull();
    expect(gaps).toEqual(["clmm-pool"]);
  });

  test("zeroLiquidity → callback NOT invoked", () => {
    const badClmm: ClmmPoolState = {
      kind: "clmm",
      sqrtPriceX64: sqrtPriceAtTick(0),
      liquidity: 0n,
      tickCurrent: 0,
      tickSpacing: 60,
      feeRate: 2500n,
      ticks: [],
      tickWindowLo: -60,
      tickWindowHi: 60,
    };
    const store = makeStore({ "clmm-pool": { state: badClmm, fetchedAt: FRESH } });
    const gaps: string[] = [];
    const result = quotePath(
      [makeClmmHop("clmm-pool", true)],
      1_000_000_000n,
      store,
      NOW,
      (id) => gaps.push(id),
    );
    expect(result).toBeNull();
    expect(gaps).toEqual([]);
  });

  test("bestRoute threads onTickDataGap through to quotePath", () => {
    const store = makeStore({
      "clmm-gap": { state: tinyWindowState(), fetchedAt: FRESH },
      "clmm-good": { state: freshClmmState(), fetchedAt: FRESH },
    });
    const gapPath: Hop[] = [makeClmmHop("clmm-gap", true)];
    const goodPath: Hop[] = [makeClmmHop("clmm-good", true)];
    const gaps: string[] = [];

    // 1e9: blows the gap pool's ±1-tick window but fits inside the good pool's
    const result = bestRoute([gapPath, goodPath], 1_000_000_000n, store, NOW, (id) =>
      gaps.push(id),
    );
    expect(gaps).toEqual(["clmm-gap"]);
    expect(result).not.toBeNull();
    expect(result!.path).toBe(goodPath);
  });
});

// ---------------------------------------------------------------------------
// quotePath — CLMM happy path
// ---------------------------------------------------------------------------

describe("quotePath — CLMM happy path", () => {
  test("clmm single hop matches direct clmmQuoteOut call", () => {
    const clmm = freshClmmState();
    const store = makeStore({ "clmm-pool": { state: clmm, fetchedAt: FRESH } });
    const hop = makeClmmHop("clmm-pool", true);
    const amountIn = 100_000_000n;

    const result = quotePath([hop], amountIn, store, NOW);

    const expected = clmmQuoteOut(clmm, amountIn, true);
    expect(expected.ok).toBe(true);
    if (!expected.ok) return;

    expect(result).not.toBeNull();
    expect(result!.amountOut).toBe(expected.amountOut);
  });
});

// ---------------------------------------------------------------------------
// bestRoute
// ---------------------------------------------------------------------------

describe("bestRoute", () => {
  function makeAmmState(reserveIn: bigint, reserveOut: bigint): AmmPoolState {
    return { kind: "amm", reserveX: reserveIn, reserveY: reserveOut, feeRate: 30n };
  }

  test("picks the path with higher amountOut", () => {
    // Path A: reserveX=1000, reserveY=2000  (better price)
    // Path B: reserveX=1000, reserveY=1000  (worse price)
    const stA: AmmPoolState = makeAmmState(1_000_000n, 2_000_000n);
    const stB: AmmPoolState = makeAmmState(1_000_000n, 1_000_000n);

    const entries: Record<string, StoreEntry> = {
      "pool-a": { state: stA, fetchedAt: FRESH },
      "pool-b": { state: stB, fetchedAt: FRESH },
    };
    const store = makeStore(entries);

    const pathA: Hop[] = [{ pool: { poolId: "pool-a", dex: "flowx_v2", coinA: "x", coinB: "y", feeRate: 30n, feeDenom: 10_000n }, aToB: true }];
    const pathB: Hop[] = [{ pool: { poolId: "pool-b", dex: "flowx_v2", coinA: "x", coinB: "y", feeRate: 30n, feeDenom: 10_000n }, aToB: true }];

    const result = bestRoute([pathA, pathB], 100_000n, store, NOW);
    expect(result).not.toBeNull();
    // Path A gives more out
    const outA = ammQuoteOut(100_000n, 1_000_000n, 2_000_000n, 30n, 10_000n);
    expect(result!.amountOut).toBe(outA);
    expect(result!.path).toBe(pathA);
  });

  test("returns null if all paths fail (e.g. all stale)", () => {
    const staleAt = NOW - SETTINGS.stateDetectMs - 1;
    const store = makeStore({
      "pool-a": { state: AMM_STATE, fetchedAt: staleAt },
      "pool-b": { state: AMM_STATE, fetchedAt: staleAt },
    });
    const pathA: Hop[] = [makeAmmHop("pool-a", true)];
    const pathB: Hop[] = [makeAmmHop("pool-b", true)];

    const result = bestRoute([pathA, pathB], 100_000n, store, NOW);
    expect(result).toBeNull();
  });

  test("skips null paths and returns best viable path", () => {
    const staleAt = NOW - SETTINGS.stateDetectMs - 1;
    const entries: Record<string, StoreEntry> = {
      "pool-stale": { state: AMM_STATE,  fetchedAt: staleAt },
      "pool-good":  { state: AMM_STATE2, fetchedAt: FRESH },
    };
    const store = makeStore(entries);

    const stalePath: Hop[] = [{ pool: { poolId: "pool-stale", dex: "flowx_v2", coinA: "a", coinB: "b", feeRate: 30n, feeDenom: 10_000n }, aToB: true }];
    const goodPath:  Hop[] = [{ pool: { poolId: "pool-good",  dex: "flowx_v2", coinA: "a", coinB: "b", feeRate: 30n, feeDenom: 10_000n }, aToB: true }];

    const result = bestRoute([stalePath, goodPath], 100_000n, store, NOW);
    expect(result).not.toBeNull();
    expect(result!.path).toBe(goodPath);
  });

  test("returns null for empty paths array", () => {
    const store = makeStore({});
    const result = bestRoute([], 100_000n, store, NOW);
    expect(result).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// LocalRouter.pairsUsingPool — returns bot poolKeys, not direction strings
// ---------------------------------------------------------------------------

describe("LocalRouter.pairsUsingPool", () => {
  // Minimal StateRpc stub — LocalRouter constructor only stores it; no RPC
  // calls are made at construction time.
  const stubClient = {
    getObject: async () => ({}),
    multiGetObjects: async () => [],
    getDynamicFields: async () => ({ data: [], nextCursor: null, hasNextPage: false }),
  };

  const router = new LocalRouter(stubClient);

  test("Cetus USDC/SUI pool → includes SUI_USDC poolKey", () => {
    // 0xb8d7d9... is the Cetus USDC/SUI 2500bps pool in ROUTER_POOLS
    const result = router.pairsUsingPool(
      "0xb8d7d9e66a60c239e7a60110efcf8de6c705580ed924d0dde141f4a0e2c90105",
    );
    expect(result).toContain("SUI_USDC");
    // Must be poolKey format — no arrow notation
    for (const key of result) {
      expect(key).not.toContain("->");
    }
  });

  test("FlowX v2 SUI/USDC pool → includes SUI_USDC poolKey", () => {
    // 0x8eba28... is the FlowX v2 SUI/USDC pool in ROUTER_POOLS
    const result = router.pairsUsingPool(
      "0x8eba28d4fef9750f52baaaed896d096b0765973ca6c8f193870236b5451a413c",
    );
    expect(result).toContain("SUI_USDC");
    for (const key of result) {
      expect(key).not.toContain("->");
    }
  });

  test("unknown pool ID → empty array", () => {
    const result = router.pairsUsingPool("0x0000000000000000000000000000000000000000000000000000000000000000");
    expect(result).toEqual([]);
  });

  test("results are deduped (no duplicate poolKeys)", () => {
    const result = router.pairsUsingPool(
      "0xb8d7d9e66a60c239e7a60110efcf8de6c705580ed924d0dde141f4a0e2c90105",
    );
    const unique = [...new Set(result)];
    expect(result.length).toBe(unique.length);
  });
});
