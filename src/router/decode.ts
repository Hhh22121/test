/**
 * decode.ts — pure decoders for on-chain pool/tick JSON (sui_getObject showContent).
 *
 * Field paths verified against live mainnet objects (2026-06-12):
 *   - Cetus Pool<A,B>:   current_sqrt_price, current_tick_index.fields.bits (i32),
 *                        tick_manager.fields.tick_spacing, fee_rate (/1e6), is_pause,
 *                        tick parent = tick_manager.fields.ticks.fields.id.id
 *   - Cetus tick:        dyn field key u64 score = tick + 443636, value Node<Tick>;
 *                        .fields.value.fields.{index.fields.bits, liquidity_net.fields.bits}
 *   - FlowX v2 pair:     dynamic Field<String, PairMetadata<X,Y>> —
 *                        .fields.value.fields.{reserve_x.fields.balance, reserve_y.fields.balance, fee_rate}
 *   - FlowX v3 Pool<X,Y>: sqrt_price, tick_index.fields.bits (i32), tick_spacing,
 *                        swap_fee_rate (/1e6), locked, ticks parent = ticks.fields.id.id
 *   - FlowX v3 tick:     dyn field key i32::I32 {bits} (the index — TickInfo has none),
 *                        value TickInfo.fields.liquidity_net.fields.bits (i128)
 *
 * Decode defensively: JSON numbers may arrive as strings (BigInt(x) / Number(x)).
 * This module is intentionally pure: zero imports, no side effects.
 */

// ---------------------------------------------------------------------------
// Two's-complement decoders
// ---------------------------------------------------------------------------

export function decodeI32(bits: number | string): number {
  const n = Number(bits);
  if (!Number.isFinite(n)) {
    throw new Error(`decodeI32: malformed input — expected a u32 integer, got ${JSON.stringify(bits)}`);
  }
  return n >= 2 ** 31 ? n - 2 ** 32 : n;
}

export function decodeI128(bits: bigint | string): bigint {
  const b = BigInt(bits);
  return b >= 2n ** 127n ? b - 2n ** 128n : b;
}

// ---------------------------------------------------------------------------
// Cetus
// ---------------------------------------------------------------------------

export interface DecodedClmmPool {
  sqrtPriceX64: bigint;
  liquidity: bigint;
  tickCurrent: number;
  tickSpacing: number;
  feeRate: bigint; // over 1_000_000
  tickParentId: string;
}

export interface DecodedTick {
  index: number;
  liquidityNet: bigint;
}

/** Decode a Cetus Pool<A,B> object's `content`. */
export function decodeCetusPool(content: any): DecodedClmmPool & { paused: boolean } {
  const f = content.fields;
  const tm = f.tick_manager.fields;
  return {
    sqrtPriceX64: BigInt(f.current_sqrt_price),
    liquidity: BigInt(f.liquidity),
    tickCurrent: decodeI32(f.current_tick_index.fields.bits),
    tickSpacing: Number(tm.tick_spacing),
    feeRate: BigInt(f.fee_rate),
    paused: Boolean(f.is_pause),
    tickParentId: tm.ticks.fields.id.id,
  };
}

/**
 * Decode a Cetus tick from its dynamic-field VALUE (skip_list::Node<tick::Tick>).
 * The tick index is embedded in the Tick itself (also derivable from the u64
 * df key: score - 443636 — both verified to agree on live data).
 */
export function decodeCetusTick(dfValue: any): DecodedTick {
  const tick = dfValue.fields.value.fields;
  return {
    index: decodeI32(tick.index.fields.bits),
    liquidityNet: decodeI128(tick.liquidity_net.fields.bits),
  };
}

// ---------------------------------------------------------------------------
// FlowX v2
// ---------------------------------------------------------------------------

export interface DecodedAmmPair {
  reserveX: bigint;
  reserveY: bigint;
  feeRate: bigint; // BPS over 10_000
}

/**
 * Decode a FlowX v2 pair. The pair object is a dynamic Field<String,
 * PairMetadata<X,Y>> — accepts either the Field wrapper content or the
 * unwrapped PairMetadata.
 */
export function decodeFlowxV2Pair(content: any): DecodedAmmPair {
  let f = content.fields;
  if (f.value?.fields?.reserve_x !== undefined) f = f.value.fields; // Field wrapper
  return {
    reserveX: BigInt(f.reserve_x.fields.balance),
    reserveY: BigInt(f.reserve_y.fields.balance),
    feeRate: BigInt(f.fee_rate),
  };
}

// ---------------------------------------------------------------------------
// FlowX v3
// ---------------------------------------------------------------------------

/** Decode a FlowX v3 Pool<X,Y> object's `content`. */
export function decodeFlowxV3Pool(content: any): DecodedClmmPool & { locked: boolean } {
  const f = content.fields;
  return {
    sqrtPriceX64: BigInt(f.sqrt_price),
    liquidity: BigInt(f.liquidity),
    tickCurrent: decodeI32(f.tick_index.fields?.bits ?? f.tick_index.bits),
    tickSpacing: Number(f.tick_spacing),
    feeRate: BigInt(f.swap_fee_rate),
    locked: Boolean(f.locked),
    tickParentId: f.ticks.fields.id.id,
  };
}

/**
 * Decode a FlowX v3 tick. The index lives in the dynamic-field NAME
 * (i32::I32 {bits}); TickInfo (the value) carries only liquidity data.
 * Accepts both name shapes: {fields:{bits}} (getObject) and {value:{bits}}
 * (getDynamicFields listing).
 */
export function decodeFlowxV3Tick(dfName: any, dfValue: any): DecodedTick {
  const bits = dfName.fields?.bits ?? dfName.value?.bits ?? dfName.bits;
  const v = dfValue.fields ?? dfValue;
  return {
    index: decodeI32(bits),
    liquidityNet: decodeI128(v.liquidity_net.fields.bits),
  };
}

// ---------------------------------------------------------------------------
// Type-param extraction (for live A/B order verification)
// ---------------------------------------------------------------------------

function splitTopLevel(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of s) {
    if (ch === "<") depth++;
    else if (ch === ">") depth--;
    if (ch === "," && depth === 0) {
      out.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/**
 * Extract the coin type params from a pool object type string.
 * `Pool<A, B>` → [A, B]; dynamic-field wrappers like
 * `Field<String, PairMetadata<X, Y>>` recurse into the generic param.
 */
export function coinTypesFromPoolType(type: string): string[] {
  const lt = type.indexOf("<");
  if (lt < 0) return [];
  const inner = type.slice(lt + 1, type.lastIndexOf(">"));
  const params = splitTopLevel(inner);
  const generic = params.filter((p) => p.includes("<"));
  if (generic.length > 0) return coinTypesFromPoolType(generic[generic.length - 1]!);
  return params;
}

/** Normalize a coin type for comparison: lowercase, strip leading zeros in the address. */
export function normalizeCoinType(type: string): string {
  const parts = type.toLowerCase().split("::");
  if (parts.length < 3) return type.toLowerCase();
  let addr = parts[0]!.replace(/^0x/, "").replace(/^0+/, "");
  if (addr === "") addr = "0";
  return [`0x${addr}`, ...parts.slice(1)].join("::");
}
