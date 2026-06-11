# DeepBook Arbitrage Bot Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Bot arbitrage Sui mainnet: phát hiện lệch giá DeepBook V3 vs thị trường (qua aggregator), bắn PTB atomic flashloan, lãi giữ lại — lỗ thì revert chỉ mất gas.

**Architecture:** Single Bun/TS process. Background loop per pair (~2.5s) refreshes orderbook + aggregator quote cache and runs detection; event watcher triggers immediate re-checks. Executor builds one PTB: DeepBook flashloan borrow (quote asset) → 2 swap legs (DeepBook + aggregator) → repay → on-chain profit guard via `splitCoins`.

**Tech Stack:** Bun + TypeScript, `@mysten/sui` ^1.44, `@mysten/deepbook-v3` 1.4.1, `@7kprotocol/sdk-ts` 4.0.0 (MetaAg = meta-aggregator quoting bluefin7k + cetus + flowx in one call), pm2.

**Spec:** `docs/superpowers/specs/2026-06-11-deepbook-arb-bot-design.md`

**Design deviation (simplification, same behavior):** spec lists `aggregators/{cetus,sevenk,flowx}.ts`. Research showed 7K SDK v4 ships `MetaAg` which queries exactly those 3 aggregators in parallel and composes swaps into an existing tx with an arbitrary `coinIn`. We use a single `src/aggregator.ts` wrapping MetaAg instead of 3 adapters. Behavior identical (3 quote sources compared, best wins).

---

## Verified SDK facts (do NOT re-research; verified from npm tarballs 2026-06-11)

**@mysten/deepbook-v3@1.4.1** — all amounts/prices in HUMAN units (`number`), SDK scales internally:
- `new DeepBookClient({ client: SuiClient, address: string, env: "mainnet" })`
- All 8 pool keys built-in: `SUI_USDC, DEEP_USDC, DEEP_SUI, WAL_USDC, WAL_SUI, NS_USDC, IKA_USDC, SEND_USDC` (plus `USDT_USDC`, `AUSD_USDC` for flashloan funding).
- `client.getLevel2TicksFromMid(poolKey, ticks)` → `{ bid_prices: number[], bid_quantities: number[], ask_prices: number[], ask_quantities: number[] }`
- `client.whitelisted(poolKey)` → `Promise<boolean>` (whitelisted = zero fee, no DEEP needed)
- `client.poolTradeParams(poolKey)` → `{ takerFee, makerFee, stakeRequired }` (fractions, e.g. 0.001)
- `client.getQuoteQuantityOut(poolKey, baseQuantity)` → `{ ..., quoteOut, deepRequired }` (human units)
- `client.deepBook.swapExactBaseForQuote({ poolKey, amount, deepAmount, minOut, baseCoin? })` → `(tx) => [baseOut, quoteOut, deepOut]` (3 TransactionObjectArguments; ALL must be consumed). When `baseCoin` provided, the WHOLE coin object is consumed (the `amount` param is ignored for coin building); `deepCoin?` likewise.
- `client.deepBook.swapExactQuoteForBase({ poolKey, amount, deepAmount, minOut, quoteCoin?, deepCoin? })` → `(tx) => [baseOut, quoteOut, deepOut]`
- `client.flashLoans.borrowBaseAsset(poolKey, amount)` → `(tx) => [borrowedCoin, flashLoan]`; `borrowQuoteAsset` same. Zero fee.
- `client.flashLoans.returnBaseAsset(poolKey, amount, coinInput, flashLoan)` → `(tx) => leftoverCoin` (splits exact repay from coinInput, returns remainder). `returnQuoteAsset` same.
- Usage pattern: `tx.add(client.deepBook.swapExactBaseForQuote({...}))`.

**@7kprotocol/sdk-ts@4.0.0 (MetaAg)** — amounts are RAW u64 strings:
- `new MetaAg({ fullnodeUrl?, slippageBps?, providers?: { bluefin7k?: { sources?: SourceDex[] }, cetus?: { sources?: string[] }, flowx?: { excludeSources?: Protocol[] } } })` — provider keys are `EProvider.BLUEFIN7K|CETUS|FLOWX` enum values.
- `metaAg.quote({ coinTypeIn, coinTypeOut, amountIn: string, timeout? /*default 2000ms*/ })` → `Promise<MetaQuote[]>` — one entry per provider; each `MetaQuote` has `{ provider, amountIn: string, amountOut: string, rawAmountOut: string, coinTypeIn, coinTypeOut, quote }`.
- `metaAg.swap({ quote: MetaQuote, signer, tx, coinIn }, slippageBps?)` → `Promise<TransactionObjectArgument>` (the coin out; MUST be consumed). **CRITICAL: `coinIn` balance must EXACTLY equal `quote.amountIn`** — split the exact amount before passing.
- Runtime deps bundled; externals only `@mysten/sui` + `uuid`. Peers: `@mysten/sui` ^1.44.0, `@pythnetwork/pyth-sui-js` ^2.2.0.
- bluefin7k `SourceDex` values: `"suiswap","turbos","cetus","bluemove","kriya","kriya_v3","aftermath","deepbook_v3","flowx","flowx_v3","bluefin","bluefinx","springsui","obric","stsui","steamm","steamm_oracle_quoter","steamm_oracle_quoter_v2","magma","haedal_pmm","momentum","sevenk_v1","fullsail","cetus_dlmm","ferra_dlmm","ferra_clmm"`.
- Cetus provider strings (from `@cetusprotocol/aggregator-sdk` `ALL_DEXES`): `CETUS, KRIYA, FLOWXV2, FLOWXV3, KRIYAV3, TURBOS, AFTERMATH, HAEDAL, VOLO, AFSUI, BLUEMOVE, DEEPBOOKV3, SCALLOP, SUILEND, BLUEFIN, HAEDALPMM, ALPHAFI, SPRINGSUI, STEAMM, METASTABLE, OBRIC, HAWAL, MOMENTUM, STEAMM_OMM, STEAMM_OMM_V2, MAGMA, SEVENK, HAEDALHMMV2, FULLSAIL, CETUSDLMM, FERRADLMM, FERRACLMM, BOLT, MAGMAPROPAMM, HAEDALPROPAMM`; helper `getProvidersExcluding(["DEEPBOOKV3"])` exported.
- FlowX `Protocol` enum (from `@flowx-finance/sdk`): `Protocol.DEEPBOOK_V3 = "DEEPBOOK_V3"`, `Protocol.DEEPBOOK = "DEEPBOOK"`.

**DeepBook pool metadata (from mainnet indexer 2026-06-11)** — embedded in Task 2 config code below.

**DEEP fee handling:** non-whitelisted pools charge taker fee in DEEP. Executor buys the required DEEP in-tx on `DEEP_USDC`/`DEEP_SUI` (whitelisted → `deepAmount: 0` works there) and passes it as `deepCoin`. `deepRequired` comes from `getQuoteQuantityOut` (cached, refreshed slowly, scaled linearly).

---

### Task 1: Scaffold project

**Files:**
- Create: `package.json`, `tsconfig.json`, `.env.example`, `.gitignore`, `src/index.ts` (stub)

- [ ] **Step 1: Init project**

```bash
cd /Users/hoangvx/trading && bun init -y
```

- [ ] **Step 2: Write package.json**

```json
{
  "name": "deepbook-arb-bot",
  "version": "0.1.0",
  "type": "module",
  "scripts": {
    "start": "bun run src/index.ts",
    "test": "bun test",
    "smoke:quote": "bun run scripts/smoke-quote.ts",
    "smoke:arb": "bun run scripts/smoke-arb.ts"
  },
  "dependencies": {
    "@mysten/sui": "^1.44.0",
    "@mysten/deepbook-v3": "1.4.1",
    "@7kprotocol/sdk-ts": "4.0.0",
    "@pythnetwork/pyth-sui-js": "^2.2.0"
  },
  "devDependencies": {
    "@types/bun": "latest",
    "typescript": "^5.5.0",
    "@flowx-finance/sdk": "2.1.0",
    "@cetusprotocol/aggregator-sdk": "1.5.9",
    "@bluefin-exchange/bluefin7k-aggregator-sdk": "7.3.0"
  }
}
```

(The 3 dev-dep SDKs are for types only — `Protocol`, `SourceDex`, `getProvidersExcluding`; MetaAg bundles their runtime.)

- [ ] **Step 3: tsconfig.json**

```json
{
  "compilerOptions": {
    "target": "ES2022", "module": "ESNext", "moduleResolution": "bundler",
    "strict": true, "skipLibCheck": true, "types": ["bun-types"],
    "noEmit": true
  },
  "include": ["src", "scripts"]
}
```

- [ ] **Step 4: .env.example + .gitignore**

```bash
# .env.example
SUI_RPC_URL=https://fullnode.mainnet.sui.io:443
PRIVATE_KEY=suiprivkey1...
DRY_RUN=true
```

`.gitignore`: `node_modules/`, `.env`, `*.log`

- [ ] **Step 5: Install & verify**

Run: `bun install && echo 'console.log("ok")' > src/index.ts && bun run src/index.ts`
Expected: prints `ok`

- [ ] **Step 6: Commit**

```bash
git add package.json tsconfig.json .env.example .gitignore src/index.ts bun.lock
git commit -m "feat: scaffold deepbook-arb-bot project"
```

---

### Task 2: types.ts + config.ts

**Files:**
- Create: `src/types.ts`, `src/config.ts`
- Test: `src/__tests__/config.test.ts`

- [ ] **Step 1: Write src/types.ts**

