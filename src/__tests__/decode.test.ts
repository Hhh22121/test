import { describe, expect, test } from "bun:test";
import {
  decodeI32,
  decodeI128,
  decodeCetusPool,
  decodeCetusTick,
  decodeFlowxV2Pair,
  decodeFlowxV3Pool,
  decodeFlowxV3Tick,
  coinTypesFromPoolType,
} from "../router/decode.ts";

// ---------------------------------------------------------------------------
// Fixtures: trimmed from REAL mainnet sui_getObject(showContent) responses,
// captured 2026-06-12. Irrelevant fields (rewarders, observations, fee growth)
// removed; load-bearing fields verbatim.
// ---------------------------------------------------------------------------

// Cetus Pool<USDC, SUI> 0xb8d7...0105 (note: bits arrives as a NUMBER here)
const CETUS_POOL_CONTENT = {
  dataType: "moveObject",
  type: "0x1eabed72c53feb3805120a081dc15963c204dc8d091542592abaf7a35689b2fb::pool::Pool<0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC, 0x2::sui::SUI>",
  fields: {
    current_sqrt_price: "670574432529371635091",
    current_tick_index: {
      type: "0x714a63a0dba6da4f017b42d5d0fb78867f18bcde904868e51d951a5a6f5b7f57::i32::I32",
      fields: { bits: 71868 },
    },
    fee_rate: "2500",
    is_pause: false,
    liquidity: "10058668697695624",
    tick_manager: {
      type: "0x1eabed72c53feb3805120a081dc15963c204dc8d091542592abaf7a35689b2fb::tick::TickManager",
      fields: {
        tick_spacing: 60,
        ticks: {
          type: "0xbe21a06129308e0495431d12286127897aff07a8ade3970495a4404d97f9eaaa::skip_list::SkipList<...>",
          fields: {
            id: { id: "0xfdc565e10a59ac7beae3d5c6f22fbdbea89bfcaf91c5b254cbd3d1f72bb10b14" },
            size: "584",
          },
        },
      },
    },
    tick_spacing: 60,
  },
};

// Cetus tick dyn-field VALUE: skip_list::Node<tick::Tick>, df key u64 "504896"
// (= tick 61260 + 443636). liquidity_net is a NEGATIVE i128 in two's complement.
const CETUS_TICK_NODE = {
  type: "0xbe21a06129308e0495431d12286127897aff07a8ade3970495a4404d97f9eaaa::skip_list::Node<0x1eabed72c53feb3805120a081dc15963c204dc8d091542592abaf7a35689b2fb::tick::Tick>",
  fields: {
    score: "504896",
    value: {
      type: "0x1eabed72c53feb3805120a081dc15963c204dc8d091542592abaf7a35689b2fb::tick::Tick",
      fields: {
        index: {
          type: "0x714a63a0dba6da4f017b42d5d0fb78867f18bcde904868e51d951a5a6f5b7f57::i32::I32",
          fields: { bits: 61260 },
        },
        liquidity_gross: "117810278010",
        liquidity_net: {
          type: "0x714a63a0dba6da4f017b42d5d0fb78867f18bcde904868e51d951a5a6f5b7f57::i128::I128",
          fields: { bits: "340282366920938463463374607383169091284" },
        },
        sqrt_price: "394545607572634223345",
      },
    },
  },
};

// FlowX v2 pair 0x8eba...413c — it is a dynamic Field<String, PairMetadata<SUI, USDC>>
const FLOWX_V2_PAIR_CONTENT = {
  dataType: "moveObject",
  type: "0x2::dynamic_field::Field<0x1::string::String, 0xba153169476e8c3114962261d1edc70de5ad9781b83cc617ecc8c1923191cae0::pair::PairMetadata<0x2::sui::SUI, 0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC>>",
  fields: {
    id: { id: "0x8eba28d4fef9750f52baaaed896d096b0765973ca6c8f193870236b5451a413c" },
    name: "LP-0000000000000000000000000000000000000000000000000000000000000002::sui::SUI-dba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC",
    value: {
      type: "0xba153169476e8c3114962261d1edc70de5ad9781b83cc617ecc8c1923191cae0::pair::PairMetadata<0x2::sui::SUI, 0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC>",
      fields: {
        fee_rate: "30",
        reserve_x: {
          type: "0x2::coin::Coin<0x2::sui::SUI>",
          fields: { balance: "16017161158561" },
        },
        reserve_y: {
          type: "0x2::coin::Coin<0xdba...::usdc::USDC>",
          fields: { balance: "12133430716" },
        },
      },
    },
  },
};

