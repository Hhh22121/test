import { describe, expect, test } from "bun:test";
import { PoolStateStore, type ClmmPoolState, type AmmPoolState } from "../router/state.ts";
import { sqrtPriceAtTick } from "../router/math/clmm.ts";
import type { RouterPool } from "../router/pools.ts";

// Live RPC paths are covered by scripts/smoke-pools.ts; these tests cover the
// store's pure parts with a stub client, plus refreshPool's tick-directory
// caching / halted-pool flagging with a fake counting RPC (below).
const stubClient = {} as any;

const CETUS_POOL: RouterPool = {
  poolId: "0xcetus",
  dex: "cetus",
  coinA: "0xa::a::A",
  coinB: "0xb::b::B",
  feeRate: 2500n,
  feeDenom: 1_000_000n,
};
const V3_POOL: RouterPool = {
  poolId: "0xv3",
  dex: "flowx_v3",
  coinA: "0xa::a::A",
  coinB: "0xb::b::B",
  feeRate: 3000n,
  feeDenom: 1_000_000n,
};
const V2_POOL: RouterPool = {
  poolId: "0xv2",
  dex: "flowx_v2",
  coinA: "0xa::a::A",
  coinB: "0xb::b::B",
  feeRate: 30n,
  feeDenom: 10_000n,
};

function clmmState(): ClmmPoolState {
  return {
    kind: "clmm",
    sqrtPriceX64: sqrtPriceAtTick(100),
    liquidity: 1000n,
    tickCurrent: 100,
    tickSpacing: 60,
    feeRate: 2500n,
    ticks: [
      { index: -60, liquidityNet: 50n },
      { index: 0, liquidityNet: 10n },
      { index: 60, liquidityNet: -5n },
    ],
    tickWindowLo: -300,
    tickWindowHi: 300,
  };
}

function makeStore(pools: RouterPool[]): PoolStateStore {
  return new PoolStateStore(stubClient, pools);
}

// ---------------------------------------------------------------------------
// getState / oldestOnPath
// ---------------------------------------------------------------------------