```typescript
export interface TokenInfo {
  symbol: string;
  type: string;       // full coin type
  decimals: number;
}

export interface PairConfig {
  poolKey: string;    // DeepBook SDK pool key, e.g. "SUI_USDC"
  poolId: string;     // on-chain pool object id
  base: TokenInfo;
  quote: TokenInfo;
  lotSizeBase: number;  // human units (raw lot_size / 10^baseDecimals)
  minSizeBase: number;  // human units
}

export interface BookLevel { price: number; quantity: number } // human units
export interface Book {
  pair: string;
  bids: BookLevel[];  // descending price
  asks: BookLevel[];  // ascending price
  fetchedAt: number;  // ms epoch
}

// buyOnDeepBook: quote->base on DeepBook (eat asks), base->quote on aggregator
// sellOnDeepBook: quote->base on aggregator, base->quote on DeepBook (eat bids)
export type Direction = "buyOnDeepBook" | "sellOnDeepBook";

export interface TierFill {
  tierBps: number;
  amountBase: number;   // base bought/sold on DeepBook (human, lot-rounded)
  amountQuote: number;  // exact quote spent (asks) or received (bids) walking the book
}

export interface CachedQuote {
  provider: string;
  amountIn: bigint;     // raw units
  amountOut: bigint;    // raw units
  meta: unknown;        // the original MetaQuote (needed to build the swap leg)
  quotedAt: number;     // ms epoch
}

export interface Opportunity {
  pair: PairConfig;
  direction: Direction;
  fill: TierFill;
  aggQuote: CachedQuote;       // quote used for the aggregator leg
  expectedProfitQuote: number; // human quote units, net of fees but EXCLUDING gas (on-chain guard baseline; gas is paid from the gas coin)
  deepFeeQuote: number;        // quote spent buying DEEP for fees (0 if whitelisted)
  detectedAt: number;
}
```

- [ ] **Step 2: Write src/config.ts**

Pool metadata below is from the mainnet indexer (verified 2026-06-11). Token types:

```typescript
import type { PairConfig, TokenInfo } from "./types.ts";

export const TOKENS: Record<string, TokenInfo> = {
  SUI:  { symbol: "SUI",  decimals: 9, type: "0x2::sui::SUI" },
  USDC: { symbol: "USDC", decimals: 6, type: "0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC" },
  DEEP: { symbol: "DEEP", decimals: 6, type: "0xdeeb7a4662eec9f2f3def03fb937a663dddaa2e215b8078a284d026b7946c270::deep::DEEP" },
  WAL:  { symbol: "WAL",  decimals: 9, type: "0x356a26eb9e012a68958082340d4c4116e7f55615cf27affcff209cf0ae544f59::wal::WAL" },
  NS:   { symbol: "NS",   decimals: 6, type: "0x5145494a5f5100e645e4b0aa950fa6b68f614e8c59e17bc5ded3495123a79178::ns::NS" },
  IKA:  { symbol: "IKA",  decimals: 9, type: "0x7262fb2f7a3a14c888c438a3cd9b912469a58cf60f367352c46584262e8299aa::ika::IKA" },
  SEND: { symbol: "SEND", decimals: 6, type: "0xb45fcfcc2cc07ce0702cc2d229621e046c906ef14d9b25e8e4d25f6e8763fef7::send::SEND" },
};

// lot/min sizes converted to human units from indexer raw values
export const PAIRS: PairConfig[] = [
  { poolKey: "SUI_USDC",  poolId: "0xe05dafb5133bcffb8d59f4e12465dc0e9faeaa05e3e342a08fe135800e3e4407", base: TOKENS.SUI,  quote: TOKENS.USDC, lotSizeBase: 0.1,  minSizeBase: 1 },
  { poolKey: "DEEP_USDC", poolId: "0xf948981b806057580f91622417534f491da5f61aeaf33d0ed8e69fd5691c95ce", base: TOKENS.DEEP, quote: TOKENS.USDC, lotSizeBase: 1,    minSizeBase: 10 },
  { poolKey: "DEEP_SUI",  poolId: "0xb663828d6217467c8a1838a03793da896cbe745b150ebd57d82f814ca579fc22", base: TOKENS.DEEP, quote: TOKENS.SUI,  lotSizeBase: 1,    minSizeBase: 10 },
  { poolKey: "WAL_USDC",  poolId: "0x56a1c985c1f1123181d6b881714793689321ba24301b3585eec427436eb1c76d", base: TOKENS.WAL,  quote: TOKENS.USDC, lotSizeBase: 0.1,  minSizeBase: 1 },
  { poolKey: "WAL_SUI",   poolId: "0x81f5339934c83ea19dd6bcc75c52e83509629a5f71d3257428c2ce47cc94d08b", base: TOKENS.WAL,  quote: TOKENS.SUI,  lotSizeBase: 0.1,  minSizeBase: 1 },
  { poolKey: "NS_USDC",   poolId: "0x0c0fdd4008740d81a8a7d4281322aee71a1b62c449eb5b142656753d89ebc060", base: TOKENS.NS,   quote: TOKENS.USDC, lotSizeBase: 0.1,  minSizeBase: 1 },
  { poolKey: "IKA_USDC",  poolId: "0xfa732993af2b60d04d7049511f801e79426b2b6a5103e22769c0cead982b0f47", base: TOKENS.IKA,  quote: TOKENS.USDC, lotSizeBase: 10,   minSizeBase: 10 },
  { poolKey: "SEND_USDC", poolId: "0x1fe7b99c28ded39774f37327b509d58e2be7fff94899c06d22b407496a6fa990", base: TOKENS.SEND, quote: TOKENS.USDC, lotSizeBase: 0.1,  minSizeBase: 1 },
];

// Flashloan funding pools per quote asset, in preference order.
// side: which side of that pool the asset sits on (borrowBaseAsset vs borrowQuoteAsset).
export const FLASHLOAN_POOLS: Record<string, { poolKey: string; side: "base" | "quote" }[]> = {
  SUI:  [{ poolKey: "SUI_USDC", side: "base" }, { poolKey: "WAL_SUI", side: "quote" }],
  USDC: [{ poolKey: "SUI_USDC", side: "quote" }, { poolKey: "USDT_USDC", side: "quote" }],
};

export const SETTINGS = {
  rpcUrl: process.env.SUI_RPC_URL ?? "https://fullnode.mainnet.sui.io:443",
  dryRun: process.env.DRY_RUN !== "false", // default true; set DRY_RUN=false to go live
  depthTiersBps: [0, 10, 30],       // tier 0 = best level only
  capQuote: { USDC: 10_000, SUI: 4_000 }, // safety cap per trade, human units of quote
  refreshMs: 2_500,                 // background loop per pair
  deepRequiredRefreshMs: 30_000,
  quoteTtlFireMs: 3_000,
  quoteTtlDetectMs: 5_000,
  aggTimeoutMs: 1_500,
  slippageBps: 30,                  // aggregator leg minOut buffer
  minNetProfit: 0,                  // human quote units, on top of gas (loose threshold)
  profitGuardRatio: 0.3,            // on-chain guard keeps >= 30% of expected profit
  gasBudgetSui: 0.05,
  gasEstimateSui: 0.03,             // subtracted in profit calc
  cooldownAfterReverts: 3,
  cooldownMs: 30_000,
  triggerDebounceMs: 500,
  statsIntervalMs: 60_000,
};

export function getKeypair() {
  // lazy import to keep config pure for tests
  const { decodeSuiPrivateKey } = require("@mysten/sui/cryptography");
  const { Ed25519Keypair } = require("@mysten/sui/keypairs/ed25519");
  const pk = process.env.PRIVATE_KEY;
  if (!pk) throw new Error("PRIVATE_KEY not set");
  const { secretKey } = decodeSuiPrivateKey(pk);
  return Ed25519Keypair.fromSecretKey(secretKey);
}

export function toRaw(human: number, decimals: number): bigint {
  return BigInt(Math.round(human * 10 ** decimals));
}
export function toHuman(raw: bigint, decimals: number): number {
  return Number(raw) / 10 ** decimals;
}
```

- [ ] **Step 3: Write failing test** `src/__tests__/config.test.ts`

```typescript
import { describe, expect, test } from "bun:test";
import { PAIRS, toRaw, toHuman, SETTINGS } from "../config.ts";

describe("config", () => {
  test("8 pairs, quote is SUI or USDC", () => {
    expect(PAIRS.length).toBe(8);
    for (const p of PAIRS) expect(["SUI", "USDC"]).toContain(p.quote.symbol);
  });
  test("toRaw/toHuman roundtrip", () => {
    expect(toRaw(1.5, 9)).toBe(1_500_000_000n);
    expect(toHuman(1_500_000n, 6)).toBe(1.5);
    expect(toRaw(0.1, 6)).toBe(100_000n);
  });
  test("tiers ascending", () => {
    const t = SETTINGS.depthTiersBps;
    expect([...t].sort((a, b) => a - b)).toEqual(t);
  });
});
```

- [ ] **Step 4: Run tests**

Run: `bun test src/__tests__/config.test.ts`
Expected: PASS (3 tests)

- [ ] **Step 5: Commit**

```bash
git add src/types.ts src/config.ts src/__tests__/config.test.ts
git commit -m "feat: add pair config, tokens, settings and unit helpers"
```

---

### Task 3: Book walk math (pure)

**Files:**
- Create: `src/book.ts`
- Test: `src/__tests__/book.test.ts`

`walkTiers` derives the trade amount from orderbook depth: for each bps tier, accumulate levels whose price is within `tierBps` of the best level, capped by `capQuote`, rounded DOWN to lot size, and compute the exact quote amount from walking level-by-level (not avg price).

- [ ] **Step 1: Write failing tests** `src/__tests__/book.test.ts`