// FlowX v3 Pool<SUI, USDC> 0x3252...4a90 — tick_index.fields.bits is a NUMBER
// in two's complement (negative tick).
const FLOWX_V3_POOL_CONTENT = {
  dataType: "moveObject",
  type: "0x25929e7f29e0a30eb4e692952ba1b5b65a3a4d65ab5f2a32e1ba3edcb587f26d::pool::Pool<0x2::sui::SUI, 0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC>",
  fields: {
    liquidity: "2793419991915",
    locked: false,
    sqrt_price: "507727474285640696",
    swap_fee_rate: "3000",
    tick_index: {
      type: "0x25929e7f29e0a30eb4e692952ba1b5b65a3a4d65ab5f2a32e1ba3edcb587f26d::i32::I32",
      fields: { bits: 4294895438 },
    },
    tick_spacing: 60,
    ticks: {
      type: "0x2::table::Table<...i32::I32, ...tick::TickInfo>",
      fields: {
        id: { id: "0x79327cb85a89aab545ff507fab821183e67ce286b55b6acd2ff393499c6a01e4" },
        size: "208",
      },
    },
  },
};

// FlowX v3 tick dyn field: name is i32::I32 struct, value is tick::TickInfo
// (TickInfo carries NO index — it lives in the name).
const FLOWX_V3_TICK_NAME = {
  type: "0x25929e7f29e0a30eb4e692952ba1b5b65a3a4d65ab5f2a32e1ba3edcb587f26d::i32::I32",
  fields: { bits: 4294894696 },
};
const FLOWX_V3_TICK_VALUE = {
  type: "0x25929e7f29e0a30eb4e692952ba1b5b65a3a4d65ab5f2a32e1ba3edcb587f26d::tick::TickInfo",
  fields: {
    liquidity_gross: "283837178292",
    liquidity_net: {
      type: "0x25929e7f29e0a30eb4e692952ba1b5b65a3a4d65ab5f2a32e1ba3edcb587f26d::i128::I128",
      fields: { bits: "283837178292" },
    },
  },
};

// ---------------------------------------------------------------------------
// decodeI32 / decodeI128
// ---------------------------------------------------------------------------

describe("decodeI32", () => {
  test("positive stays positive", () => {
    expect(decodeI32(71868)).toBe(71868);
    expect(decodeI32(0)).toBe(0);
  });

  test("two's complement negatives", () => {
    expect(decodeI32(4294895438)).toBe(-71858);
    expect(decodeI32(4294967285)).toBe(-11);
    expect(decodeI32(2 ** 32 - 1)).toBe(-1);
  });

  test("boundary: 2^31-1 positive, 2^31 negative", () => {
    expect(decodeI32(2 ** 31 - 1)).toBe(2 ** 31 - 1);
    expect(decodeI32(2 ** 31)).toBe(-(2 ** 31));
  });

  test("tolerates string input", () => {
    expect(decodeI32("4294895438" as any)).toBe(-71858);
    expect(decodeI32("71868" as any)).toBe(71868);
  });

  test("throws a descriptive error on malformed (non-finite) input", () => {
    expect(() => decodeI32(NaN as any)).toThrow(/malformed input/);
    expect(() => decodeI32("abc" as any)).toThrow(/malformed input/);
    expect(() => decodeI32(undefined as any)).toThrow(/malformed input/);
  });
});

describe("decodeI128", () => {
  test("positive stays positive", () => {
    expect(decodeI128(283837178292n)).toBe(283837178292n);
    expect(decodeI128(0n)).toBe(0n);
  });

  test("two's complement negative (live cetus liquidity_net)", () => {
    expect(decodeI128(340282366920938463463374607383169091284n)).toBe(-48599120172n);
  });

  test("boundary: 2^127-1 positive, 2^127 negative", () => {
    expect(decodeI128(2n ** 127n - 1n)).toBe(2n ** 127n - 1n);
    expect(decodeI128(2n ** 127n)).toBe(-(2n ** 127n));
  });

  test("tolerates string input", () => {
    expect(decodeI128("340282366920938463463374607383169091284" as any)).toBe(-48599120172n);
  });
});

// ---------------------------------------------------------------------------
// Pool / tick decoders
// ---------------------------------------------------------------------------

