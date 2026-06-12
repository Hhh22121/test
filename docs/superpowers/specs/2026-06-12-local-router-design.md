# Local Router (Simple Aggregator, max 3 hop) — Design Spec

**Ngày:** 2026-06-12
**Project:** deepbook-arb-bot tại `/Users/hoangvx/trading`
**Trạng thái:** Đã chốt thiết kế với user, chờ implementation plan
**Bối cảnh:** Bot hiện quote qua 7K MetaAg (fan-out 3 provider) ≈ 19 HTTP req/s → bị rate limit liên tục. Thay bằng router tự viết: quote từ pool state trong RAM, tự build swap leg — 0 HTTP call aggregator.

## Quyết định đã chốt

| Quyết định | Lựa chọn |
|---|---|
| Vai trò | **Full**: quote local + tự build swap leg từng DEX (không chỉ hybrid quote) |
| DEX v1 | **Cetus CLMM + FlowX v2 AMM + FlowX v3 CLMM** (không Bluefin/Momentum/Turbos/Ferra) |
| Max hop | 3 |
| Split path | Không (single best path) — v1 |
| State sync | Poll định kỳ + cập nhật từ swap event |
| MetaAg | **Bỏ hẳn** — LocalRouter thay thế hoàn toàn; gỡ `src/aggregator.ts` và dependency `@7kprotocol/sdk-ts`; kiểm chứng toán bằng devInspect (nguồn chân lý on-chain) |

## 1. Vị trí trong hệ thống — thay thế drop-in

`LocalRouter` giữ NGUYÊN interface của class `Aggregator` hiện tại:

```typescript
quoteBest(coinTypeIn: string, coinTypeOut: string, amountIn: bigint): Promise<CachedQuote | null>
buildLeg(tx: Transaction, signer: string, cached: CachedQuote, coinIn: TransactionObjectArgument): Promise<TransactionObjectArgument>
```

- `CachedQuote.provider = "local"`, `CachedQuote.meta` = route object (danh sách hop: poolId, dexType, direction, expectedIn/Out từng hop).
- **`quotedAt` của quote local = timestamp pool state CŨ NHẤT trên path được chọn** (không phải `Date.now()` — nếu không mọi quote sẽ luôn ở band "fire" dù state cũ). Hai band staleness §4 chảy qua cơ chế TTL sẵn có của quoteCache bằng cách retune `quoteTtlFireMs`/`quoteTtlDetectMs` (10s/30s); fallback "re-quote" trong checkAndFire giờ là force-refresh pool trên path + quote lại trong router (1-2 RPC call).
- detector, executor, quoteCache, guards **không đổi về logic**; riêng kiểu `Aggregator` được tách thành interface chung (vd `RouterLike` trong types.ts) vì executor/scripts đang `import type { Aggregator }` từ file sẽ bị xóa. `scripts/smoke-quote.ts` port sang LocalRouter (hoặc xóa, thay bằng smoke so lệch §8a).
- Gỡ khỏi package.json cả 4 dependency chỉ phục vụ aggregator.ts: `@7kprotocol/sdk-ts`, `@flowx-finance/sdk`, `@cetusprotocol/aggregator-sdk`, `@bluefin-exchange/bluefin7k-aggregator-sdk`.
- Ràng buộc kế thừa: coinIn của `buildLeg` phải đúng `cached.amountIn`; coin out phải được caller tiêu thụ; route KHÔNG được đi qua DeepBook (universe không chứa pool DeepBook — thỏa mãn by construction).

## 2. Pool universe & graph

- **Curated config** `src/router/pools.ts`: ~20-40 pool Cetus/FlowX sâu nhất cho 7 token của bot (SUI, USDC, DEEP, WAL, NS, IKA, SEND) — SUI và USDC đồng thời là token trung gian. Mỗi entry: `poolId`, `dexType: "cetus" | "flowx_v2" | "flowx_v3"`, `coinA`, `coinB`, `feeBps`, `tickSpacing?`. Danh sách pool id cụ thể lấy lúc viết plan (top TVL từ API/explorer của từng DEX), ghi cứng vào config.
- **Graph**: token = node, pool = edge (2 chiều). Lúc khởi động, **liệt kê sẵn toàn bộ simple path ≤ 3 hop** cho từng cặp (in, out) cần quote (không lặp token trong path). Universe nhỏ → vài chục path/cặp, tính một lần.
- Quote một cặp = chạy toán swap tuần tự qua từng path trên state RAM, chọn path có amountOut lớn nhất. Path có pool state quá cũ bị loại (xem §4).

## 3. Toán quote local

### 3.1 FlowX v2 AMM (x·y=k)
`amountOut = (reserveOut × amountInAfterFee) / (reserveIn + amountInAfterFee)` với `amountInAfterFee = amountIn × (1 − feeBps/10⁴)`. Toàn bộ bigint.

### 3.2 CLMM (Cetus + FlowX v3 chung một module toán)
Mô phỏng tick-walk chuẩn Uniswap-v3 trên bigint:
- State cần: `sqrtPriceX64`, `liquidity`, `tickCurrent`, `feeRate`, `tickSpacing`, và **danh sách tick đã khởi tạo quanh giá** (mỗi tick: index, `liquidityNet`) — đủ rộng để phủ size tối đa (capQuote).
- Swap trong một tick range: công thức Δamount theo sqrtPrice/liquidity; vượt biên tick: cộng/trừ `liquidityNet`, đi tiếp; hết tick đã cache → trả `insufficientTickData` (loại path đó khỏi vòng quote, đánh dấu pool cần fetch thêm tick).
- Hai DEX khác nhau ở phần **decode state** (layout object/dynamic field khác nhau), chung phần toán. Cetus dùng Q64.64 (`sqrtPriceX64`); FlowX v3 xác minh format ở bước plan (Q64.64 hay Q96 — đọc từ SDK source).

