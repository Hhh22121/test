# Local Router Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the 7K MetaAg HTTP aggregator with a self-built local router: quote from in-RAM pool state (Cetus CLMM + FlowX v2 AMM + FlowX v3 CLMM, ≤3 hops), self-built swap legs — 0 aggregator HTTP calls.

**Architecture:** `LocalRouter` is a drop-in for the current `Aggregator` surface (`quoteBest`/`buildLeg`). A `PoolStateStore` keeps ~12 curated pools fresh (poll ~10s + swap-event updates). Quoting walks precomputed ≤3-hop paths over pure bigint math (x·y=k for AMM, Uniswap-v3-style tick walk for CLMM). Execution chains per-DEX direct move calls. devInspect is the accuracy ground truth (>0.1% divergence = bug).

**Tech Stack:** Bun + TS, @mysten/sui 2.17 (already installed). REMOVES: @7kprotocol/sdk-ts, @flowx-finance/sdk, @cetusprotocol/aggregator-sdk, @bluefin-exchange/bluefin7k-aggregator-sdk.

**Spec:** `docs/superpowers/specs/2026-06-12-local-router-design.md`

---

## Verified on-chain reference (researched 2026-06-12 from live mainnet + SDK tarballs — do NOT re-research)

### Shared ids

```
CETUS_CLMM_PKG  (types/events) : 0x1eabed72c53feb3805120a081dc15963c204dc8d091542592abaf7a35689b2fb
CETUS_INTEGRATE (call target)  : 0xb2db7142fa83210a7d78d9c12ac49c043b3cbbd482224fea6e3da00aa5a5ae2d
CETUS_GLOBAL_CONFIG            : 0xdaa46292632c3c4d8f31f23ea0f9b36a28ff3677e9684980e4438403a67a3d8f
FLOWX_V2_PKG (target + events) : 0xba153169476e8c3114962261d1edc70de5ad9781b83cc617ecc8c1923191cae0
FLOWX_V2_CONTAINER             : 0xb65dcbf63fd3ad5d0ebfbf334780dc9f785eff38a4459e37ab08fa79576ee511
FLOWX_V2_PAIRS_BAG             : 0xd15e209f5a250d6055c264975fee57ec09bf9d6acdda3b5f866f76023d1563e6
FLOWX_V3_PKG_CALL              : 0xde2c47eb0da8c74e4d0f6a220c41619681221b9c2590518095f0f0c2d3f3c772
FLOWX_V3_PKG_TYPES             : 0x25929e7f29e0a30eb4e692952ba1b5b65a3a4d65ab5f2a32e1ba3edcb587f26d
FLOWX_V3_POOL_REGISTRY         : 0x27565d24a4cd51127ac90e4074a841bbe356cca7bf5759ddc14a975be1632abc
FLOWX_V3_VERSIONED             : 0x67624a1533b5aff5d0dfcf5e598684350efd38134d2d245f475524c03a64e656
CLOCK                          : 0x6
MIN_SQRT_PRICE = 4295048016n ; MAX_SQRT_PRICE = 79226673515401279992447579055n
CETUS_TICK_BOUND = 443636 (skip-list key score = tick + bound)
```

### State layouts (field paths in `sui_getObject` showContent)