describe("decodeCetusPool", () => {
  test("decodes live fixture", () => {
    const p = decodeCetusPool(CETUS_POOL_CONTENT);
    expect(p.sqrtPriceX64).toBe(670574432529371635091n);
    expect(p.liquidity).toBe(10058668697695624n);
    expect(p.tickCurrent).toBe(71868);
    expect(p.tickSpacing).toBe(60);
    expect(p.feeRate).toBe(2500n);
    expect(p.paused).toBe(false);
    expect(p.tickParentId).toBe(
      "0xfdc565e10a59ac7beae3d5c6f22fbdbea89bfcaf91c5b254cbd3d1f72bb10b14",
    );
  });

  test("tolerates stringified numbers (bits / tick_spacing as strings)", () => {
    const mutated = structuredClone(CETUS_POOL_CONTENT) as any;
    mutated.fields.current_tick_index.fields.bits = "71868";
    mutated.fields.tick_manager.fields.tick_spacing = "60";
    const p = decodeCetusPool(mutated);
    expect(p.tickCurrent).toBe(71868);
    expect(p.tickSpacing).toBe(60);
  });

  test("decodes negative tick (two's complement bits)", () => {
    const mutated = structuredClone(CETUS_POOL_CONTENT) as any;
    mutated.fields.current_tick_index.fields.bits = 4294895438;
    expect(decodeCetusPool(mutated).tickCurrent).toBe(-71858);
  });
});

describe("decodeCetusTick", () => {
  test("decodes live Node<Tick> fixture (negative liquidity_net)", () => {
    const t = decodeCetusTick(CETUS_TICK_NODE);
    expect(t.index).toBe(61260);
    expect(t.liquidityNet).toBe(-48599120172n);
  });
});

describe("decodeFlowxV2Pair", () => {
  test("decodes live Field<String, PairMetadata> fixture", () => {
    const p = decodeFlowxV2Pair(FLOWX_V2_PAIR_CONTENT);
    expect(p.reserveX).toBe(16017161158561n);
    expect(p.reserveY).toBe(12133430716n);
    expect(p.feeRate).toBe(30n);
  });

  test("also accepts unwrapped PairMetadata content", () => {
    const inner = (FLOWX_V2_PAIR_CONTENT as any).fields.value;
    const p = decodeFlowxV2Pair(inner);
    expect(p.reserveX).toBe(16017161158561n);
    expect(p.reserveY).toBe(12133430716n);
    expect(p.feeRate).toBe(30n);
  });
});

describe("decodeFlowxV3Pool", () => {
  test("decodes live fixture (negative current tick)", () => {
    const p = decodeFlowxV3Pool(FLOWX_V3_POOL_CONTENT);
    expect(p.sqrtPriceX64).toBe(507727474285640696n);
    expect(p.liquidity).toBe(2793419991915n);
    expect(p.tickCurrent).toBe(-71858);
    expect(p.tickSpacing).toBe(60);
    expect(p.feeRate).toBe(3000n);
    expect(p.locked).toBe(false);
    expect(p.tickParentId).toBe(
      "0x79327cb85a89aab545ff507fab821183e67ce286b55b6acd2ff393499c6a01e4",
    );
  });

  test("tolerates tick_index.bits without .fields nesting", () => {
    const mutated = structuredClone(FLOWX_V3_POOL_CONTENT) as any;
    mutated.fields.tick_index = { bits: "4294895438" };
    expect(decodeFlowxV3Pool(mutated).tickCurrent).toBe(-71858);
  });
});

describe("decodeFlowxV3Tick", () => {
  test("decodes live fixture (index from df name, net from value)", () => {
    const t = decodeFlowxV3Tick(FLOWX_V3_TICK_NAME, FLOWX_V3_TICK_VALUE);
    expect(t.index).toBe(-72600);
    expect(t.liquidityNet).toBe(283837178292n);
  });

  test("accepts getDynamicFields listing name shape ({type, value:{bits}})", () => {
    const listingName = {
      type: "0x2592...::i32::I32",
      value: { bits: 4294894696 },
    };
    const t = decodeFlowxV3Tick(listingName, FLOWX_V3_TICK_VALUE);
    expect(t.index).toBe(-72600);
  });
});

// ---------------------------------------------------------------------------
// coinTypesFromPoolType
// ---------------------------------------------------------------------------

describe("coinTypesFromPoolType", () => {
  test("extracts A/B from Cetus Pool type", () => {
    expect(coinTypesFromPoolType(CETUS_POOL_CONTENT.type)).toEqual([
      "0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC",
      "0x2::sui::SUI",
    ]);
  });

  test("extracts X/Y from FlowX v2 Field<String, PairMetadata<X, Y>>", () => {
    expect(coinTypesFromPoolType(FLOWX_V2_PAIR_CONTENT.type)).toEqual([
      "0x2::sui::SUI",
      "0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC",
    ]);
  });

  test("extracts X/Y from FlowX v3 Pool type", () => {
    expect(coinTypesFromPoolType(FLOWX_V3_POOL_CONTENT.type)).toEqual([
      "0x2::sui::SUI",
      "0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC",
    ]);
  });
});
