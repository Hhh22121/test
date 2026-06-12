import { describe, expect, test } from "bun:test";
import { EventRouter, Watcher, makePairResolver, type PairResolver, type WatchedEventType } from "../watcher.ts";
import type { RouterPool } from "../router/pools.ts";

const DB_FILL = "0xdb::order_info::OrderFilled";
const CETUS_SWAP = "0xcetus::pool::SwapEvent";
const V2_SWAPPED = "0xv2::pair::Swapped";
const V3_SWAP = "0xv3::pool::Swap";

const ROUTES: WatchedEventType[] = [
  { eventType: DB_FILL, poolIdField: "pool_id" },
  { eventType: CETUS_SWAP, poolIdField: "pool" },
  { eventType: V2_SWAPPED, matchByCoinTypes: true },
  { eventType: V3_SWAP, poolIdField: "pool_id" },
];

const V2_POOL: RouterPool = {
  poolId: "0xv2pool",
  dex: "flowx_v2",
  coinA: "0x2::sui::SUI",
  coinB: "0xa1b2::usdc::USDC",
  feeRate: 30n,
  feeDenom: 10_000n,
};

/** deepbook 0xpool1 -> SUI_USDC; dex pools fan out via the map below. */
const resolver = (fanOut: Record<string, string[]>): PairResolver =>
  makePairResolver({
    deepbookPoolToPair: new Map([["0xpool1", "SUI_USDC"]]),
    routerPools: [V2_POOL],
    pairsUsingPool: (poolId) => fanOut[poolId] ?? [],
  });

const router = (fanOut: Record<string, string[]> = {}) =>
  new EventRouter(ROUTES, resolver(fanOut), 500);

describe("EventRouter", () => {
  test("maps deepbook event with known pool id to its single pair", () => {
    const r = router();
    expect(r.route({ type: DB_FILL, parsedJson: { pool_id: "0xpool1" } }, 0)).toEqual(["SUI_USDC"]);
  });

  test("unknown pool -> no triggers", () => {
    const r = router();
    expect(r.route({ type: DB_FILL, parsedJson: { pool_id: "0xother" } }, 0)).toEqual([]);
  });

  test("unwatched event type -> no triggers", () => {
    const r = router();
    expect(r.route({ type: "0xfoo::bar::Baz", parsedJson: { pool_id: "0xpool1" } }, 0)).toEqual([]);
  });

  test("debounce: second event within window -> no triggers, after window -> fires", () => {
    const r = router();
    expect(r.route({ type: DB_FILL, parsedJson: { pool_id: "0xpool1" } }, 0)).toEqual(["SUI_USDC"]);
    expect(r.route({ type: DB_FILL, parsedJson: { pool_id: "0xpool1" } }, 300)).toEqual([]);
    expect(r.route({ type: DB_FILL, parsedJson: { pool_id: "0xpool1" } }, 600)).toEqual(["SUI_USDC"]);
  });

  test("fan-out: one DEX pool event -> every pair whose paths traverse it", () => {
    const r = router({ "0xcetuspool": ["SUI_USDC", "DEEP_SUI", "DEEP_USDC"] });
    expect(r.route({ type: CETUS_SWAP, parsedJson: { pool: "0xcetuspool" } }, 0).sort())
      .toEqual(["DEEP_SUI", "DEEP_USDC", "SUI_USDC"]);
  });

  test("fan-out debounce is per pairKey", () => {
    const r = router({ "0xcetuspool": ["SUI_USDC", "DEEP_SUI"], "0xother": ["DEEP_SUI", "WAL_SUI"] });
    expect(r.route({ type: CETUS_SWAP, parsedJson: { pool: "0xcetuspool" } }, 0).sort())
      .toEqual(["DEEP_SUI", "SUI_USDC"]);
    // DEEP_SUI is still inside its window; WAL_SUI is fresh
    expect(r.route({ type: CETUS_SWAP, parsedJson: { pool: "0xother" } }, 300)).toEqual(["WAL_SUI"]);
  });

  test("flowx v2: matches by coin types (event types arrive without 0x prefix)", () => {
    const r = router({ "0xv2pool": ["SUI_USDC"] });
    const ev = {
      type: V2_SWAPPED,
      parsedJson: {
        coin_x: "0000000000000000000000000000000000000000000000000000000000000002::sui::SUI",
        coin_y: "a1b2::usdc::USDC",
      },
    };
    expect(r.route(ev, 0)).toEqual(["SUI_USDC"]);
  });

  test("flowx v2: unknown coin types -> no triggers", () => {
    const r = router({ "0xv2pool": ["SUI_USDC"] });
    const ev = { type: V2_SWAPPED, parsedJson: { coin_x: "dead::beef::BEEF", coin_y: "a1b2::usdc::USDC" } };
    expect(r.route(ev, 0)).toEqual([]);
  });

  test("v3 event uses pool_id field", () => {
    const r = router({ "0xv3pool": ["SUI_USDC"] });
    expect(r.route({ type: V3_SWAP, parsedJson: { pool_id: "0xv3pool" } }, 0)).toEqual(["SUI_USDC"]);
  });
});

describe("Watcher.dispatch", () => {
  test("onEvent fires for EVERY event even when route() debounces the pair trigger", () => {
    const seen: string[] = [];
    const triggered: string[] = [];
    const w = new Watcher(
      {} as any, // client unused by dispatch
      router(),
      ROUTES,
      {
        onEvent: (ev) => seen.push(ev.type),
        onTrigger: (pairKey) => triggered.push(pairKey),
      },
    );
    const ev = { type: DB_FILL, parsedJson: { pool_id: "0xpool1" } };
    w.dispatch([ev, ev, ev]); // same tick -> 2nd/3rd debounced
    expect(seen).toEqual([DB_FILL, DB_FILL, DB_FILL]);
    expect(triggered).toEqual(["SUI_USDC"]);
  });

  test("an onEvent throw does not break triggering", () => {
    const triggered: string[] = [];
    const w = new Watcher(
      {} as any,
      router(),
      ROUTES,
      {
        onEvent: () => { throw new Error("boom"); },
        onTrigger: (pairKey) => triggered.push(pairKey),
      },
    );
    w.dispatch([{ type: DB_FILL, parsedJson: { pool_id: "0xpool1" } }]);
    expect(triggered).toEqual(["SUI_USDC"]);
  });
});