```typescript
import { describe, expect, test } from "bun:test";
import { walkTiers } from "../book.ts";
import type { BookLevel } from "../types.ts";

const asks: BookLevel[] = [
  { price: 1.0, quantity: 100 },
  { price: 1.0005, quantity: 200 }, // 5 bps above best
  { price: 1.002, quantity: 300 },  // 20 bps above best
];
const bids: BookLevel[] = [
  { price: 0.999, quantity: 100 },
  { price: 0.9985, quantity: 200 }, // ~5 bps below best
  { price: 0.997, quantity: 300 },  // ~20 bps below best
];

describe("walkTiers asks (buy base)", () => {
  test("tier 0 bps takes only best level", () => {
    const tiers = walkTiers(asks, "ask", [0], 1e9, 0.1, 1);
    expect(tiers[0]!.amountBase).toBe(100);
    expect(tiers[0]!.amountQuote).toBeCloseTo(100 * 1.0, 9);
  });
  test("tier 10 bps includes second level, exact quote walk", () => {
    const [t] = walkTiers(asks, "ask", [10], 1e9, 0.1, 1);
    expect(t!.amountBase).toBe(300);
    expect(t!.amountQuote).toBeCloseTo(100 * 1.0 + 200 * 1.0005, 9);
  });
  test("tier 30 bps includes all three", () => {
    const [t] = walkTiers(asks, "ask", [30], 1e9, 0.1, 1);
    expect(t!.amountBase).toBe(600);
  });
  test("capQuote truncates and lot-rounds partial level", () => {
    // cap 150 quote: 100@1.0 + 50/1.0005 = 49.975 base -> lot 0.1 -> 49.9
    const [t] = walkTiers(asks, "ask", [10], 150, 0.1, 1);
    expect(t!.amountBase).toBeCloseTo(149.9, 9);
    expect(t!.amountQuote).toBeCloseTo(100 * 1.0 + 49.9 * 1.0005, 9);
  });
  test("below minSize returns null tier", () => {
    const [t] = walkTiers([{ price: 1, quantity: 0.5 }], "ask", [0], 1e9, 0.1, 1);
    expect(t).toBeNull();
  });
});

describe("walkTiers bids (sell base)", () => {
  test("tier 10 bps: levels within 10bps BELOW best bid", () => {
    const [t] = walkTiers(bids, "bid", [10], 1e9, 0.1, 1);
    expect(t!.amountBase).toBe(300);
    expect(t!.amountQuote).toBeCloseTo(100 * 0.999 + 200 * 0.9985, 9);
  });
  test("empty book returns null", () => {
    const [t] = walkTiers([], "bid", [10], 1e9, 0.1, 1);
    expect(t).toBeNull();
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test src/__tests__/book.test.ts` — Expected: FAIL (module not found)

- [ ] **Step 3: Implement src/book.ts**

```typescript
import type { BookLevel, TierFill } from "./types.ts";

/**
 * Walk one side of the book and compute fill amounts per depth tier.
 * - levels: asks ascending or bids descending (as returned by deepbook.ts)
 * - side "ask": buying base with quote (amountQuote = quote spent)
 * - side "bid": selling base for quote (amountQuote = quote received)
 * - capQuote: max quote notional per trade (safety cap)
 * Returns one TierFill (or null) per tier, lot-rounded down, exact level-walk pricing.
 */
export function walkTiers(
  levels: BookLevel[],
  side: "ask" | "bid",
  tiersBps: number[],
  capQuote: number,
  lotSize: number,
  minSize: number,
): (TierFill | null)[] {
  if (levels.length === 0) return tiersBps.map(() => null);
  const best = levels[0]!.price;

  return tiersBps.map((bps) => {
    const limit = side === "ask" ? best * (1 + bps / 10_000) : best * (1 - bps / 10_000);
    // 1) total base available within tier + cap
    let base = 0;
    let quoteBudget = capQuote;
    for (const lv of levels) {
      if (side === "ask" ? lv.price > limit + 1e-12 : lv.price < limit - 1e-12) break;
      const maxBaseByCap = quoteBudget / lv.price;
      const take = Math.min(lv.quantity, maxBaseByCap);
      base += take;
      quoteBudget -= take * lv.price;
      if (quoteBudget <= 1e-12) break;
    }
    // 2) round down to lot, check min
    base = Math.floor(base / lotSize + 1e-9) * lotSize;
    if (base < minSize) return null;
    // 3) exact quote by re-walking with the rounded base amount
    let remaining = base;
    let quote = 0;
    for (const lv of levels) {
      const take = Math.min(lv.quantity, remaining);
      quote += take * lv.price;
      remaining -= take;
      if (remaining <= 1e-12) break;
    }
    return { tierBps: bps, amountBase: base, amountQuote: quote };
  });
}
```

- [ ] **Step 4: Run tests** — Expected: PASS (7 tests)

- [ ] **Step 5: Commit**

```bash
git add src/book.ts src/__tests__/book.test.ts
git commit -m "feat: orderbook depth-tier walk with lot rounding and quote cap"
```

---

### Task 4: Quote cache (pure logic, injected clock)

**Files:**
- Create: `src/quoteCache.ts`
- Test: `src/__tests__/quoteCache.test.ts`

Cache key = `pair.poolKey + ":" + direction`. Stores latest `CachedQuote[]` (multiple amounts). Lookup finds freshest quote, linearly scales `amountOut` to the requested `amountIn` (price-impact approximation), and reports the freshness band.

- [ ] **Step 1: Write failing tests** `src/__tests__/quoteCache.test.ts`

```typescript
import { describe, expect, test } from "bun:test";
import { QuoteCache } from "../quoteCache.ts";

const q = (amountIn: bigint, amountOut: bigint, quotedAt: number) =>
  ({ provider: "cetus", amountIn, amountOut, meta: {}, quotedAt });

describe("QuoteCache", () => {
  test("exact-amount fresh quote -> band fire", () => {
    const c = new QuoteCache({ fireTtlMs: 3000, detectTtlMs: 5000 });
    c.put("SUI_USDC:buyOnDeepBook", [q(100n, 360n, 1000)]);
    const r = c.lookup("SUI_USDC:buyOnDeepBook", 100n, 2000);
    expect(r?.band).toBe("fire");
    expect(r?.estAmountOut).toBe(360n);
  });
  test("scales amountOut linearly for different amountIn", () => {
    const c = new QuoteCache({ fireTtlMs: 3000, detectTtlMs: 5000 });
    c.put("k", [q(100n, 360n, 0)]);
    const r = c.lookup("k", 50n, 1000);
    expect(r?.estAmountOut).toBe(180n);
    expect(r?.scaled).toBe(true);
  });
  test("band detect between fire and detect TTL", () => {
    const c = new QuoteCache({ fireTtlMs: 3000, detectTtlMs: 5000 });
    c.put("k", [q(100n, 360n, 0)]);
    expect(c.lookup("k", 100n, 4000)?.band).toBe("detect");
  });
  test("expired -> null", () => {
    const c = new QuoteCache({ fireTtlMs: 3000, detectTtlMs: 5000 });
    c.put("k", [q(100n, 360n, 0)]);
    expect(c.lookup("k", 100n, 6000)).toBeNull();
  });
  test("picks nearest amountIn among entries", () => {
    const c = new QuoteCache({ fireTtlMs: 3000, detectTtlMs: 5000 });
    c.put("k", [q(100n, 360n, 0), q(1000n, 3500n, 0)]);
    const r = c.lookup("k", 900n, 1000);
    expect(r?.estAmountOut).toBe(3150n); // scaled from the 1000 entry
  });
});
```

- [ ] **Step 2: Run to verify FAIL**

- [ ] **Step 3: Implement src/quoteCache.ts**

```typescript
import type { CachedQuote } from "./types.ts";

export interface CacheHit {
  quote: CachedQuote;
  estAmountOut: bigint;
  scaled: boolean;          // true if amountIn differs from the cached entry
  band: "fire" | "detect";
}

export class QuoteCache {
  #entries = new Map<string, CachedQuote[]>();
  #fireTtlMs: number;
  #detectTtlMs: number;

  constructor(opts: { fireTtlMs: number; detectTtlMs: number }) {
    this.#fireTtlMs = opts.fireTtlMs;
    this.#detectTtlMs = opts.detectTtlMs;
  }

  put(key: string, quotes: CachedQuote[]): void {
    this.#entries.set(key, quotes);
  }

  lookup(key: string, amountIn: bigint, now: number): CacheHit | null {
    const list = (this.#entries.get(key) ?? []).filter(
      (e) => now - e.quotedAt <= this.#detectTtlMs,
    );
    if (list.length === 0) return null;
    // nearest amountIn (ratio distance)
    let bestEntry = list[0]!;
    let bestDist = Infinity;
    for (const e of list) {
      const d = Math.abs(Math.log(Number(amountIn) / Number(e.amountIn)));
      if (d < bestDist) { bestDist = d; bestEntry = e; }
    }
    const scaled = bestEntry.amountIn !== amountIn;
    const estAmountOut = scaled
      ? (bestEntry.amountOut * amountIn) / bestEntry.amountIn
      : bestEntry.amountOut;
    const age = now - bestEntry.quotedAt;
    return {
      quote: bestEntry,
      estAmountOut,
      scaled,
      band: age <= this.#fireTtlMs ? "fire" : "detect",
    };
  }
}
```

- [ ] **Step 4: Run tests** — Expected: PASS (5 tests)

- [ ] **Step 5: Commit**

```bash
git add src/quoteCache.ts src/__tests__/quoteCache.test.ts
git commit -m "feat: quote cache with two-band TTL and linear scaling"
```

---

### Task 5: Profit math + opportunity selection (pure)

**Files:**
- Create: `src/profit.ts`
- Test: `src/__tests__/profit.test.ts`

For each (tier, direction): net profit in quote units.
- `buyOnDeepBook`: spend `fill.amountQuote` on DeepBook asks → get `fill.amountBase`; agg sells base → `aggOutQuote`. `net = aggOutQuote − fill.amountQuote − deepFeeQuote − gasQuote`.
- `sellOnDeepBook`: agg buys base with `aggInQuote` (= cached quote amountIn) → DeepBook bids give `fill.amountQuote`. `net = fill.amountQuote − aggInQuote − deepFeeQuote − gasQuote`.

- [ ] **Step 1: Write failing tests** `src/__tests__/profit.test.ts`