**Cetus pool** (`Pool<A,B>` — A/B from type params): `current_sqrt_price` u128 Q64.64; `liquidity` u128; `current_tick_index.fields.bits` u32 (two's-complement i32: `bits >= 2**31 ? bits - 2**32 : bits`); `tick_manager.fields.tick_spacing`; `fee_rate` u64 / 1_000_000; `is_pause` bool; tick skip-list parent id = `tick_manager.fields.ticks.fields.id.id`.
**Cetus tick** (dyn field key u64 score = tick+443636, value `Node<Tick>`): `.value.fields.value.fields`: `index.fields.bits` (i32 as above), `sqrt_price` u128, `liquidity_net.fields.bits` u128 two's-complement **i128** (`bits >= 2**127 ? bits - 2**128 : bits`).
**FlowX v2 pair** (dyn field on PAIRS_BAG, key `0x1::string::String` = `"LP-<typeX no 0x>-<typeY no 0x>"`, X<Y sorted): `reserve_x.fields.balance`, `reserve_y.fields.balance`, `fee_rate` (BPS/10000, observed 30). SUI/USDC pair object: `0x8eba28d4fef9750f52baaaed896d096b0765973ca6c8f193870236b5451a413c`.
**FlowX v3 pool** (dyn field on POOL_REGISTRY, key type `<V3_TYPES>::pool_manager::PoolDfKey {coin_type_x, coin_type_y, fee_rate}`; or direct object id): `sqrt_price` u128 **Q64.64 (same as Cetus — verified: 0.7564 USDC/SUI)**; `tick_index.bits` i32-as-u32; `tick_spacing`; `swap_fee_rate` /1_000_000; `liquidity`; `locked` bool; ticks Table parent = `ticks.fields.id.id`(check exact path), tick dyn-field key type `<V3_TYPES>::i32::I32 {bits}`; TickInfo has `liquidity_net.fields.bits` i128-as-u128.

### Composable swap move calls (verified from SDK source)

**Cetus** (returns BOTH coins — consume both):
```
target: ${CETUS_INTEGRATE}::router::swap
typeArgs: [coinTypeA, coinTypeB]
args: [GLOBAL_CONFIG, poolId, Coin<A>, Coin<B>, a2b: bool, by_amount_in: bool(true),
       amount: u64, sqrt_price_limit: u128 (a2b→MIN+1, b2a→MAX-1), is_middle_step: bool(false), CLOCK]
returns: (Coin<A>, Coin<B>)  // a2b: [0]=A remainder, [1]=B out; b2a: [0]=A out, [1]=B remainder
// the side NOT being swapped in must be passed as a zero coin: tx.moveCall 0x2::coin::zero<T>()
```
**FlowX v2** (returns the out coin):
```
target: ${FLOWX_V2_PKG}::router::swap_exact_input_direct
typeArgs: [coinTypeX, coinTypeY]   // direction = X in, Y out; for reverse, flip typeArgs
args: [CONTAINER, Coin<X>]
returns: Coin<Y>      // NOTE: no min-out — last-hop min-out enforced by caller check (see Task 8)
```
**FlowX v3** (returns Balance — wrap):
```
target: ${FLOWX_V3_PKG_CALL}::swap_router::swap_exact_x_to_y   (or swap_exact_y_to_x)
typeArgs: [coinTypeX, coinTypeY]
args: [poolObjectId (mut), Coin<X>, sqrt_price_limit: u128, VERSIONED, CLOCK]
returns: Balance<Y>   → wrap: tx.moveCall { target: "0x2::coin::from_balance", typeArgs:[Y], args:[bal] }
```

### Swap event types (live-verified)

```
Cetus   : ${CETUS_CLMM_PKG}::pool::SwapEvent      poolId field: "pool"; has after_sqrt_price, vault_a_amount/vault_b_amount, steps
FlowX v2: ${FLOWX_V2_PKG}::pair::Swapped          NO pool id — identify by coin_x/coin_y type strings (no 0x prefix); has amount_x_in/out, amount_y_in/out (deltas → update reserves incrementally)
FlowX v3: ${FLOWX_V3_PKG_TYPES}::pool::Swap       poolId field: "pool_id"; has sqrt_price_after, liquidity, tick_index.bits
```

### Pool universe (12 pools; liquidity verified via GeckoTerminal+DexScreener 2026-06-12)

| poolId | dex | A/X | B/Y | fee |
|---|---|---|---|---|
| 0xb8d7d9e66a60c239e7a60110efcf8de6c705580ed924d0dde141f4a0e2c90105 | cetus | USDC | SUI | 2500/1e6 |
| 0x51e883ba7c0b566a26cbc8a94cd33eb0abd418a77cc1e60ad22fd9b1f29cd2ab | cetus | USDC | SUI | 500/1e6 |
| 0xe01243f37f712ef87e556afb9b1d03d0fae13f96d324ec912daffc339dfdcbd2 | cetus | DEEP | SUI | 2500/1e6 |
| 0xd978d331772a5b90d5a4781e1232d18afd12019d0c35db79e3674beeda8f9126 | cetus | DEEP | SUI | 500/1e6 |
| 0xa2f4e24dc234cf024bae1bd5b1275ab5bdc7c28dd1ec84dd98c2d012bbd315f0 | cetus | DEEP | USDC | 500/1e6 |
| 0x72f5c6eef73d77de271886219a2543e7c29a33de19a6c69c5cf1899f729c3f17 | cetus | WAL | SUI | 2500/1e6 |
| 0xf4238fa592c9ed7f148fd091cb2c4147cb15ad81b797115ce42971923ebf6e4c | cetus | WAL | SUI | 500/1e6 |
| 0xc23e7e8a74f0b18af4dfb7c3280e2a56916ec4d41e14416f85184a8aab6b7789 | cetus | IKA | SUI | 2000/1e6 |
| 0x763f63cbada3a932c46972c6c6dcf1abd8a9a73331908a1d7ef24c2232d85520 | cetus | NS | SUI | 2500/1e6 |
| 0x8eba28d4fef9750f52baaaed896d096b0765973ca6c8f193870236b5451a413c | flowx_v2 | SUI | USDC | 30/1e4 |
| 0x325239132e2b619147c00052986461cea02815172ea9d000c58e68484f514a90 | flowx_v3 | SUI | USDC | 3000/1e6 |
| 0x6cb109e1cc06eaa305f8fc4a6af2239d9f271e8031df0bd7da5587a8d186ea9b | flowx_v3 | USDT | USDC | (read on-chain) |

IMPORTANT verify at impl: pool token ORDER (A/B, X/Y) above is best-effort — Task 6's smoke must read each pool object and assert/correct the configured order from the type params. **Cetus A/B order matters for a2b; FlowX X/Y order matters for typeArgs.**
**SEND: no viable Cetus/FlowX pool ($1.6k best). SEND_USDC simply won't route — detector finds nothing for it. Log once at startup. Keep the pair configured (DeepBook side still watched).**
USDT coin type (for the stable pool): read from the pool object type params at impl time.

### Single-range math validation fixtures (from live events — use in unit tests)

Cetus SwapEvent (fee_rate 100, atob=false, steps=1): before_sqrt 2402015140569570840, after_sqrt 2402276574896558048, amount_in 2756684922, amount_out 162549035589, fee 275669. Derive L = Δy_net·2^64/ΔsqrtP and assert the tick-walk reproduces amount_out exactly.
FlowX v3 Swap (x_for_y=true): sqrt_before 18446675266087794966, sqrt_after 18446664541247523167, amount_x 6088237, amount_y 6088127, fee 61, liquidity 10471589187605.

---

## File map

```
src/types.ts              # + RouterLike interface; Aggregator type import swap
src/router/pools.ts       # universe config (table above) + shared ids
src/router/graph.ts       # path enumeration ≤3 hops (pure)
src/router/math/amm.ts    # x*y=k (pure bigint)
src/router/math/clmm.ts   # tick-walk (pure bigint)
src/router/decode.ts      # decode pool/tick JSON → typed state (pure, fixture-tested)
src/router/state.ts       # PoolStateStore: RPC fetch, staleness, event updates
src/router/quote.ts       # run paths over state → best route (pure given state)
src/router/legs.ts        # per-DEX buildSwapLeg move calls
src/router/localRouter.ts # RouterLike impl: quoteBest / buildLeg / ensureFresh
DELETE src/aggregator.ts, scripts/smoke-quote.ts
scripts/smoke-pools.ts    # fetch+decode all pools
scripts/smoke-accuracy.ts # local quote vs devInspect table (0.1% gate)
scripts/smoke-legs.ts     # per-DEX leg devInspect
src/index.ts, src/watcher.ts, src/config.ts, src/executor.ts  # integration edits
```

Settings additions (Task 2): `stateFireMs: 10_000, stateDetectMs: 30_000, statePollMs: 10_000, tickWindow: 30` (ticks each side to cache), retune `quoteTtlFireMs: 10_000, quoteTtlDetectMs: 30_000`.

---

### Task 1: RouterLike interface extraction (no behavior change)

**Files:** Modify `src/types.ts`, `src/executor.ts`

- [ ] Add to types.ts:
```typescript
import type { Transaction, TransactionObjectArgument } from "@mysten/sui/transactions";

/** Quoting+leg-building surface the executor depends on (implemented by LocalRouter). */
export interface RouterLike {
  quoteBest(coinTypeIn: string, coinTypeOut: string, amountIn: bigint): Promise<CachedQuote | null>;
  buildLeg(tx: Transaction, signer: string, cached: CachedQuote, coinIn: TransactionObjectArgument): Promise<TransactionObjectArgument>;
  /** Force-refresh the pool states backing a previously returned quote's route. */
  ensureFresh?(meta: unknown): Promise<void>;
}
```
- [ ] executor.ts: replace `import type { Aggregator } from "./aggregator.ts"` with `import type { RouterLike } from "./types.ts"`; constructor param type `agg: RouterLike`. smoke-arb.ts unchanged for now (Aggregator structurally satisfies RouterLike).
- [ ] `bun test` green (32). Commit `refactor: extract RouterLike interface from Aggregator`.

### Task 2: pools.ts + settings

**Files:** Create `src/router/pools.ts`; Modify `src/config.ts`; Test `src/__tests__/pools.test.ts`

- [ ] pools.ts: export `IDS` (all shared ids verbatim from reference), `DexType = "cetus" | "flowx_v2" | "flowx_v3"`, `RouterPool { poolId, dex, coinA, coinB, feeRate, feeDenom, tickSpacing? }`, `ROUTER_POOLS: RouterPool[]` (the 12-pool table; coin types from TOKENS + USDT placeholder resolved in Task 6). NOTE: the USDT/USDC pool can never sit on a bot-token path (USDT touches exactly one pool, paths can't repeat pools) — it stays in the universe as a decode/fixture target only; the Task 9 routability log mentioning it as unused is EXPECTED, not a bug.
- [ ] config.ts SETTINGS: add `statePollMs: 10_000, stateFireMs: 10_000, stateDetectMs: 30_000, tickWindow: 30`; change `quoteTtlFireMs` 3_000→10_000, `quoteTtlDetectMs` 5_000→30_000 (update the existing comment).
- [ ] Test: 12 pools, no duplicate poolId, every non-SEND bot token reachable (appears as coinA/B in ≥1 pool). Commit.

### Task 3: graph.ts — path enumeration (pure, TDD)

**Files:** Create `src/router/graph.ts`; Test `src/__tests__/graph.test.ts`

- [ ] API: `enumeratePaths(pools: RouterPool[], tokenIn: string, tokenOut: string, maxHops = 3): Hop[][]` where `Hop { pool: RouterPool; aToB: boolean }` (aToB = swapping coinA→coinB of that pool). Simple DFS, no repeated token in a path, no repeated pool.
- [ ] Tests (build a tiny synthetic universe): direct path found; 2-hop via intermediate; 3-hop; no path → []; doesn't revisit tokens; both directions of same pool usable in different paths. Then a test on the REAL `ROUTER_POOLS`: `enumeratePaths(WAL→USDC)` includes WAL→SUI→USDC (2 hops, via cetus pools) and has no path through SEND.
- [ ] Commit `feat: path enumeration over pool graph`.

### Task 4: math/amm.ts (pure, TDD)

**Files:** Create `src/router/math/amm.ts`; Test `src/__tests__/amm.test.ts`

- [ ] `ammQuoteOut(amountIn: bigint, reserveIn: bigint, reserveOut: bigint, feeRate: bigint, feeDenom: bigint): bigint` = `(reserveOut * inAfterFee) / (reserveIn + inAfterFee)` with `inAfterFee = amountIn * (feeDenom - feeRate) / feeDenom` (integer floor at each step — match on-chain order: verify in Task 7 accuracy smoke; if off, mirror FlowX's exact integer order from their Move source notes).
- [ ] Tests: known small numbers (e.g. in 1000, reserves 10^6/10^6, fee 30/10^4 → assert exact bigint), zero-amount → 0, fee 0 sanity, real fixture: reserves 16030333263099 / 12123430716 (SUI→USDC), amountIn 1_000_000_000n (1 SUI) → out ≈ 754k–757k raw USDC (assert range, exact value pinned after first run).
- [ ] Commit.

### Task 5: math/clmm.ts — tick-walk (pure, TDD; THE core)

**Files:** Create `src/router/math/clmm.ts`; Test `src/__tests__/clmm.test.ts`

State/inputs:
```typescript
export interface ClmmState {
  sqrtPriceX64: bigint;       // Q64.64
  liquidity: bigint;
  tickCurrent: number;
  tickSpacing: number;
  feeRate: bigint;            // over 1_000_000
  // initialized ticks sorted ascending, covering a window around tickCurrent
  ticks: { index: number; liquidityNet: bigint }[];
  tickWindowLo: number;       // lowest tick index covered by `ticks` (inclusive)
  tickWindowHi: number;
}
export type ClmmResult = { amountOut: bigint; ok: true } | { ok: false; reason: "insufficientTickData" | "zeroLiquidity" };
export function clmmQuoteOut(state: ClmmState, amountIn: bigint, aToB: boolean): ClmmResult;
```

Implementation (Uniswap-v3 style, all bigint, Q64 = 2n**64n):
```typescript
const Q64 = 1n << 64n;
const FEE_DENOM = 1_000_000n;

// sqrt price <-> tick: only needed at tick boundaries; precompute per crossed tick:
// sqrtPriceAtTick(t) = BigInt(Math.floor(Math.sqrt(1.0001 ** t) * 2 ** 64)) is NOT precise enough.
// Use the standard integer bit-decomposition algorithm (Uniswap TickMath ported to Q64.64):
export function sqrtPriceAtTick(tick: number): bigint { /* port of getSqrtRatioAtTick, >>32 to Q64.64; see test vectors below */ }

// within-range deltas:
// ΔA (token A amount between sqrtP a<b, liquidity L) = L * (b - a) * Q64 / (b * a)   [aToB input side, ceil for in / floor for out]
// ΔB = L * (b - a) / Q64                                                              [floor for out / ceil for in]
```
Walk: while remaining>0: find next initialized tick in direction within window (else if window edge reached → `insufficientTickData`); target sqrtP = min/max(tickSqrtP, none) ; gross step input capacity = Δ needed to reach target + fee gross-up `ceilDiv(net * FEE_DENOM, FEE_DENOM - fee)`; if remaining ≥ gross capacity → consume, add amountOut for full segment, cross tick (`L += aToB ? -liqNet : +liqNet`; skip if L would go ≤0 → `zeroLiquidity` if no liquidity and ticks exhausted); else partial: net = remaining after fee, compute new sqrtP (aToB: `newSqrt = ceilDiv(L*sqrtP*Q64, L*Q64 + net*sqrtP)`; bToA: `newSqrt = sqrtP + net*Q64/L`), amountOut from delta formulas, done.

- [ ] Step 1 tests FIRST:
  - `sqrtPriceAtTick` vectors: tick 0 → Q64 (18446744073709551616n); tick 71820 → 668949347769486659409n ±(small rounding — assert within 1e-9 relative); negative tick symmetric: `sqrtPriceAtTick(-t) ≈ Q64*Q64/sqrtPriceAtTick(t)`.
  - Single-range exact reproduction from the Cetus event fixture: fee 100n, b→a (aToB=false), derive `L = (amount_in − fee) * Q64 / (after − before)`, build state {sqrtPrice: before, liquidity: L, ticks: [] with window covering move}, run `clmmQuoteOut(amount_in)` → assert amountOut within ±2 raw units of 162549035589n and resulting sqrtP ≈ after.
  - Same with the FlowX v3 fixture (liquidity given directly: 10471589187605n, x_for_y → aToB=true, fee 3000n... NOTE: fixture fee_amount 61 on amount_x 6088237 ⇒ fee_rate 10 (0.001%) — use feeRate 10n): assert amount_y ≈ 6088127n ±2.
  - Tick crossing: synthetic 2-segment state where input exceeds first segment capacity; assert L updates by liquidityNet sign per direction and output = sum of both segments.
  - Window exhaustion → `{ok:false, reason:"insufficientTickData"}`.
- [ ] Implement until green. The two event-fixture tests are the real acceptance — they encode on-chain rounding. If ±2 raw units fails persistently, investigate rounding direction (ceil/floor per side) — do NOT widen tolerance beyond ±4.
- [ ] Commit `feat: clmm tick-walk quote math`.

### Task 6: decode.ts + state.ts + smoke-pools

**Files:** Create `src/router/decode.ts`, `src/router/state.ts`, `scripts/smoke-pools.ts`; Test `src/__tests__/decode.test.ts`

- [ ] decode.ts (pure; fixture-tested with the JSON snippets in the reference + captured live):
```typescript
export function decodeI32(bits: number): number;            // bits >= 2**31 ? bits - 2**32 : bits
export function decodeI128(bits: bigint): bigint;           // bits >= 2n**127n ? bits - 2n**128n : bits
export function decodeCetusPool(content: any): { sqrtPriceX64, liquidity, tickCurrent, tickSpacing, feeRate, paused, tickParentId };
export function decodeCetusTick(dfValue: any): { index, liquidityNet };
export function decodeFlowxV2Pair(content: any): { reserveX, reserveY, feeRate };
export function decodeFlowxV3Pool(content: any): { sqrtPriceX64, liquidity, tickCurrent, tickSpacing, feeRate, locked, tickParentId };
export function decodeFlowxV3Tick(dfName: any, dfValue: any): { index, liquidityNet };
```
- [ ] state.ts `PoolStateStore`: holds per-pool `{ kind: "amm", reserves... } | { kind: "clmm", ClmmState }` + `fetchedAt`. Methods:
  - `refreshPool(pool)` — sui_getObject(showContent) + for CLMM: fetch initialized ticks in `[tickCurrent − tickWindow*spacing, +tickWindow*spacing]`. Cetus: page `getDynamicFields(tickParentId)` is the whole skip list (could be 500+ ticks) — instead use targeted `getDynamicFieldObject` per candidate score? Candidates = every spacing-aligned tick in window (61 lookups — too many). PREFERRED: one `getDynamicFields` pagination pass at startup to learn WHICH scores exist (cache the score set; size ~600 → 12 pages of 50, startup-only), then per-refresh fetch only existing scores within the window via `multiGetObjects` on their objectIds (also cached). Same approach for FlowX v3 Table. Event-driven invalidation refreshes the score set page(s) lazily when a quote returns insufficientTickData.
  - `applySwapEvent(parsedJson, dex)` — cetus: update sqrtPrice (after_sqrt_price), recompute tickCurrent from sqrtPrice (floor log — implement `tickAtSqrtPrice` in clmm.ts via binary search over sqrtPriceAtTick), **and apply `liquidityNet` of every cached tick crossed between old and new tickCurrent** (Cetus SwapEvent carries no liquidity-after field; reuse the same crossing sign logic as clmm.ts — without this, pool L is stale for up to 10s right after large swaps, exactly when the bot fires); if the new tick moved outside the cached window, mark ticksDirty and force refresh. flowx v3: update sqrtPrice/liquidity/tick directly from event fields (event HAS liquidity). flowx v2: apply amount_x_in/out deltas to reserves (incremental — every event matters, see Task 10 pre-debounce hook).
  - `getState(poolId)` → `{ state, fetchedAt }`; `oldestOnPath(poolIds)` → min fetchedAt.
- [ ] scripts/smoke-pools.ts: fetch+decode all 12 pools; print per pool: dex, decoded price (human, using token decimals — derive from type params), liquidity/reserves, tick count cached; ASSERT the configured coinA/coinB order matches the on-chain type params (print FIX lines if not) and print the USDT coin type from the stable pool. → Correct pools.ts from output, re-run until clean.
- [ ] Run `bun test` + smoke. Commit.

### Task 7: quote.ts + localRouter.quoteBest + ACCURACY GATE

**Files:** Create `src/router/quote.ts`, `src/router/localRouter.ts`, `scripts/smoke-accuracy.ts`; Test `src/__tests__/quote.test.ts`

- [ ] quote.ts (pure): `quotePath(hops, amountIn, store) → { amountOut, perHop[] } | null` (null if any hop state missing/stale>detect/insufficientTickData/zeroLiquidity); `bestRoute(paths, amountIn, store)` → max amountOut. Unit tests with stubbed store (synthetic AMM hops chained: 2-hop output = composition of two ammQuoteOut).
- [ ] localRouter.ts implements RouterLike. **LocalRouter OWNS the PoolStateStore** (constructs it, exposes it as `readonly store` for index.ts's poll loop and the watcher's event hook):
  - precompute paths for all (tokenIn, tokenOut) pairs the bot needs (base↔quote of each PAIR) at construction; expose `pairsUsingPool(poolId): string[]` (pairKeys whose paths traverse the pool — used by Task 10 fan-out).
  - `quoteBest`: run bestRoute; return `CachedQuote { provider: "local", amountIn, amountOut, meta: RouteMeta, quotedAt: store.oldestOnPath(route poolIds) }` — **quotedAt = OLDEST pool state timestamp, NOT Date.now()** (spec §1). `RouteMeta = { hops: { poolId: string; aToB: boolean; amountIn: bigint; amountOut: bigint }[] }` — this exact shape is what Task 8's `buildRouteLegs` consumes.
  - `ensureFresh(meta)`: `Promise.all(refreshPool for each pool on the route)`.
- [ ] scripts/smoke-accuracy.ts: in THIS task only a skeleton (refresh state → local quote → print). The devInspect comparison — THE 0.1% GATE — needs the swap legs and is completed in Task 8's "finish smoke-accuracy" step. Leave a `// TODO(Task 8): devInspect comparison` marker.
- [ ] `bun test` green. Commit.

### Task 8: legs.ts — per-DEX swap legs + accuracy gate completion

**Files:** Create `src/router/legs.ts`, `scripts/smoke-legs.ts`; finish `scripts/smoke-accuracy.ts`

- [ ] legs.ts: `buildHopLeg(tx, hop: {pool, aToB}, coinIn) → coinOut` per dex, using the verified targets verbatim (reference above):
  - cetus: zero-coin for the opposite side (`0x2::coin::zero`), `router::swap`, **transfer the remainder coin** (the input-side return) to the signer (dust — pass signer in), return the out-side coin. `by_amount_in=true`, `amount` = the hop's `amountIn` from RouteMeta. sqrt_price_limit MIN+1/MAX−1 per direction. (Update config.ts's `slippageBps` comment — it IS used now, for the route's last-hop min-out.)
  - flowx_v2: typeArgs ordered [in, out]; single call, returns out coin.
  - flowx_v3: x_to_y vs y_to_x by direction; wrap returned Balance via `0x2::coin::from_balance`.
  - `buildRouteLegs(tx, meta, coinIn, minOutLast, signer) → coinOut`: chain hops; after the LAST hop add a min-out assertion: split `minOutLast` from coinOut and merge back (`const [probe] = tx.splitCoins(out,[minOutLast]); tx.mergeCoins(out,[probe])`) — aborts on-chain if insufficient (same trick as the profit guard; FlowX v2/v3 composable variants carry no min-out).
  - **Wire `LocalRouter.buildLeg`** (this is where RouterLike completes): `buildLeg(tx, signer, cached, coinIn)` = `buildRouteLegs(tx, cached.meta as RouteMeta, coinIn, minOutLast, signer)` with `minOutLast = cached.amountOut * BigInt(10_000 - SETTINGS.slippageBps) / 10_000n`. Mid-route abort semantics (document with a comment, do NOT "fix"): Cetus hop legs pass `amount` = the hop's quote-time `amountIn`; if state moved adversely between quote and execution a later hop aborts → tx reverts, gas-bounded, same class as the profit guard.
  - Note for Task 9: `composeSlippageBps` and `aggTimeoutMs` in SETTINGS become dead with MetaAg's removal — delete both there.
- [ ] scripts/smoke-legs.ts: for each dex one single-hop devInspect (borrow nothing — just `coinWithBalance`? sender has no coins; instead reuse the DeepBook flashloan pattern from smoke-arb: borrow SUI/USDC via flashloan, swap through ONE hop, swap BACK through the same pool (reverse direction), repay; guard 0) — status per dex must be revert-at-repay or success, never an abort inside the dex swap itself.
- [ ] Finish scripts/smoke-accuracy.ts: for each combo: refresh → local quote (record amountOut_local) → build flashloan + route legs + repay devInspect, extract the route's actual output from devInspect balanceChanges/events (cetus SwapEvent amount_out of last hop / v3 Swap amount_y|x) → print table |local − chain|/chain. **GATE: every row ≤ 0.1% or the task is not done** (fix math/decode; common culprits: fee rounding order, tick-crossing off-by-one, liquidityNet sign).
- [ ] `bun test` green. Commit.

### Task 9: integration — swap LocalRouter in, delete MetaAg

**Files:** Modify `src/index.ts`, `scripts/smoke-arb.ts`, `package.json`; Delete `src/aggregator.ts`, `scripts/smoke-quote.ts`

- [ ] index.ts: construct `const router = new LocalRouter(db.client)`; pass to Executor; `refreshPair` no longer quotes HTTP — it now ONLY refreshes the DeepBook book; cache priming replaced: after book fetch, run `router.quoteBest` for the two directions at the fee-adjusted sizes (RAM-cheap — keep cache.put so detector/quoteCache flow unchanged); checkAndFire fallback: before re-quote, `await router.ensureFresh(op.aggQuote.meta)`.
- [ ] PoolStateStore poll loop: stagger pools over `statePollMs`; startup: refresh all + log per-token routability (log SEND not routable once).
- [ ] smoke-arb.ts: `new LocalRouter(db.client)` (RouterLike), refresh state before quoting.
- [ ] Remove deps: `bun remove @7kprotocol/sdk-ts @flowx-finance/sdk @cetusprotocol/aggregator-sdk @bluefin-exchange/bluefin7k-aggregator-sdk`; delete src/aggregator.ts + scripts/smoke-quote.ts; delete dead settings `composeSlippageBps`, `aggTimeoutMs` from config.ts; grep for leftover imports/references.
- [ ] `bun test` green; `bun run scripts/smoke-arb.ts` composition pass. Commit.

### Task 10: watcher generalization + event-driven state

**Files:** Modify `src/watcher.ts`, `src/index.ts`; Test update `src/__tests__/watcher.test.ts`

- [ ] **Watcher gains a raw pre-debounce hook**: `onEvent?: (ev) => void` called for EVERY fetched event BEFORE EventRouter.route(). State updates flow through this hook — they must NOT be subject to debounce (a debounced-away FlowX v2 event = a silently dropped reserve delta = wrong reserves quoted in the fire band until the next 10s poll). Debounce continues to apply ONLY to checkAndFire pair triggers.
- [ ] EventRouter generalize: constructor takes `routes: { eventType, poolIdField | matchByCoinTypes }` and a resolver `(poolId|coinTypes) → pairKeys[]` (a pool maps to MANY pairs — every pair whose quote paths traverse it; use `LocalRouter.pairsUsingPool(poolId)`). FlowX v2 `Swapped` has no pool id: match by `coin_x`/`coin_y` strings (normalize: prepend 0x) → the single v2 pool in universe. route() returns `pairKeys[]` (debounce per pair as before). Update tests (existing 3 adapted + fan-out case + v2 coin-type matching case + a test that onEvent fires even when route() debounces).
- [ ] index.ts wiring: 4 event types (DeepBook OrderFilled + Cetus SwapEvent + FlowX v2 Swapped + FlowX v3 Swap). `watcher.onEvent` → `router.store.applySwapEvent` for the 3 DEX types; debounced pair triggers → checkAndFire (book-only refresh — state already updated from event).
- [ ] `bun test` green. 120s soak DRY_RUN: stats lines, zero aggregator HTTP (verify no fetch to api endpoints — grep soak log), state poll visible, no repeating errors. Commit.

### Task 11: README + final sweep

- [ ] README: rewrite quoting section (local router, 12 pools, SEND caveat, tick window, staleness bands; remove all MetaAg/rate-limit guidance that no longer applies; keep RPC-paid advice — state polling still uses RPC); settings table additions.
- [ ] `bun test`, all smokes (`smoke-book`, `smoke-pools`, `smoke-legs`, `smoke-accuracy`, `smoke-arb`), final 120s soak. Commit `feat: local router replaces external aggregator`.

---

## Execution notes

- Tasks 5 and 8 are the risk concentrations (CLMM math rounding; move-call arg shapes). Both have hard live gates (event-fixture ±2 raw units; 0.1% accuracy table). Do not proceed past a failed gate.
- All RPC experiments in /tmp; never commit scratch files.
- Sui object JSON: numbers may arrive as strings — decode defensively (`BigInt(x)`, `Number(x)`).
- Repo root is /Users/hoangvx (home): `git add` explicit paths only, NEVER `.`/`-A`.