describe("PoolStateStore.getState / oldestOnPath", () => {
  test("getState returns undefined for unknown pool", () => {
    const store = makeStore([CETUS_POOL]);
    expect(store.getState("0xnope")).toBeUndefined();
  });

  test("getState returns seeded state with fetchedAt", () => {
    const store = makeStore([CETUS_POOL]);
    const st = clmmState();
    store.seed(CETUS_POOL.poolId, st, 12345);
    expect(store.getState(CETUS_POOL.poolId)).toEqual({ state: st, fetchedAt: 12345 });
  });

  test("oldestOnPath returns min fetchedAt", () => {
    const store = makeStore([CETUS_POOL, V2_POOL]);
    store.seed(CETUS_POOL.poolId, clmmState(), 200);
    store.seed(V2_POOL.poolId, { kind: "amm", reserveX: 1n, reserveY: 1n, feeRate: 30n }, 100);
    expect(store.oldestOnPath([CETUS_POOL.poolId, V2_POOL.poolId])).toBe(100);
  });

  test("oldestOnPath returns 0 if any pool is missing", () => {
    const store = makeStore([CETUS_POOL]);
    store.seed(CETUS_POOL.poolId, clmmState(), 200);
    expect(store.oldestOnPath([CETUS_POOL.poolId, "0xmissing"])).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// applySwapEvent — cetus
// ---------------------------------------------------------------------------

describe("applySwapEvent cetus", () => {
  test("price down: crosses cached ticks in (new, old] with L -= liquidityNet", () => {
    const store = makeStore([CETUS_POOL]);
    store.seed(CETUS_POOL.poolId, clmmState(), 1);
    const after = sqrtPriceAtTick(-30);
    const ok = store.applySwapEvent(
      { pool: CETUS_POOL.poolId, after_sqrt_price: after.toString() },
      "cetus",
    );
    expect(ok).toBe(true);
    const st = store.getState(CETUS_POOL.poolId)!.state as ClmmPoolState;
    expect(st.sqrtPriceX64).toBe(after);
    expect(st.tickCurrent).toBe(-30);
    // crossed ticks 0 (net +10) and 60 (net -5): L = 1000 - 10 - (-5) = 995
    expect(st.liquidity).toBe(995n);
    expect(store.isDirty(CETUS_POOL.poolId)).toBe(false);
  });

  test("price up: crosses cached ticks in (old, new] with L += liquidityNet", () => {
    const store = makeStore([CETUS_POOL]);
    const st0 = clmmState();
    st0.sqrtPriceX64 = sqrtPriceAtTick(-30);
    st0.tickCurrent = -30;
    st0.liquidity = 995n;
    store.seed(CETUS_POOL.poolId, st0, 1);
    const after = sqrtPriceAtTick(70);
    store.applySwapEvent(
      { pool: CETUS_POOL.poolId, after_sqrt_price: after.toString() },
      "cetus",
    );
    const st = store.getState(CETUS_POOL.poolId)!.state as ClmmPoolState;
    expect(st.tickCurrent).toBe(70);
    // crossed ticks 0 (+10) and 60 (-5): L = 995 + 10 - 5 = 1000
    expect(st.liquidity).toBe(1000n);
  });

  test("no tick crossed when price stays between initialized ticks", () => {
    const store = makeStore([CETUS_POOL]);
    store.seed(CETUS_POOL.poolId, clmmState(), 1);
    const after = sqrtPriceAtTick(80); // 100 -> 80, no initialized tick in (80, 100]
    store.applySwapEvent(
      { pool: CETUS_POOL.poolId, after_sqrt_price: after.toString() },
      "cetus",
    );
    const st = store.getState(CETUS_POOL.poolId)!.state as ClmmPoolState;
    expect(st.tickCurrent).toBe(80);
    expect(st.liquidity).toBe(1000n);
  });

  test("new tick outside cached window marks pool dirty", () => {
    const store = makeStore([CETUS_POOL]);
    store.seed(CETUS_POOL.poolId, clmmState(), 1);
    const after = sqrtPriceAtTick(400); // window hi is 300
    store.applySwapEvent(
      { pool: CETUS_POOL.poolId, after_sqrt_price: after.toString() },
      "cetus",
    );
    expect(store.isDirty(CETUS_POOL.poolId)).toBe(true);
  });

  test("updates fetchedAt on apply", () => {
    const store = makeStore([CETUS_POOL]);
    store.seed(CETUS_POOL.poolId, clmmState(), 1);
    store.applySwapEvent(
      { pool: CETUS_POOL.poolId, after_sqrt_price: sqrtPriceAtTick(90).toString() },
      "cetus",
    );
    expect(store.getState(CETUS_POOL.poolId)!.fetchedAt).toBeGreaterThan(1);
  });

  test("returns false for unknown pool", () => {
    const store = makeStore([CETUS_POOL]);
    expect(
      store.applySwapEvent({ pool: "0xunknown", after_sqrt_price: "1" }, "cetus"),
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// applySwapEvent — flowx_v3
// ---------------------------------------------------------------------------

describe("applySwapEvent flowx_v3", () => {
  test("sets sqrtPrice, liquidity, tickCurrent directly from event fields", () => {
    const store = makeStore([V3_POOL]);
    store.seed(V3_POOL.poolId, clmmState(), 1);
    const ok = store.applySwapEvent(
      {
        pool_id: V3_POOL.poolId,
        sqrt_price_after: "507727474285640696",
        liquidity: "2793419991915",
        tick_index: { bits: 4294895438 }, // -71858 two's complement
      },
      "flowx_v3",
    );
    expect(ok).toBe(true);
    const st = store.getState(V3_POOL.poolId)!.state as ClmmPoolState;
    expect(st.sqrtPriceX64).toBe(507727474285640696n);
    expect(st.liquidity).toBe(2793419991915n);
    expect(st.tickCurrent).toBe(-71858);
    // -71858 is far outside the cached window [-300, 300]: dirty
    expect(store.isDirty(V3_POOL.poolId)).toBe(true);
  });

  test("tick inside window stays clean", () => {
    const store = makeStore([V3_POOL]);
    store.seed(V3_POOL.poolId, clmmState(), 1);
    store.applySwapEvent(
      {
        pool_id: V3_POOL.poolId,
        sqrt_price_after: sqrtPriceAtTick(-30).toString(),
        liquidity: "555",
        tick_index: { bits: 4294967266 }, // -30
      },
      "flowx_v3",
    );
    const st = store.getState(V3_POOL.poolId)!.state as ClmmPoolState;
    expect(st.tickCurrent).toBe(-30);
    expect(st.liquidity).toBe(555n);
    expect(store.isDirty(V3_POOL.poolId)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// applySwapEvent — flowx_v2
// ---------------------------------------------------------------------------

describe("applySwapEvent flowx_v2", () => {
  test("applies reserve deltas (x in, y out)", () => {
    const store = makeStore([V2_POOL]);
    store.seed(
      V2_POOL.poolId,
      { kind: "amm", reserveX: 1_000_000n, reserveY: 2_000_000n, feeRate: 30n },
      1,
    );
    const ok = store.applySwapEvent(
      {
        coin_x: "a::a::A", // no 0x prefix — as FlowX v2 events arrive
        coin_y: "b::b::B",
        amount_x_in: "1000",
        amount_x_out: "0",
        amount_y_in: "0",
        amount_y_out: "1990",
      },
      "flowx_v2",
    );
    expect(ok).toBe(true);
    const st = store.getState(V2_POOL.poolId)!.state as AmmPoolState;
    expect(st.reserveX).toBe(1_001_000n);
    expect(st.reserveY).toBe(1_998_010n);
  });

  test("applies reserve deltas (y in, x out)", () => {
    const store = makeStore([V2_POOL]);
    store.seed(
      V2_POOL.poolId,
      { kind: "amm", reserveX: 1_000_000n, reserveY: 2_000_000n, feeRate: 30n },
      1,
    );
    store.applySwapEvent(
      {
        coin_x: "a::a::A",
        coin_y: "b::b::B",
        amount_x_in: "0",
        amount_x_out: "498",
        amount_y_in: "1000",
        amount_y_out: "0",
      },
      "flowx_v2",
    );
    const st = store.getState(V2_POOL.poolId)!.state as AmmPoolState;
    expect(st.reserveX).toBe(999_502n);
    expect(st.reserveY).toBe(2_001_000n);
  });

  test("event with foreign coin types is ignored — reserves unchanged, returns false", () => {
    const store = makeStore([V2_POOL]);
    const initialState = { kind: "amm" as const, reserveX: 1_000_000n, reserveY: 2_000_000n, feeRate: 30n };
    store.seed(V2_POOL.poolId, initialState, 1);
    // coin_x / coin_y refer to a completely different pair
    const ok = store.applySwapEvent(
      {
        coin_x: "foreign::token::FOO",
        coin_y: "foreign::token::BAR",
        amount_x_in: "999",
        amount_x_out: "0",
        amount_y_in: "0",
        amount_y_out: "888",
      },
      "flowx_v2",
    );
    expect(ok).toBe(false);
    const st = store.getState(V2_POOL.poolId)!.state as AmmPoolState;
    expect(st.reserveX).toBe(1_000_000n); // unchanged
    expect(st.reserveY).toBe(2_000_000n); // unchanged
  });
});

// ---------------------------------------------------------------------------
// invalidateTicks
// ---------------------------------------------------------------------------

describe("invalidateTicks", () => {
  test("is callable for any pool id without throwing", () => {
    const store = makeStore([CETUS_POOL]);
    expect(() => store.invalidateTicks(CETUS_POOL.poolId)).not.toThrow();
    expect(() => store.invalidateTicks("0xnope")).not.toThrow();
  });

  test("marks pool dirty after invalidateTicks", () => {
    const store = makeStore([CETUS_POOL]);
    store.seed(CETUS_POOL.poolId, clmmState(), 1);
    expect(store.isDirty(CETUS_POOL.poolId)).toBe(false);
    store.invalidateTicks(CETUS_POOL.poolId);
    expect(store.isDirty(CETUS_POOL.poolId)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// refreshPool — fake counting RPC (tick re-discovery + halted pools)
// ---------------------------------------------------------------------------

/** Cetus Pool<A,B> content as returned by sui_getObject showContent. */
function cetusPoolContent(flags: { paused: boolean }) {
  return {
    dataType: "moveObject",
    type: "0xpkg::pool::Pool<0xa::a::A, 0xb::b::B>",
    fields: {
      current_sqrt_price: sqrtPriceAtTick(0).toString(),
      liquidity: "1000",
      current_tick_index: { fields: { bits: 0 } },
      fee_rate: "2500",
      is_pause: flags.paused,
      tick_manager: {
        fields: {
          tick_spacing: "60",
          ticks: { fields: { id: { id: "0xtickparent" } } },
        },
      },
    },
  };
}

/** FlowX v3 Pool<X,Y> content as returned by sui_getObject showContent. */
function v3PoolContent(flags: { locked: boolean }) {
  return {
    dataType: "moveObject",
    type: "0xpkg::pool::Pool<0xa::a::A, 0xb::b::B>",
    fields: {
      sqrt_price: sqrtPriceAtTick(0).toString(),
      liquidity: "1000",
      tick_index: { fields: { bits: 0 } },
      tick_spacing: "60",
      swap_fee_rate: "3000",
      locked: flags.locked,
      ticks: { fields: { id: { id: "0xtickparent" } } },
    },
  };
}

/** Fake RPC: serves `content`, counts calls, empty tick directory. */
function fakeRpc(content: () => any) {
  const counters = { getObject: 0, getDynamicFields: 0, multiGetObjects: 0 };
  const rpc = {
    async getObject() {
      counters.getObject++;
      return { data: { content: content() } };
    },
    async getDynamicFields() {
      counters.getDynamicFields++;
      return { data: [], hasNextPage: false, nextCursor: null };
    },
    async multiGetObjects() {
      counters.multiGetObjects++;
      return [];
    },
  };
  return { rpc, counters };
}

describe("refreshPool — tick directory caching and re-discovery", () => {
  test("directory discovered once, reused, and re-discovered after invalidateTicks", async () => {
    const flags = { paused: false };
    const { rpc, counters } = fakeRpc(() => cetusPoolContent(flags));
    const store = new PoolStateStore(rpc as any, [CETUS_POOL]);

    await store.refreshPool(CETUS_POOL);
    expect(counters.getDynamicFields).toBe(1); // first refresh paginates the directory

    await store.refreshPool(CETUS_POOL);
    expect(counters.getDynamicFields).toBe(1); // cached — no re-discovery

    store.invalidateTicks(CETUS_POOL.poolId);
    expect(store.isDirty(CETUS_POOL.poolId)).toBe(true);

    await store.refreshPool(CETUS_POOL);
    expect(counters.getDynamicFields).toBe(2); // dropped directory re-discovered
    expect(store.isDirty(CETUS_POOL.poolId)).toBe(false); // refresh cleared dirty
  });
});

describe("refreshPool — halted pools stay dirty (skipped by quotePath)", () => {
  test("cetus is_pause marks dirty; cleared once un-paused", async () => {
    const flags = { paused: true };
    const { rpc } = fakeRpc(() => cetusPoolContent(flags));
    const store = new PoolStateStore(rpc as any, [CETUS_POOL]);

    const r1 = await store.refreshPool(CETUS_POOL);
    expect(r1.halted).toBe(true);
    expect(store.isDirty(CETUS_POOL.poolId)).toBe(true);

    flags.paused = false;
    const r2 = await store.refreshPool(CETUS_POOL);
    expect(r2.halted).toBe(false);
    expect(store.isDirty(CETUS_POOL.poolId)).toBe(false);
  });

  test("flowx_v3 locked marks dirty", async () => {
    const flags = { locked: true };
    const { rpc } = fakeRpc(() => v3PoolContent(flags));
    const store = new PoolStateStore(rpc as any, [V3_POOL]);

    const r = await store.refreshPool(V3_POOL);
    expect(r.halted).toBe(true);
    expect(store.isDirty(V3_POOL.poolId)).toBe(true);
  });
});