```typescript
import { describe, expect, test } from "bun:test";
import { netProfitQuote, pickBest } from "../profit.ts";

describe("netProfitQuote", () => {
  test("buyOnDeepBook profitable", () => {
    // buy 100 base for 100 quote on DB, agg sells 100 base for 101.5 quote
    const net = netProfitQuote("buyOnDeepBook", { bookQuote: 100, aggQuote: 101.5, deepFeeQuote: 0.2, gasQuote: 0.1 });
    expect(net).toBeCloseTo(1.2, 9);
  });
  test("sellOnDeepBook profitable", () => {
    // agg buys base for 100 quote, DB bids pay 101
    const net = netProfitQuote("sellOnDeepBook", { bookQuote: 101, aggQuote: 100, deepFeeQuote: 0.2, gasQuote: 0.1 });
    expect(net).toBeCloseTo(0.7, 9);
  });
});

describe("pickBest", () => {
  test("returns highest net candidate above threshold", () => {
    const best = pickBest([
      { net: 0.5, id: "a" }, { net: 1.5, id: "b" }, { net: -2, id: "c" },
    ], 0);
    expect((best as any).id).toBe("b");
  });
  test("returns null when all below threshold", () => {
    expect(pickBest([{ net: -0.1 }], 0)).toBeNull();
  });
});
```

- [ ] **Step 2: Run to verify FAIL**

- [ ] **Step 3: Implement src/profit.ts**

```typescript
import type { Direction } from "./types.ts";

export function netProfitQuote(
  direction: Direction,
  x: { bookQuote: number; aggQuote: number; deepFeeQuote: number; gasQuote: number },
): number {
  const gross = direction === "buyOnDeepBook"
    ? x.aggQuote - x.bookQuote
    : x.bookQuote - x.aggQuote;
  return gross - x.deepFeeQuote - x.gasQuote;
}

export function pickBest<T extends { net: number }>(candidates: T[], minNet: number): T | null {
  let best: T | null = null;
  for (const c of candidates) {
    if (c.net > minNet && (!best || c.net > best.net)) best = c;
  }
  return best;
}
```

- [ ] **Step 4: Run tests** — Expected: PASS (4 tests)

- [ ] **Step 5: Commit**

```bash
git add src/profit.ts src/__tests__/profit.test.ts
git commit -m "feat: net profit calculation and best-candidate selection"
```

---

### Task 6: Guards — pair lock + revert cooldown (pure)

**Files:**
- Create: `src/guards.ts`
- Test: `src/__tests__/guards.test.ts`

- [ ] **Step 1: Write failing tests** `src/__tests__/guards.test.ts`

```typescript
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
```

- [ ] **Step 2: Run to verify FAIL**

- [ ] **Step 3: Implement src/guards.ts**

```typescript
export class PairGuard {
  #locked = new Set<string>();
  #reverts = new Map<string, number>();
  #cooldownUntil = new Map<string, number>();
  #maxReverts: number;
  #cooldownMs: number;

  constructor(opts: { maxReverts: number; cooldownMs: number }) {
    this.#maxReverts = opts.maxReverts;
    this.#cooldownMs = opts.cooldownMs;
  }

  tryAcquire(pair: string, now: number): boolean {
    if (this.#locked.has(pair)) return false;
    if ((this.#cooldownUntil.get(pair) ?? 0) > now) return false;
    this.#locked.add(pair);
    return true;
  }
  release(pair: string): void { this.#locked.delete(pair); }

  onRevert(pair: string, now: number): void {
    const n = (this.#reverts.get(pair) ?? 0) + 1;
    this.#reverts.set(pair, n);
    if (n >= this.#maxReverts) {
      this.#cooldownUntil.set(pair, now + this.#cooldownMs);
      this.#reverts.set(pair, 0);
    }
  }
  onSuccess(pair: string): void { this.#reverts.set(pair, 0); }
}
```

- [ ] **Step 4: Run tests** — Expected: PASS (2 tests)

- [ ] **Step 5: Commit**

```bash
git add src/guards.ts src/__tests__/guards.test.ts
git commit -m "feat: pair lock and revert cooldown guard"
```

---

### Task 7: DeepBook wrapper

**Files:**
- Create: `src/deepbook.ts`, `scripts/smoke-book.ts`

Thin I/O wrapper — no unit tests (pure logic lives in book.ts); verified by smoke script against mainnet.

- [ ] **Step 1: Implement src/deepbook.ts**

```typescript
import { SuiClient } from "@mysten/sui/client";
import { DeepBookClient } from "@mysten/deepbook-v3";
import type { Transaction, TransactionObjectArgument } from "@mysten/sui/transactions";
import type { Book, PairConfig } from "./types.ts";
import { SETTINGS } from "./config.ts";

export class DeepBook {
  readonly client: SuiClient;
  readonly db: DeepBookClient;
  readonly address: string;
  #whitelisted = new Map<string, boolean>();
  // deepRequired per 1 base unit, refreshed slowly; scaled linearly by callers
  #deepPerBase = new Map<string, { value: number; at: number }>();

  constructor(address: string) {
    this.client = new SuiClient({ url: SETTINGS.rpcUrl });
    this.address = address;
    this.db = new DeepBookClient({ client: this.client, address, env: "mainnet" });
  }

  async fetchBook(pair: PairConfig, ticks = 20): Promise<Book> {
    const r = await this.db.getLevel2TicksFromMid(pair.poolKey, ticks);
    const toLevels = (prices: number[], qtys: number[]) =>
      prices.map((p, i) => ({ price: p, quantity: qtys[i]! }));
    return {
      pair: pair.poolKey,
      bids: toLevels(r.bid_prices, r.bid_quantities),   // descending from mid
      asks: toLevels(r.ask_prices, r.ask_quantities),   // ascending from mid
      fetchedAt: Date.now(),
    };
  }

  async isWhitelisted(poolKey: string): Promise<boolean> {
    if (!this.#whitelisted.has(poolKey)) {
      this.#whitelisted.set(poolKey, await this.db.whitelisted(poolKey));
    }
    return this.#whitelisted.get(poolKey)!;
  }

  /** DEEP needed per 1 base unit traded (cached SETTINGS.deepRequiredRefreshMs). */
  async deepPerBase(pair: PairConfig, probeBase: number): Promise<number> {
    const hit = this.#deepPerBase.get(pair.poolKey);
    if (hit && Date.now() - hit.at < SETTINGS.deepRequiredRefreshMs) return hit.value;
    if (await this.isWhitelisted(pair.poolKey)) {
      this.#deepPerBase.set(pair.poolKey, { value: 0, at: Date.now() });
      return 0;
    }
    const q = await this.db.getQuoteQuantityOut(pair.poolKey, probeBase);
    const perBase = q.deepRequired / probeBase;
    this.#deepPerBase.set(pair.poolKey, { value: perBase, at: Date.now() });
    return perBase;
  }

  // --- PTB leg builders (thin passthrough, human-unit amounts) ---

  borrowQuote(fundingPoolKey: string, side: "base" | "quote", amount: number) {
    return side === "base"
      ? this.db.flashLoans.borrowBaseAsset(fundingPoolKey, amount)
      : this.db.flashLoans.borrowQuoteAsset(fundingPoolKey, amount);
  }
  returnQuote(
    fundingPoolKey: string, side: "base" | "quote", amount: number,
    coin: TransactionObjectArgument, loan: TransactionObjectArgument,
  ) {
    return side === "base"
      ? this.db.flashLoans.returnBaseAsset(fundingPoolKey, amount, coin, loan)
      : this.db.flashLoans.returnQuoteAsset(fundingPoolKey, amount, coin, loan);
  }

  swapQuoteForBase(p: { poolKey: string; amount: number; minOut: number; quoteCoin: TransactionObjectArgument; deepCoin?: TransactionObjectArgument; deepAmount?: number }) {
    return this.db.deepBook.swapExactQuoteForBase({
      poolKey: p.poolKey, amount: p.amount, minOut: p.minOut,
      deepAmount: p.deepAmount ?? 0, quoteCoin: p.quoteCoin, deepCoin: p.deepCoin,
    });
  }
  swapBaseForQuote(p: { poolKey: string; amount: number; minOut: number; baseCoin: TransactionObjectArgument; deepCoin?: TransactionObjectArgument; deepAmount?: number }) {
    return this.db.deepBook.swapExactBaseForQuote({
      poolKey: p.poolKey, amount: p.amount, minOut: p.minOut,
      deepAmount: p.deepAmount ?? 0, baseCoin: p.baseCoin, deepCoin: p.deepCoin,
    });
  }
}
```

- [ ] **Step 2: Write scripts/smoke-book.ts**

```typescript
import { DeepBook } from "../src/deepbook.ts";
import { PAIRS } from "../src/config.ts";

const db = new DeepBook("0x0000000000000000000000000000000000000000000000000000000000000000");
for (const pair of PAIRS) {
  const book = await db.fetchBook(pair, 5);
  const wl = await db.isWhitelisted(pair.poolKey);
  console.log(
    pair.poolKey.padEnd(10),
    `bid ${book.bids[0]?.price} ask ${book.asks[0]?.price}`,
    `levels ${book.bids.length}/${book.asks.length}`,
    wl ? "whitelisted" : "DEEP-fee",
  );
}
```

- [ ] **Step 3: Run smoke**

Run: `bun run scripts/smoke-book.ts`
Expected: 8 lines, sane bid<ask prices, whitelisted flags printed (expect DEEP_*, SUI_USDC whitelisted). If `getLevel2TicksFromMid` errors for a pool, investigate before continuing.

- [ ] **Step 4: Commit**

```bash
git add src/deepbook.ts scripts/smoke-book.ts
git commit -m "feat: deepbook wrapper - book fetch, fee info, ptb leg builders"
```

---

### Task 8: Aggregator wrapper (MetaAg)

**Files:**
- Create: `src/aggregator.ts`, `scripts/smoke-quote.ts`

- [ ] **Step 1: Implement src/aggregator.ts**