### 3.3 Kiểm chứng bắt buộc
Quote local đối chiếu với **devInspect swap thật trên chain** (nguồn chân lý). **Lệch > 0.1% (sau fee) là bug phải sửa, không được nới ngưỡng.** Fixture test chụp từ pool thật (state + kết quả devInspect cùng thời điểm).

## 4. State sync (poll + event)

- **Poll nền**: mỗi pool refresh object state mỗi ~10s; pool CLMM kèm tick pages quanh giá hiện tại (~1-2 trang dynamic field mỗi chiều). Ước tính ~3-4 RPC call/s cho 30 pool — so với ~19 HTTP req/s hiện tại của aggregator.
- **Event**: watcher thêm event type swap của Cetus, FlowX v2 và FlowX v3 (3+ type — exact string xác minh ở bước plan bằng queryEvents thật, như đã làm với DeepBook `OrderFilled`). **EventRouter phải tổng quát hóa**: một pool event giờ (a) cập nhật PoolStateStore và (b) fan-out trigger cho NHIỀU cặp (pool SUI/USDC nằm trên path của hầu hết các cặp vì SUI/USDC là token trung gian) — không còn map 1 pool → 1 pairKey như hiện tại. Khi pool trong universe có swap:
  - Cập nhật ngay `sqrtPrice`/`liquidity`/`tickCurrent` (hoặc reserves với v2) từ payload event nếu event chứa đủ; nếu giá nhảy ra ngoài vùng tick đã cache → đánh dấu re-fetch.
  - Đồng thời làm **trigger detection** cho các cặp liên quan (mở rộng đúng ý spec gốc: bắt dịch chuyển từ phía AMM, không chỉ DeepBook fill).
- **Staleness 2 mức** (tương tự TTL quote hiện có): state ≤ 10s dùng để **bắn**; 10-30s chỉ để **detect** (trước khi bắn, force-refresh pool trên path rồi re-quote — thay thế "live re-quote fallback" cũ vốn gọi HTTP, giờ là 1-2 RPC call); > 30s loại khỏi quote.

## 5. Thực thi — swap leg tự build

Mỗi DEX adapter: `buildSwapLeg(tx, pool, direction, coinIn, minOut) → coinOut` bằng **move call trực tiếp** (không dùng SDK tx-builder của DEX, không thêm runtime dependency):
- Target/argument/typeArguments chính xác của từng DEX (Cetus CLMM swap, FlowX v2 router, FlowX v3 swap) trích từ source SDK chính thức (npm tarball — quy trình đã dùng cho deepbook/7k) và **xác minh bằng devInspect** trước khi vào executor.
- Multi-hop = chuỗi `buildSwapLeg`, coinOut hop trước là coinIn hop sau. `minOut` chỉ đặt ở hop cuối (`= quoted out × (1 − slippageBps)`); các hop giữa minOut = 0 — khiên lãi on-chain của executor vẫn là bảo vệ cuối cùng.
- Mỗi adapter tự xử lý coin thừa/zero-coin theo semantics move call của DEX đó (mọi coin trả về phải được tiêu thụ — bài học từ executor).

## 6. Cấu trúc module

```
src/router/
├── pools.ts        # universe config (curated)
├── graph.ts        # build graph + enumerate paths ≤ 3 hop (thuần, test được)
├── math/
│   ├── amm.ts      # x*y=k (thuần)
│   └── clmm.ts     # tick-walk (thuần, bigint)
├── state.ts        # PoolStateStore: fetch/decode/cache state + tick, staleness, event update
├── adapters/
│   ├── cetus.ts    # decode state + buildSwapLeg move calls
│   ├── flowxV2.ts
│   └── flowxV3.ts
├── quote.ts        # chạy path qua math trên state → best route
└── localRouter.ts  # implements Aggregator interface (quoteBest/buildLeg)
```

`index.ts`: thêm poll loop cho PoolStateStore + 2 event type vào watcher + inject LocalRouter thay Aggregator.

## 7. Hệ quả vận hành

- HTTP aggregator: ~19 req/s → **0**.
- RPC tăng ~3-4 call/s (state poll) nhưng tổng tải giảm mạnh; vẫn khuyến nghị RPC trả phí khi live.
- Độ trễ quote: từ ~300-500ms (HTTP) → **~0ms** (RAM) — đường găng trigger→bắn chỉ còn book fetch + build + submit.
- Trade-off chấp nhận: chỉ thấy thanh khoản Cetus+FlowX (bỏ Bluefin/Momentum/Turbos/aggregation splitting) → có thể bỏ lỡ giá tốt hơn ở DEX khác; bù lại không giới hạn tần suất quote.

## 8. Testing

- **Unit (thuần)**: amm.ts, clmm.ts với fixture chụp từ pool thật (state + devInspect out cùng block); graph path enumeration; staleness logic.
- **Smoke**: (a) quote local vs devInspect cho ~5 cặp × 2 chiều × 2 size — bảng so lệch; (b) buildSwapLeg từng DEX từng hop count devInspect thành công; (c) smoke-arb end-to-end với LocalRouter.
- **Calibrate mode**: định kỳ devInspect route đã chọn và so với quote local, log chênh lệch để phát hiện sai số toán tích lũy (tick data thiếu, decode sai).

## Ngoài phạm vi v1

- Split route nhiều path; Bluefin/Momentum/Turbos/Ferra adapter; auto-discovery pool; orderbook DeepBook làm hop trung gian trong router (bot đã trade DeepBook trực tiếp ở leg kia).
