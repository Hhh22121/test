# DeepBook Arbitrage Bot — Design Spec

**Ngày:** 2026-06-11
**Vị trí project:** `/Users/hoangvx/trading`
**Trạng thái:** Đã chốt thiết kế với user, chờ implementation plan

## Tổng quan

Bot arbitrage trên Sui mainnet: phát hiện lệch giá giữa **DeepBook V3** (orderbook CLOB) và phần còn lại của thị trường Sui (Cetus, Momentum, Ferra, Turbos, Bluefin, FlowX…) thông qua **3 aggregator**: Cetus Aggregator, 7K, FlowX. Khi có lệch giá đủ lớn: vay **flashloan DeepBook (phí 0)**, swap 2 leg trong **1 PTB atomic**, trả nợ, giữ lãi. Nếu lỗ, tx revert trên chain — chỉ mất gas.

Đây là project TypeScript mới, độc lập, **không** dùng lại rust-router của `new-abitrade`. Chạy bằng **Bun**, một process duy nhất, không database (state trong RAM), quản lý production bằng pm2.

### Quyết định thiết kế đã chốt

| Quyết định | Lựa chọn |
|---|---|
| Codebase | Project TS mới đơn giản, không rust-router |
| Mô hình thực thi | Atomic PTB + flashloan DeepBook |
| Phạm vi cặp | 8 cặp thanh khoản cao |
| Aggregator | Cả 3: Cetus, 7K, FlowX |
| Phát hiện | Lai: event-trigger + poll nền |
| Ngưỡng bắn | Lỏng: lãi ròng > gas (live ngay, không có giai đoạn dry-run bắt buộc) |
| Sizing | Amount lấy từ depth orderbook DeepBook (chủ đạo), aggregator chỉ để so giá |
| Tốc độ | Fast path: quote-ahead cache, bắn với khiên lãi on-chain |

## Kiến trúc

```
src/
├── config.ts          # cặp theo dõi, pool id, ngưỡng, RPC, tham số depth/cache
├── types.ts           # PairConfig, Quote, CachedRoute, Opportunity…
├── deepbook.ts        # orderbook level2, swap leg, flashloan borrow/repay (@mysten/deepbook-v3)
├── aggregators/
│   ├── base.ts        # interface chung
│   ├── cetus.ts       # @cetusprotocol/aggregator-sdk
│   ├── sevenk.ts      # @7kprotocol/sdk-ts
│   └── flowx.ts       # @flowx-finance/sdk
├── watcher.ts         # theo dõi event swap/fill trên pool lớn (queryEvents cursor-based ~400ms)
├── quoteCache.ts      # vòng nền refresh quote 3 agg mỗi 2-3s, lưu giá + route, TTL
├── detector.ts        # walk book, tính amount theo depth, so cache, tính lãi ròng
├── executor.ts        # build PTB flashloan + 2 leg + khiên lãi, ký, bắn, cooldown
└── index.ts           # wiring, poll nền, stats log, graceful shutdown
```

### Interface aggregator chung

```typescript
interface AggQuote {
  agg: "cetus" | "7k" | "flowx";
  amountIn: bigint;
  amountOut: bigint;
  route: unknown;        // route object gốc của SDK, dùng lại khi build tx
  quotedAt: number;      // timestamp để check TTL
}

interface Aggregator {
  name: string;
  quote(tokenIn: string, tokenOut: string, amountIn: bigint): Promise<AggQuote>;
  // Ghép swap vào PTB có sẵn, nhận coin input tùy ý (từ flashloan), trả coin output
  buildSwapLeg(tx: Transaction, coinIn: TransactionArgument, q: AggQuote): TransactionArgument;
}
```

**Ràng buộc quan trọng:** khi quote, cả 3 aggregator phải **loại DeepBook khỏi nguồn route** (cả 3 SDK đều hỗ trợ filter provider) để tránh tự arb với chính mình. Cách filter cụ thể của từng SDK xác định ở bước implementation.

## Phát hiện cơ hội

Hai nguồn kích hoạt việc kiểm tra một cặp:

1. **Event trigger (watcher):** poll `suix_queryEvents` cursor-based (~400ms/vòng) cho event swap/fill trên các pool theo dõi — gồm pool DeepBook của 8 cặp và các pool lớn của Cetus/Bluefin/Momentum/Turbos/Ferra chứa cùng token. Thấy giao dịch đủ lớn (ngưỡng USD config được) → kiểm tra ngay cặp liên quan.
2. **Poll nền (mỗi 2-3s):** một vòng duy nhất cho mỗi cặp, vừa **refresh quote cache** vừa **chạy detection** trên dữ liệu mới — không có vòng 5s riêng. Nhịp 2-3s đảm bảo cache luôn nằm trong TTL bắn (≤3s) khi trigger đến.

### Quote cache (fast path)

- Vòng nền refresh quote 3 aggregator cho từng cặp mỗi **2-3s**, ở các mức amount tương ứng các tầng depth hiện tại của book, cả 2 chiều. Lưu giá + route object.
- **TTL 2 cấp:** quote ≤ 3s dùng để **bắn** (build tx từ route trong cache); quote 3-5s chỉ dùng để **phát hiện** (vẫn phải nằm trong giới hạn này mới được tin); quá 5s coi như không có.
- **Khi trigger mà cache không đủ tươi để bắn** (quote tốt nhất nằm ở dải 3-5s hoặc không có): fallback gọi **1 quote HTTP trực tiếp** (rời fast path, chậm thêm ~300-500ms) rồi thực thi nếu vẫn lãi — không bỏ qua cơ hội chỉ vì cache nguội.
- Route của aggregator cho một cặp/size ổn định trong vài giây — giá đổi nhưng đường đi hiếm khi đổi. Sai lệch được khiên lãi on-chain chặn ở bước thực thi.