```typescript
import { MetaAg, EProvider } from "@7kprotocol/sdk-ts";
import { Protocol } from "@flowx-finance/sdk";
import { getProvidersExcluding } from "@cetusprotocol/aggregator-sdk";
import type { Transaction, TransactionObjectArgument } from "@mysten/sui/transactions";
import type { CachedQuote } from "./types.ts";
import { SETTINGS } from "./config.ts";

// bluefin7k uses an allowlist; exclude deepbook_v3 (and bluefinx RFQ which can't compose)
const B7K_SOURCES = [
  "suiswap","turbos","cetus","bluemove","kriya","kriya_v3","aftermath",
  "flowx","flowx_v3","bluefin","springsui","obric","stsui","steamm",
  "steamm_oracle_quoter","steamm_oracle_quoter_v2","magma","haedal_pmm",
  "momentum","fullsail","cetus_dlmm","ferra_dlmm","ferra_clmm",
] as const;

export class Aggregator {
  #meta: MetaAg;

  constructor() {
    this.#meta = new MetaAg({
      fullnodeUrl: SETTINGS.rpcUrl,
      slippageBps: SETTINGS.slippageBps,
      providers: {
        [EProvider.BLUEFIN7K]: { sources: [...B7K_SOURCES] as any },
        [EProvider.CETUS]: { sources: getProvidersExcluding(["DEEPBOOKV3"]) },
        [EProvider.FLOWX]: { excludeSources: [Protocol.DEEPBOOK_V3, Protocol.DEEPBOOK] },
      },
    });
  }

  /** Quote all 3 providers, return best (max amountOut) as CachedQuote, or null. */
  async quoteBest(coinTypeIn: string, coinTypeOut: string, amountIn: bigint): Promise<CachedQuote | null> {
    const quotes = await this.#meta.quote({
      coinTypeIn, coinTypeOut, amountIn: amountIn.toString(),
      timeout: SETTINGS.aggTimeoutMs,
    });
    let best: CachedQuote | null = null;
    for (const q of quotes) {
      const out = BigInt(q.amountOut);
      if (!best || out > best.amountOut) {
        best = { provider: q.provider, amountIn: BigInt(q.amountIn), amountOut: out, meta: q, quotedAt: Date.now() };
      }
    }
    return best;
  }

  /**
   * Compose the swap into tx. coinIn MUST hold exactly quote.amountIn (split beforehand).
   * Returns the coin-out TransactionObjectArgument (must be consumed by caller).
   */
  buildLeg(tx: Transaction, signer: string, cached: CachedQuote, coinIn: TransactionObjectArgument): Promise<TransactionObjectArgument> {
    return this.#meta.swap({ quote: cached.meta as any, signer, tx, coinIn }, SETTINGS.slippageBps);
  }
}
```

- [ ] **Step 2: Write scripts/smoke-quote.ts**

```typescript
import { Aggregator } from "../src/aggregator.ts";
import { TOKENS } from "../src/config.ts";

const agg = new Aggregator();
const amountIn = 100_000_000_000n; // 100 SUI
const q = await agg.quoteBest(TOKENS.SUI.type, TOKENS.USDC.type, amountIn);
if (!q) throw new Error("no quote");
console.log(`best provider=${q.provider} 100 SUI -> ${Number(q.amountOut) / 1e6} USDC`);
const q2 = await agg.quoteBest(TOKENS.USDC.type, TOKENS.WAL.type, 100_000_000n);
console.log(`100 USDC -> ${q2 ? Number(q2.amountOut) / 1e9 : "?"} WAL via ${q2?.provider}`);
```

- [ ] **Step 3: Run smoke**

Run: `bun run scripts/smoke-quote.ts`
Expected: two lines with plausible market prices (check vs current SUI price). If a provider errors, MetaAg should still return the others — log and continue. If TS type friction on `sources` lists, cast as shown; do NOT spend time fighting SDK types.

- [ ] **Step 4: Commit**

```bash
git add src/aggregator.ts scripts/smoke-quote.ts
git commit -m "feat: MetaAg aggregator wrapper with deepbook excluded from routing"
```

---

### Task 9: Executor — PTB assembly + profit guard

**Files:**
- Create: `src/executor.ts`, `scripts/smoke-arb.ts`
- Test: `src/__tests__/executor.test.ts` (pure helpers only)

PTB layout (funding asset = pair's quote token):

```
borrow funding F from flashloan pool (≠ trade pool)
[non-whitelisted pool] split deepCostQuote from F -> swapQuoteForBase on DEEP_USDC|DEEP_SUI -> deepCoin
direction buyOnDeepBook:
  split exact fill.amountQuote from F -> tradeIn  // borrowed holds 0.1% buffer remainder
  swapQuoteForBase(tradePool, quoteCoin=tradeIn, minOut=fill.amountBase, deepCoin?)
    -> [baseOut, quoteLeft, deepLeft]
  split exact aggQuote.amountIn from baseOut -> aggIn   // aborts if book moved
  aggregator.buildLeg(tx, aggIn) -> quoteFromAgg
  merge quoteFromAgg + quoteLeft + borrowed  // buffer remainder returns to repay, PnL-neutral
direction sellOnDeepBook:
  split exact aggQuote.amountIn from F -> aggIn
  aggregator.buildLeg(tx, aggIn) -> baseFromAgg
  swapBaseForQuote(tradePool, baseCoin=baseFromAgg, minOut=0, deepCoin?)
    -> [baseLeft, quoteOut, deepLeft]
  merge quoteOut + F_rest (transfer baseLeft, deepLeft dust to wallet)
repay: leftover = returnQuote(fundingPool, F, mergedQuote, loan)
guard: [guardCoin] = tx.splitCoins(leftover, [minProfitRaw])  // ABORTS if profit too low
transfer [guardCoin, leftover] to wallet
```

Borrow amount `F` = `fill.amountQuote + deepCostQuote` (buyOnDeepBook) or `aggIn + deepCostQuote` (sellOnDeepBook), rounded up slightly (+0.1%) for safety; minProfit = `expectedProfitQuote * profitGuardRatio`.

- [ ] **Step 1: Write failing test for pure helpers** `src/__tests__/executor.test.ts`

```typescript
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
```

- [ ] **Step 2: Run to verify FAIL**

- [ ] **Step 3: Implement src/executor.ts**

```typescript
import { Transaction } from "@mysten/sui/transactions";
import type { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import type { DeepBook } from "./deepbook.ts";
import type { Aggregator } from "./aggregator.ts";
import type { Opportunity } from "./types.ts";
import { FLASHLOAN_POOLS, SETTINGS, toRaw } from "./config.ts";

export function pickFlashloanPool(fundingSymbol: string, tradePoolKey: string) {
  const prefs = FLASHLOAN_POOLS[fundingSymbol];
  if (!prefs) throw new Error(`no flashloan pool for ${fundingSymbol}`);
  const pick = prefs.find((p) => p.poolKey !== tradePoolKey);
  if (!pick) throw new Error(`no alternate flashloan pool for ${fundingSymbol} vs ${tradePoolKey}`);
  return pick;
}

export function computeBorrow(tradeQuote: number, deepCostQuote: number): number {
  return (tradeQuote + deepCostQuote) * 1.001;
}

export class Executor {
  constructor(
    private deepbook: DeepBook,
    private agg: Aggregator,
    private keypair: Ed25519Keypair | null, // null in DRY_RUN
    private address: string,
  ) {}

  async buildTx(op: Opportunity): Promise<Transaction> {
    const tx = new Transaction();
    tx.setSender(this.address);
    tx.setGasBudget(toRaw(SETTINGS.gasBudgetSui, 9));

    const pair = op.pair;
    const funding = pair.quote;
    const fl = pickFlashloanPool(funding.symbol, pair.poolKey);
    const tradeQuote = op.direction === "buyOnDeepBook"
      ? op.fill.amountQuote
      : Number(op.aggQuote.amountIn) / 10 ** funding.decimals;
    const borrow = computeBorrow(tradeQuote, op.deepFeeQuote);

    const [borrowed, loan] = tx.add(this.deepbook.borrowQuote(fl.poolKey, fl.side, borrow));

    // optional DEEP fee leg
    let deepCoin: any = undefined;
    if (op.deepFeeQuote > 0) {
      const deepPoolKey = funding.symbol === "USDC" ? "DEEP_USDC" : "DEEP_SUI";
      const [deepCost] = tx.splitCoins(borrowed, [toRaw(op.deepFeeQuote, funding.decimals)]);
      const [deepOut, qLeft, dLeft] = tx.add(this.deepbook.swapQuoteForBase({
        poolKey: deepPoolKey, amount: op.deepFeeQuote, minOut: 0, quoteCoin: deepCost,
      }));
      deepCoin = deepOut;
      tx.transferObjects([qLeft, dLeft], this.address);
    }

    let repayCoin: any;
    const dust: any[] = [];

    if (op.direction === "buyOnDeepBook") {
      const [baseOut, quoteLeft, deepLeft] = tx.add(this.deepbook.swapQuoteForBase({
        poolKey: pair.poolKey, amount: op.fill.amountQuote,
        minOut: op.fill.amountBase, quoteCoin: borrowed, deepCoin,
      }));
      const [aggIn] = tx.splitCoins(baseOut, [op.aggQuote.amountIn]); // aborts if book moved
      const quoteFromAgg = await this.agg.buildLeg(tx, this.address, op.aggQuote, aggIn);
      tx.mergeCoins(quoteFromAgg, [quoteLeft]);
      repayCoin = quoteFromAgg;
      dust.push(baseOut, deepLeft);
    } else {
      const [aggIn] = tx.splitCoins(borrowed, [op.aggQuote.amountIn]);
      const baseFromAgg = await this.agg.buildLeg(tx, this.address, op.aggQuote, aggIn);
      const [baseLeft, quoteOut, deepLeft] = tx.add(this.deepbook.swapBaseForQuote({
        poolKey: pair.poolKey, amount: op.fill.amountBase,
        minOut: 0, baseCoin: baseFromAgg, deepCoin,
      }));
      tx.mergeCoins(quoteOut, [borrowed]); // borrowed still holds remainder after split
      repayCoin = quoteOut;
      dust.push(baseLeft, deepLeft);
    }

    const leftover = tx.add(this.deepbook.returnQuote(fl.poolKey, fl.side, borrow, repayCoin, loan));
    // on-chain profit guard: abort unless >= guard amount remains
    const minProfitRaw = toRaw(
      Math.max(op.expectedProfitQuote * SETTINGS.profitGuardRatio, 0),
      funding.decimals,
    );
    const [guard] = tx.splitCoins(leftover, [minProfitRaw]);
    tx.transferObjects([guard, leftover, ...dust], this.address);
    return tx;
  }

  /** Returns "success" | "revert" | "error". DRY_RUN -> devInspect. */
  async execute(op: Opportunity): Promise<{ status: "success" | "revert" | "error"; detail: string }> {
    try {
      const tx = await this.buildTx(op);
      if (SETTINGS.dryRun || !this.keypair) {
        const r = await this.deepbook.client.devInspectTransactionBlock({
          sender: this.address, transactionBlock: tx as any,
        });
        const ok = r.effects.status.status === "success";
        return { status: ok ? "success" : "revert", detail: `DRY ${r.effects.status.error ?? "ok"}` };
      }
      const r = await this.deepbook.client.signAndExecuteTransaction({
        signer: this.keypair, transaction: tx,
        options: { showEffects: true, showBalanceChanges: true },
      });
      const ok = r.effects?.status.status === "success";
      return { status: ok ? "success" : "revert", detail: `${r.digest} ${r.effects?.status.error ?? ""}` };
    } catch (e) {
      return { status: "error", detail: String(e) };
    }
  }
}
```

- [ ] **Step 4: Run unit tests** — `bun test src/__tests__/executor.test.ts` — Expected: PASS

- [ ] **Step 5: Write scripts/smoke-arb.ts** — build + devInspect a real (probably unprofitable) arb tx with guard 0

```typescript
// Builds a real arb PTB (direction buyOnDeepBook) sized at tier-0.
// Pass criterion: all legs execute; a revert at the repay split
// (InsufficientCoinBalance in the final commands) is EXPECTED for a
// no-edge roundtrip — fees make repay impossible without a real arb
// edge; only build-time errors or aborts before the repay (other than
// book-move aborts in the trade leg) indicate composition bugs.
import { DeepBook } from "../src/deepbook.ts";
import { Aggregator } from "../src/aggregator.ts";
import { Executor } from "../src/executor.ts";
import { walkTiers } from "../src/book.ts";
import { PAIRS, toRaw } from "../src/config.ts";

const ADDRESS = process.env.SMOKE_ADDRESS ?? "0x7777777777777777777777777777777777777777777777777777777777777777";
const pair = PAIRS.find((p) => p.poolKey === "SUI_USDC")!;
const db = new DeepBook(ADDRESS);
const agg = new Aggregator(db.client);
const ex = new Executor(db, agg, null, ADDRESS);

const book = await db.fetchBook(pair);
const [fill] = walkTiers(book.asks, "ask", [0], 1000, pair.lotSizeBase, pair.minSizeBase);
if (!fill) throw new Error("empty book tier");
const aggQuote = await agg.quoteBest(pair.base.type, pair.quote.type, toRaw(fill.amountBase, pair.base.decimals));
if (!aggQuote) throw new Error("no agg quote");

const result = await ex.execute({
  pair, direction: "buyOnDeepBook", fill, aggQuote,
  expectedProfitQuote: 0, deepFeeQuote: 0, detectedAt: Date.now(),
});
console.log(result);
```

- [ ] **Step 6: Run smoke**

Run: `bun run scripts/smoke-arb.ts` (no SMOKE_ADDRESS needed; defaults to a syntactically-valid non-system address).
Pass criterion: all legs execute; a revert at the repay split (InsufficientCoinBalance in the final commands) is EXPECTED for a no-edge roundtrip — fees make repay impossible without a real arb edge; only build-time errors or aborts before the repay (other than book-move aborts in the trade leg) indicate composition bugs. Also run with `SMOKE_POOL=DEEP_USDC` to exercise the DEEP fee leg path.

- [ ] **Step 7: Commit**

```bash
git add src/executor.ts src/__tests__/executor.test.ts scripts/smoke-arb.ts
git commit -m "feat: executor - flashloan arb PTB with on-chain profit guard"
```

---

### Task 10: Detector

**Files:**
- Create: `src/detector.ts`
- Test: `src/__tests__/detector.test.ts`

Pure orchestration given injected book + cache + prices; single async entry `checkPair`.

- [ ] **Step 1: Write failing test** `src/__tests__/detector.test.ts`

```typescript
import { describe, expect, test } from "bun:test";
import { findOpportunity } from "../detector.ts";
import { QuoteCache } from "../quoteCache.ts";
import { PAIRS } from "../config.ts";
import type { Book } from "../types.ts";

const pair = PAIRS.find((p) => p.poolKey === "SUI_USDC")!;
// DeepBook asks at 1.00, market (agg) pays 1.02 per base -> buyOnDeepBook profitable
const book: Book = {
  pair: "SUI_USDC", fetchedAt: 0,
  asks: [{ price: 1.0, quantity: 100 }],
  bids: [{ price: 0.99, quantity: 100 }],
};

test("detects buyOnDeepBook when agg pays more than book ask", () => {
  const cache = new QuoteCache({ fireTtlMs: 3000, detectTtlMs: 5000 });
  // selling 100 base (1e9 raw each) yields 102 USDC (1e6 raw each)
  cache.put("SUI_USDC:buyOnDeepBook", [{
    provider: "cetus", amountIn: 100_000_000_000n, amountOut: 102_000_000n, meta: {}, quotedAt: 0,
  }]);
  const op = findOpportunity(pair, book, cache, {
    now: 1000, gasQuote: 0.1, deepPerBase: 0, deepPriceQuote: 0,
    capQuote: 10_000, tiersBps: [0], minNetProfit: 0,
  });
  expect(op).not.toBeNull();
  expect(op!.direction).toBe("buyOnDeepBook");
  expect(op!.net).toBeCloseTo(1.9, 6); // 102 - 100 - 0.1 gas (fire threshold uses this)
  // expectedProfitQuote EXCLUDES gas (gas is paid from the gas coin, not from the
  // arb leftover) — it is the on-chain guard baseline: leftover >= this * guardRatio
  expect(op!.expectedProfitQuote).toBeCloseTo(2.0, 6); // 102 - 100
});

test("detects sellOnDeepBook; exact-size cached quote is NOT scaled", () => {
  // DeepBook bids pay 1.05; agg sells 100 USDC -> 100 SUI (price 1.0)
  const book2: Book = {
    pair: "SUI_USDC", fetchedAt: 0,
    asks: [{ price: 1.10, quantity: 100 }],
    bids: [{ price: 1.05, quantity: 100 }],
  };
  const cache = new QuoteCache({ fireTtlMs: 3000, detectTtlMs: 5000 });
  cache.put("SUI_USDC:sellOnDeepBook", [{
    provider: "cetus", amountIn: 100_000_000n /*100 USDC*/, amountOut: 100_000_000_000n /*100 SUI*/, meta: {}, quotedAt: 0,
  }]);
  const op = findOpportunity(pair, book2, cache, {
    now: 1000, gasQuote: 0.1, deepPerBase: 0, deepPriceQuote: 0,
    capQuote: 10_000, tiersBps: [0], minNetProfit: 0,
  });
  expect(op).not.toBeNull();
  expect(op!.direction).toBe("sellOnDeepBook");
  expect(op!.net).toBeCloseTo(105 - 100 - 0.1, 6);
  expect(op!.desiredAggIn).toBe(100_000_000n);
  // cached entry amountIn matches desiredAggIn -> not scaled, fires without re-quote
  expect(op!.scaled).toBe(false);
});

test("returns null when spread below costs", () => {
  const cache = new QuoteCache({ fireTtlMs: 3000, detectTtlMs: 5000 });
  cache.put("SUI_USDC:buyOnDeepBook", [{
    provider: "cetus", amountIn: 100_000_000_000n, amountOut: 100_000_000n, meta: {}, quotedAt: 0,
  }]);
  const op = findOpportunity(pair, book, cache, {
    now: 1000, gasQuote: 0.1, deepPerBase: 0, deepPriceQuote: 0,
    capQuote: 10_000, tiersBps: [0], minNetProfit: 0,
  });
  expect(op).toBeNull();
});
```

- [ ] **Step 2: Run to verify FAIL**

- [ ] **Step 3: Implement src/detector.ts**

```typescript
import { walkTiers } from "./book.ts";
import { netProfitQuote, pickBest } from "./profit.ts";
import { toRaw, toHuman } from "./config.ts";
import type { QuoteCache } from "./quoteCache.ts";
import type { Book, Direction, Opportunity, PairConfig } from "./types.ts";

export interface DetectorCtx {
  now: number;
  gasQuote: number;        // gas in quote-token human units
  deepPerBase: number;     // DEEP per base unit traded (0 if whitelisted)
  deepPriceQuote: number;  // DEEP price in quote token
  capQuote: number;
  tiersBps: number[];
  minNetProfit: number;
}

export interface DetectedOpportunity extends Opportunity {
  net: number;
  cacheBand: "fire" | "detect";
  scaled: boolean;        // cached quote was for a different amount than desired
  desiredAggIn: bigint;   // exact raw amountIn the agg leg should be quoted/built at
}

export function findOpportunity(
  pair: PairConfig, book: Book, cache: QuoteCache, ctx: DetectorCtx,
): DetectedOpportunity | null {
  const candidates: DetectedOpportunity[] = [];

  for (const direction of ["buyOnDeepBook", "sellOnDeepBook"] as Direction[]) {
    const side = direction === "buyOnDeepBook" ? "ask" : "bid";
    const levels = side === "ask" ? book.asks : book.bids;
    const fills = walkTiers(levels, side, ctx.tiersBps, ctx.capQuote, pair.lotSizeBase, pair.minSizeBase);

    for (const fill of fills) {
      if (!fill) continue;
      const baseRaw = toRaw(fill.amountBase, pair.base.decimals);
      // buyOnDeepBook: agg leg sells base->quote; sellOnDeepBook: agg buys quote->base.
      // For sellOnDeepBook the agg input is quote; estimate from cached quote->base quotes.
      const key = `${pair.poolKey}:${direction}`;
      const hit = direction === "buyOnDeepBook"
        ? cache.lookup(key, baseRaw, ctx.now)
        : cache.lookup(key, toRaw(fill.amountQuote, pair.quote.decimals), ctx.now);
      if (!hit) continue;

      const deepFeeQuote = fill.amountBase * ctx.deepPerBase * ctx.deepPriceQuote * 1.05;
      let net: number;
      let desiredAggIn: bigint;
      if (direction === "buyOnDeepBook") {
        desiredAggIn = baseRaw;
        const aggOutQuote = toHuman(hit.estAmountOut, pair.quote.decimals);
        net = netProfitQuote(direction, { bookQuote: fill.amountQuote, aggQuote: aggOutQuote, deepFeeQuote, gasQuote: ctx.gasQuote });
      } else {
        // cached entry: quote->base. Need agg base out >= fill.amountBase.
        // Estimated quote needed = amountIn scaled so estOut == fill.amountBase.
        const estBaseOut = toHuman(hit.estAmountOut, pair.base.decimals);
        if (estBaseOut <= 0) continue;
        const quoteNeeded = (toHuman(hit.quote.amountIn, pair.quote.decimals) * fill.amountBase) / toHuman(hit.quote.amountOut, pair.base.decimals);
        desiredAggIn = toRaw(quoteNeeded, pair.quote.decimals);
        net = netProfitQuote(direction, { bookQuote: fill.amountQuote, aggQuote: quoteNeeded, deepFeeQuote, gasQuote: ctx.gasQuote });
      }
      // scaled = cached entry's size differs from the desired agg input by >0.1%
      // (relative tolerance, NOT exact bigint equality: desiredAggIn goes through
      // float ratio math for sellOnDeepBook and can be off by a few raw units;
      // and the sell-direction cache LOOKUP key amount is fill.amountQuote, which
      // legitimately differs from desiredAggIn, so hit.scaled must not be used here)
      const relDiff = Math.abs(Number(hit.quote.amountIn - desiredAggIn)) / Math.max(Number(desiredAggIn), 1);
      candidates.push({
        pair, direction, fill, aggQuote: hit.quote, deepFeeQuote,
        expectedProfitQuote: net + ctx.gasQuote, // guard baseline excludes gas (gas paid from gas coin)
        detectedAt: ctx.now, net, cacheBand: hit.band,
        scaled: relDiff > 0.001,
        desiredAggIn,
      });
    }
  }
  return pickBest(candidates, ctx.minNetProfit);
}
```

- [ ] **Step 4: Run tests** — Expected: PASS (3 tests)

- [ ] **Step 5: Commit**

```bash
git add src/detector.ts src/__tests__/detector.test.ts
git commit -m "feat: detector - book-driven sizing vs cached agg quotes"
```

**Note for implementer:** when the chosen candidate has `cacheBand === "detect"` or `scaled === true`, the main loop (Task 12) must do ONE live re-quote at exactly `desiredAggIn` before firing (the spec's fallback path), put it in the cache, re-run `findOpportunity`, and only fire if still profitable. The executor always builds the agg leg at `aggQuote.amountIn`, so after the re-quote the entry's `amountIn === desiredAggIn` and sizing is exact.

---

### Task 11: Watcher (event trigger)

**Files:**
- Create: `src/watcher.ts`
- Test: `src/__tests__/watcher.test.ts`

Polls `queryEvents` (cursor-based, ~400ms) for swap/fill event types; maps events to watched pairs by pool id found in `parsedJson`; debounces per pair.

Event types (config; extend later): DeepBook `<pkg>::order_info::OrderFilled` (pool id field `pool_id`); Cetus `0x1eabed72c53feb3805120a081dc15963c204dc8d091542592abaf7a35689b2fb::pool::SwapEvent` (field `pool`). The DeepBook package id: import `DeepBookConfig` from the SDK or read `db.db` config — implementer: check `@mysten/deepbook-v3` exports (`mainnetPackageIds.DEEPBOOK_PACKAGE_ID` in `utils/constants`); if not exported cleanly, hardcode from https://docs.sui.io/standards/deepbookv3 and note it in config. Cetus/other DEX pool ids for our 7 tokens: resolving them is OPTIONAL for v1 — DeepBook fill events alone + 2.5s background loop satisfy the spec; add other DEX events as a config list that ships empty except DeepBook.

- [ ] **Step 1: Write failing test for pure routing/debounce** `src/__tests__/watcher.test.ts`

```typescript
import { describe, expect, test } from "bun:test";
import { EventRouter } from "../watcher.ts";

describe("EventRouter", () => {
  const router = () => new EventRouter(
    [{ eventType: "0xdb::order_info::OrderFilled", poolIdField: "pool_id" }],
    new Map([["0xpool1", "SUI_USDC"]]),
    500,
  );
  test("maps event with known pool id to pair", () => {
    const r = router();
    expect(r.route({ type: "0xdb::order_info::OrderFilled", parsedJson: { pool_id: "0xpool1" } }, 0)).toBe("SUI_USDC");
  });
  test("unknown pool -> null", () => {
    const r = router();
    expect(r.route({ type: "0xdb::order_info::OrderFilled", parsedJson: { pool_id: "0xother" } }, 0)).toBeNull();
  });
  test("debounce: second event within window -> null", () => {
    const r = router();
    expect(r.route({ type: "0xdb::order_info::OrderFilled", parsedJson: { pool_id: "0xpool1" } }, 0)).toBe("SUI_USDC");
    expect(r.route({ type: "0xdb::order_info::OrderFilled", parsedJson: { pool_id: "0xpool1" } }, 300)).toBeNull();
    expect(r.route({ type: "0xdb::order_info::OrderFilled", parsedJson: { pool_id: "0xpool1" } }, 600)).toBe("SUI_USDC");
  });
});
```

- [ ] **Step 2: Run to verify FAIL**

- [ ] **Step 3: Implement src/watcher.ts**

```typescript
import type { SuiClient } from "@mysten/sui/client";

export interface WatchedEventType { eventType: string; poolIdField: string }

export class EventRouter {
  #lastTrigger = new Map<string, number>();
  constructor(
    private eventTypes: WatchedEventType[],
    private poolToPair: Map<string, string>,
    private debounceMs: number,
  ) {}
  route(ev: { type: string; parsedJson?: any }, now: number): string | null {
    const cfg = this.eventTypes.find((t) => ev.type === t.eventType);
    if (!cfg) return null;
    const poolId = ev.parsedJson?.[cfg.poolIdField];
    const pairKey = poolId && this.poolToPair.get(poolId);
    if (!pairKey) return null;
    if (now - (this.#lastTrigger.get(pairKey) ?? 0) < this.debounceMs) return null;
    this.#lastTrigger.set(pairKey, now);
    return pairKey;
  }
}

export class Watcher {
  #cursors = new Map<string, any>();
  #running = false;
  constructor(
    private client: SuiClient,
    private router: EventRouter,
    private eventTypes: WatchedEventType[],
    private onTrigger: (pairKey: string) => void,
    private pollMs = 400,
  ) {}

  start(): void {
    this.#running = true;
    void this.#loop();
  }
  stop(): void { this.#running = false; }

  /** Seed a cursor at the NEWEST event so the ascending loop starts from "now".
   *  (cursor:null + ascending would start at genesis and crawl years of history.) */
  async #seedCursor(t: WatchedEventType): Promise<void> {
    const page = await this.client.queryEvents({
      query: { MoveEventType: t.eventType },
      order: "descending",
      limit: 1,
    });
    if (page.nextCursor) this.#cursors.set(t.eventType, page.nextCursor);
  }

  async #loop(): Promise<void> {
    while (this.#running) {
      for (const t of this.eventTypes) {
        try {
          if (!this.#cursors.has(t.eventType)) {
            await this.#seedCursor(t); // first round, or retry after a failed seed
            continue; // process events from the next round onward
          }
          const page = await this.client.queryEvents({
            query: { MoveEventType: t.eventType },
            cursor: this.#cursors.get(t.eventType),
            order: "ascending",
            limit: 50,
          });
          if (page.nextCursor) this.#cursors.set(t.eventType, page.nextCursor);
          for (const ev of page.data) {
            const pairKey = this.router.route(ev as any, Date.now());
            if (pairKey) this.onTrigger(pairKey);
          }
        } catch (e) {
          console.error(`watcher ${t.eventType}:`, e);
        }
      }
      await new Promise((r) => setTimeout(r, this.pollMs));
    }
  }
}
```

- [ ] **Step 4: Run tests** — Expected: PASS (3 tests)

- [ ] **Step 5: Commit**

```bash
git add src/watcher.ts src/__tests__/watcher.test.ts
git commit -m "feat: event watcher with cursor polling and per-pair debounce"
```

---

### Task 12: Main loop (index.ts)

**Files:**
- Modify: `src/index.ts`

Wires everything. Per pair, every `refreshMs` (staggered start so API calls spread out):
1. fetch book; 2. refresh cache quotes for both directions at tier-2 amounts (one MetaAg quote per direction); 3. run `findOpportunity`; 4. if found → fire (with live re-quote when `cacheBand==="detect"` or `scaled`). Watcher triggers jump straight to steps 1–4 for that pair. Track SUI & DEEP prices from the SUI_USDC / DEEP_USDC books (mid price) for gas/fee conversion.

- [ ] **Step 1: Implement src/index.ts**

```typescript
import { DeepBook } from "./deepbook.ts";
import { Aggregator } from "./aggregator.ts";
import { Executor } from "./executor.ts";
import { QuoteCache } from "./quoteCache.ts";
import { PairGuard } from "./guards.ts";
import { findOpportunity } from "./detector.ts";
import { EventRouter, Watcher } from "./watcher.ts";
import { walkTiers } from "./book.ts";
import { PAIRS, SETTINGS, TOKENS, getKeypair, toRaw, toHuman } from "./config.ts";
import type { Book, PairConfig } from "./types.ts";

const keypair = SETTINGS.dryRun ? null : getKeypair();
const address = keypair?.toSuiAddress()
  ?? process.env.SMOKE_ADDRESS
  ?? (() => { throw new Error("need PRIVATE_KEY or SMOKE_ADDRESS"); })();

const db = new DeepBook(address);
const agg = new Aggregator();
const executor = new Executor(db, agg, keypair, address);
const cache = new QuoteCache({ fireTtlMs: SETTINGS.quoteTtlFireMs, detectTtlMs: SETTINGS.quoteTtlDetectMs });
const guard = new PairGuard({ maxReverts: SETTINGS.cooldownAfterReverts, cooldownMs: SETTINGS.cooldownMs });

const books = new Map<string, Book>();
const stats = { checks: 0, opportunities: 0, fired: 0, success: 0, revert: 0, error: 0, profitQuote: 0 };

const midOf = (key: string) => {
  const b = books.get(key);
  return b?.bids[0] && b?.asks[0] ? (b.bids[0].price + b.asks[0].price) / 2 : 0;
};
const suiPriceUsd = () => midOf("SUI_USDC");
const deepPriceIn = (quoteSymbol: string) => quoteSymbol === "USDC" ? midOf("DEEP_USDC") : midOf("DEEP_SUI");
const gasInQuote = (quoteSymbol: string) =>
  quoteSymbol === "SUI" ? SETTINGS.gasEstimateSui : SETTINGS.gasEstimateSui * suiPriceUsd();

/** Book only — used on watcher triggers; NO HTTP quote on the critical path. */
async function refreshBookOnly(pair: PairConfig): Promise<void> {
  books.set(pair.poolKey, await db.fetchBook(pair));
}

async function refreshPair(pair: PairConfig): Promise<void> {
  await refreshBookOnly(pair);
  const book = books.get(pair.poolKey)!;
  // representative cache amounts: middle tier of each side
  const midBps = SETTINGS.depthTiersBps[Math.floor(SETTINGS.depthTiersBps.length / 2)]!;
  const cap = SETTINGS.capQuote[pair.quote.symbol as "USDC" | "SUI"];
  const [askFill] = walkTiers(book.asks, "ask", [midBps], cap, pair.lotSizeBase, pair.minSizeBase);
  const [bidFill] = walkTiers(book.bids, "bid", [midBps], cap, pair.lotSizeBase, pair.minSizeBase);
  await Promise.all([
    askFill && agg.quoteBest(pair.base.type, pair.quote.type, toRaw(askFill.amountBase, pair.base.decimals))
      .then((q) => q && cache.put(`${pair.poolKey}:buyOnDeepBook`, [q])).catch(() => {}),
    bidFill && agg.quoteBest(pair.quote.type, pair.base.type, toRaw(bidFill.amountQuote, pair.quote.decimals))
      .then((q) => q && cache.put(`${pair.poolKey}:sellOnDeepBook`, [q])).catch(() => {}),
  ]);
}

async function checkAndFire(pair: PairConfig): Promise<void> {
  stats.checks++;
  const book = books.get(pair.poolKey);
  if (!book || Date.now() - book.fetchedAt > 10_000) return;
  const deepPerBase = await db.deepPerBase(pair, Math.max(pair.minSizeBase * 10, 1)).catch(() => 0);
  const op = findOpportunity(pair, book, cache, {
    now: Date.now(),
    gasQuote: gasInQuote(pair.quote.symbol),
    deepPerBase,
    deepPriceQuote: deepPriceIn(pair.quote.symbol),
    capQuote: SETTINGS.capQuote[pair.quote.symbol as "USDC" | "SUI"],
    tiersBps: SETTINGS.depthTiersBps,
    minNetProfit: SETTINGS.minNetProfit,
  });
  if (!op) return;
  stats.opportunities++;

  if (!guard.tryAcquire(pair.poolKey, Date.now())) return;
  try {
    // Fallback (spec): live re-quote at the EXACT desired amount when the cache
    // entry is stale ("detect" band) or was scaled from a different size.
    let live = op;
    if (op.cacheBand !== "fire" || op.scaled) {
      const [inType, outType] = op.direction === "buyOnDeepBook"
        ? [pair.base.type, pair.quote.type]
        : [pair.quote.type, pair.base.type];
      const fresh = await agg.quoteBest(inType, outType, op.desiredAggIn);
      if (!fresh) return;
      cache.put(`${pair.poolKey}:${op.direction}`, [fresh]);
      const re = findOpportunity(pair, book, cache, {
        now: Date.now(), gasQuote: gasInQuote(pair.quote.symbol), deepPerBase,
        deepPriceQuote: deepPriceIn(pair.quote.symbol),
        capQuote: SETTINGS.capQuote[pair.quote.symbol as "USDC" | "SUI"],
        tiersBps: SETTINGS.depthTiersBps, minNetProfit: SETTINGS.minNetProfit,
      });
      // Note: the re-run may pick a different (direction, tier) than the candidate
      // that prompted the re-quote; the on-chain guard bounds any staleness risk.
      if (!re || re.scaled) return; // still mis-sized -> give up this round
      live = re;
    }

    stats.fired++;
    const r = await executor.execute(live);
    if (r.status === "success") {
      guard.onSuccess(pair.poolKey);
      stats.success++; stats.profitQuote += live.expectedProfitQuote;
      console.log(`[FIRE:OK] ${pair.poolKey} ${live.direction} net~${live.net.toFixed(4)} ${pair.quote.symbol} | ${r.detail}`);
    } else {
      guard.onRevert(pair.poolKey, Date.now());
      stats[r.status === "revert" ? "revert" : "error"]++;
      console.log(`[FIRE:${r.status.toUpperCase()}] ${pair.poolKey} ${live.direction} | ${r.detail}`);
    }
  } finally {
    guard.release(pair.poolKey);
  }
}

// background loops, staggered
PAIRS.forEach((pair, i) => {
  setTimeout(() => {
    const tick = async () => {
      try { await refreshPair(pair); await checkAndFire(pair); }
      catch (e) { console.error(`loop ${pair.poolKey}:`, e); }
      finally { setTimeout(tick, SETTINGS.refreshMs); }
    };
    void tick();
  }, (i * SETTINGS.refreshMs) / PAIRS.length);
});

// event watcher (DeepBook fills; package id — see Task 11 note)
const DEEPBOOK_PKG = process.env.DEEPBOOK_PKG ?? "<set after checking SDK constants>";
const watcher = new Watcher(
  db.client,
  new EventRouter(
    [{ eventType: `${DEEPBOOK_PKG}::order_info::OrderFilled`, poolIdField: "pool_id" }],
    new Map(PAIRS.map((p) => [p.poolId, p.poolKey])),
    SETTINGS.triggerDebounceMs,
  ),
  [{ eventType: `${DEEPBOOK_PKG}::order_info::OrderFilled`, poolIdField: "pool_id" }],
  (pairKey) => {
    // CRITICAL PATH (spec): book read + cache compare + fire only — no HTTP quote
    // here; the stale-cache fallback inside checkAndFire covers cold cache.
    const pair = PAIRS.find((p) => p.poolKey === pairKey)!;
    void refreshBookOnly(pair).then(() => checkAndFire(pair)).catch(() => {});
  },
);
watcher.start();

setInterval(() => {
  console.log(`[stats] ${JSON.stringify(stats)} | dryRun=${SETTINGS.dryRun}`);
}, SETTINGS.statsIntervalMs);

process.on("SIGINT", () => { watcher.stop(); console.log("bye", stats); process.exit(0); });
console.log(`deepbook-arb-bot started: ${PAIRS.length} pairs, dryRun=${SETTINGS.dryRun}`);
```

- [ ] **Step 2: Resolve DEEPBOOK_PKG** — check `node_modules/@mysten/deepbook-v3/dist/` for exported `mainnetPackageIds`; if exported, import it instead of env var. Verify the `OrderFilled` event type exists on-chain: `queryEvents` it once in a scratch script.

- [ ] **Step 3: Run full test suite** — `bun test` — Expected: ALL PASS

- [ ] **Step 4: Dry-run smoke** — `DRY_RUN=true SMOKE_ADDRESS=<addr> bun run src/index.ts`, let it run ~2 minutes. Expected: stats lines, no unhandled rejections, occasional `[FIRE:...]` lines if market is dislocated. Ctrl-C clean exit.

- [ ] **Step 5: Commit**

```bash
git add src/index.ts
git commit -m "feat: main loop wiring detector, cache, watcher and executor"
```

---

### Task 13: pm2 + README

**Files:**
- Create: `ecosystem.config.cjs`, `README.md`

- [ ] **Step 1: ecosystem.config.cjs**

```javascript
module.exports = {
  apps: [{
    name: "deepbook-arb",
    script: "src/index.ts",
    interpreter: "bun",
    env: { DRY_RUN: "true" },
    max_restarts: 10,
    restart_delay: 5000,
    out_file: "logs/out.log",
    error_file: "logs/err.log",
  }],
};
```

- [ ] **Step 2: README.md** — setup (bun install, .env), how DRY_RUN works, how to go live (fund 1-2 SUI gas, `DRY_RUN=false`), pm2 commands, settings reference table (one line per SETTINGS key), risk notes (loss bounded to gas per revert; cooldown).

- [ ] **Step 3: Full verification**

Run: `bun test && bun run scripts/smoke-book.ts && bun run scripts/smoke-quote.ts`
Expected: all pass.

- [ ] **Step 4: Commit**

```bash
git add ecosystem.config.cjs README.md
git commit -m "feat: pm2 config and README"
```

---

## Execution notes for implementers

- **Never fight SDK typings long** — `as any` at SDK boundaries is acceptable; correctness is proven by devInspect smokes, not types.
- **Units discipline**: deepbook-v3 SDK = human `number`; MetaAg + on-chain = raw `bigint`/string. All conversions through `toRaw`/`toHuman` only.
- **Live re-quote fallback** (Task 12) is mandatory before firing on stale/scaled cache — this is in the spec.
- **Rate limits**: 8 pairs × 2 directions / 2.5s ≈ 6.4 MetaAg quotes/s across 3 providers. If providers throttle (HTTP 429 in logs), raise `refreshMs` — do not add API-key plumbing in v1.
- Risk acceptance per spec: live by default after smokes pass (`DRY_RUN=false` set by the user, not by code), loose threshold, revert cost = gas only.