### Sizing theo orderbook (chủ đạo)

Amount **không** cố định — luôn sinh từ trạng thái book DeepBook tại thời điểm kiểm tra:

1. Đọc orderbook level2 của cặp (1 call RPC ~100-200ms).
2. Tính khối lượng cộng dồn theo **3 tầng depth** (số tầng và mốc bps là config, mặc định):
   - Tầng 1: khối lượng tại best bid / best ask
   - Tầng 2: cộng dồn trong 10 bps từ giá tốt nhất
   - Tầng 3: cộng dồn trong 30 bps, chặn bởi **trần vốn an toàn** (config, mặc định 10 000 USDC quy đổi)
3. Với từng (tầng, chiều): lấy giá khớp chính xác bằng cách walk từng mức của book, so với quote aggregator trong cache tại amount gần nhất (nội suy tuyến tính giữa 2 mức cache nếu cần), tính:

   ```
   lãi ròng = amountOut_leg2 − amountIn_leg1 − phí taker DeepBook − gas ước tính
   ```

   (gas ước tính quy đổi từ SUI sang token vốn theo giá trong cache)

4. Chọn tổ hợp (tầng, chiều, aggregator) lãi ròng cao nhất. **Điều kiện bắn: `lãi ròng > 0`** (gas đã trừ trong công thức — đây là nghĩa của "ngưỡng lỏng"). Config `minNetProfit` mặc định 0, tăng được nếu muốn chặt hơn.
5. Amount dưới `min_size`/`lot_size` của pool DeepBook → bỏ qua tầng đó (làm tròn xuống theo `lot_size`).

### Đường găng (trigger → tx vào mempool)

```
event trigger ──▶ đọc book DeepBook (RPC ~100-200ms)
            ──▶ tính amount + so cache (RAM, ~0ms)
            ──▶ build PTB từ route cache, ký, bắn (~50-100ms)
            ═══ tổng ~200-300ms, không có HTTP quote nào trên đường găng
```

## Thực thi (executor)

Một PTB gồm, theo thứ tự:

1. **Flashloan borrow** token vốn từ pool DeepBook sâu nhất chứa token đó (vd vay USDC từ pool SUI_USDC) — DeepBook V3 flashloan phí 0.
2. **Leg rẻ:** swap mua ở nơi giá thấp (DeepBook taker order hoặc aggregator leg).
3. **Leg đắt:** swap bán ở nơi giá cao (phía còn lại).
4. **Flashloan repay** đúng số đã vay.
5. **Khiên lãi on-chain:** `splitCoins(coinCuối, [minProfitOnChain])` — nếu coin còn lại sau repay không đủ `minProfitOnChain`, tx **abort trên chain**. Đây là tấm chắn cuối: dù cache sai/giá chạy, thua tối đa là tiền gas.
   - `minProfitOnChain = lãi kỳ vọng × profitGuardRatio` (config, mặc định 0.3) — tx chỉ được khớp nếu giữ lại ít nhất 30% lãi kỳ vọng, tính bằng token vốn.

Coin lãi chuyển về địa chỉ ví bot.

### An toàn vận hành

| Cơ chế | Chi tiết |
|---|---|
| Lock theo cặp | Không bắn 2 tx cùng cặp song song |
| Cooldown | Cặp revert 3 lần liên tiếp → nghỉ 30s |
| Gas budget | Cố định ~0.05 SUI/tx |
| TTL quote | Như mục Quote cache |
| DRY_RUN | `DRY_RUN=true` → devInspect thay vì bắn thật (công cụ debug, không phải giai đoạn bắt buộc) |
| Ví | Chỉ cần ~1-2 SUI gas, không cần vốn giao dịch nhờ flashloan |

## Cặp khởi điểm (8 cặp)

`SUI_USDC, DEEP_USDC, DEEP_SUI, WAL_USDC, WAL_SUI, NS_USDC, IKA_USDC, SEND_USDC`

Pool id, decimals, min_size, lot_size, tick_size lấy từ indexer chính thức `https://deepbook-indexer.mainnet.mystenlabs.com/get_pools` và ghi cứng vào `config.ts`. Thêm cặp mới = thêm entry config.

## Testing

- **Unit test (bun test)** cho phần thuần logic, không network: walk book + tính amount theo tầng depth, tính lãi ròng, nội suy quote cache, logic cooldown/lock, TTL.
- **Smoke script:** build PTB thật cho 1 cơ hội giả định, chạy `devInspect` trên mainnet (read-only, không tốn gas) xác nhận flashloan + 2 leg + repay + khiên lãi ghép đúng và chạy được với cả 3 aggregator.
- Logic thuần tách khỏi I/O để test được không cần mock RPC.

## Ngoài phạm vi v1 (ghi nhận để nâng cấp sau)

- **Book mirror local** từ event fill/place của DeepBook (bỏ nốt ~100-200ms đọc book trên đường găng) — chỉ làm nếu thực tế thua bot khác vì tốc độ.
- Các cặp DeepBook ít thanh khoản còn lại (18 cặp).
- Thông báo Telegram, dashboard.
- Multi-hop (3 leg trở lên) — aggregator đã tự multi-hop bên trong leg của nó.
