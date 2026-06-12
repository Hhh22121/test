import { DeepBook } from "./deepbook.ts";
import { LocalRouter } from "./router/localRouter.ts";
import { IDS, ROUTER_POOLS, type DexType } from "./router/pools.ts";
import { enumeratePaths } from "./router/graph.ts";
import { Executor } from "./executor.ts";
import { QuoteCache } from "./quoteCache.ts";
import { PairGuard } from "./guards.ts";
import { findOpportunity } from "./detector.ts";
import { EventRouter, Watcher, makePairResolver, type WatchedEventType } from "./watcher.ts";
import { walkTiers, floorToLot } from "./book.ts";
import { PAIRS, SETTINGS, TOKENS, getKeypair, toRaw } from "./config.ts";
import type { Book, PairConfig } from "./types.ts";

const keypair = SETTINGS.dryRun ? null : getKeypair();
const address = keypair?.toSuiAddress()
  ?? process.env.SMOKE_ADDRESS
  ?? "0x7777777777777777777777777777777777777777777777777777777777777777"; // dry-run devInspect sender

const db = new DeepBook(address);
const router = new LocalRouter(db.client);
const executor = new Executor(db, router, keypair, address);
const cache = new QuoteCache({ fireTtlMs: SETTINGS.quoteTtlFireMs, detectTtlMs: SETTINGS.quoteTtlDetectMs });
const guard = new PairGuard({ maxReverts: SETTINGS.cooldownAfterReverts, cooldownMs: SETTINGS.cooldownMs });

const books = new Map<string, Book>();
// expectedProfitMixed: sum of EXPECTED profit on successful fires, in mixed quote
// units (USDC + SUI added together) — a rough dashboard signal, not realized PnL
const stats = { checks: 0, opportunities: 0, fired: 0, success: 0, revert: 0, error: 0, expectedProfitMixed: 0 };
// DEX swap events applied to PoolStateStore (event-driven state, Task 10)
const eventsApplied: Record<DexType, number> = { cetus: 0, flowx_v2: 0, flowx_v3: 0 };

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
  // prime the buy side at the fee-adjusted base so the cached amountIn matches the
  // detector's desiredAggIn and avoids systematic `scaled` re-quotes at fire time
  const fee = await db.takerFeeRate(pair.poolKey).catch(() => 0.001);
  const askEff = askFill
    ? floorToLot(askFill.amountBase * (1 - fee), pair.lotSizeBase) - 2 * pair.lotSizeBase
    : 0;
  await Promise.all([
    askFill && askEff >= pair.minSizeBase && router.quoteBest(pair.base.type, pair.quote.type, toRaw(askEff, pair.base.decimals))
      .then((q) => q && cache.put(`${pair.poolKey}:buyOnDeepBook`, [q])).catch(() => {}),
    bidFill && router.quoteBest(pair.quote.type, pair.base.type, toRaw(bidFill.amountQuote, pair.quote.decimals))
      .then((q) => q && cache.put(`${pair.poolKey}:sellOnDeepBook`, [q])).catch(() => {}),
  ]);
}

function detectorCtx(pair: PairConfig, deepPerBase: number, takerFeeRate: number) {
  return {
    now: Date.now(),
    gasQuote: gasInQuote(pair.quote.symbol),
    deepPerBase,
    deepPriceQuote: deepPriceIn(pair.quote.symbol),
    capQuote: SETTINGS.capQuote[pair.quote.symbol as "USDC" | "SUI"],
    tiersBps: SETTINGS.depthTiersBps,
    minNetProfit: SETTINGS.minNetProfit,
    takerFeeRate,
  };
}

async function checkAndFire(pair: PairConfig): Promise<void> {
  stats.checks++;
  const book = books.get(pair.poolKey);
  if (!book || Date.now() - book.fetchedAt > 10_000) return;
  const deepPerBase = await db.deepPerBase(pair, Math.max(pair.minSizeBase * 10, 1)).catch(() => 0);
  const takerFeeRate = await db.takerFeeRate(pair.poolKey).catch(() => 0.001); // conservative fallback
  const op = findOpportunity(pair, book, cache, detectorCtx(pair, deepPerBase, takerFeeRate));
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
      try {
        await router.ensureFresh(op.aggQuote.meta);
      } catch (e) {
        // transient RPC rejection: log one line (the watcher path swallows
        // rejections) and give up this round rather than quote on stale state
        console.error(`ensureFresh ${pair.poolKey}: ${e instanceof Error ? e.message : e}`);
        return;
      }
      const fresh = await router.quoteBest(inType, outType, op.desiredAggIn);
      if (!fresh) return;
      cache.put(`${pair.poolKey}:${op.direction}`, [fresh]);
      const re = findOpportunity(pair, book, cache, detectorCtx(pair, deepPerBase, takerFeeRate));
      // Note: the re-run may pick a different (direction, tier) than the candidate
      // that prompted the re-quote; the on-chain guard bounds any staleness risk.
      if (!re || re.scaled) return; // still mis-sized -> give up this round
      live = re;
    }

    stats.fired++;
    const r = await executor.execute(live);
    if (r.status === "success") {
      guard.onSuccess(pair.poolKey);
      stats.success++; stats.expectedProfitMixed += live.expectedProfitQuote;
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

// startup: refresh all router pools once so quoteBest has state before the
// pair loops start, then log per-token routability (SEND not routable is
// EXPECTED — it has no router-pool paths).
await Promise.all(ROUTER_POOLS.map((p) =>
  router.store.refreshPool(p).catch((e) => console.error(`pool-refresh ${p.dex}:${p.poolId.slice(0, 10)}:`, e)),
));
for (const t of Object.values(TOKENS)) {
  // routable = ≥1 path to the reference quote (USDC; for USDC itself, to SUI)
  const target = t.symbol === "USDC" ? TOKENS.SUI.type : TOKENS.USDC.type;
  const n = enumeratePaths(ROUTER_POOLS, t.type, target).length;
  console.log(`[router] ${t.symbol}: ${n > 0 ? `${n} path(s)` : "NOT routable"}`);
}

// PoolStateStore poll loop: round-robin one pool per tick, staggered so each
// pool is refreshed every ~SETTINGS.statePollMs. A single failed refresh is
// logged and skipped — never crashes the bot.
let pollIdx = 0;
setInterval(() => {
  const pool = ROUTER_POOLS[pollIdx++ % ROUTER_POOLS.length]!;
  void router.store.refreshPool(pool)
    .catch((e) => console.error(`pool-poll ${pool.dex}:${pool.poolId.slice(0, 10)}: ${e instanceof Error ? e.message : e}`));
}, SETTINGS.statePollMs / ROUTER_POOLS.length);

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

// event watcher — DeepBook fills + DEX swaps. NOTE: the DeepBook id is the
// CURRENT (upgraded) package id, discovered live; the SDK's DEEPBOOK_PACKAGE_ID
// constant is the original package and emits no events. Override with
// DEEPBOOK_EVENT_PKG if DeepBook upgrades again.
const DEEPBOOK_EVENT_PKG = process.env.DEEPBOOK_EVENT_PKG
  ?? "0x2c8d603bc51326b8c13cef9dd07031a408a48dddb541963357661df5d3204809";
const CETUS_SWAP_EVENT = `${IDS.CETUS_CLMM_PKG}::pool::SwapEvent`;
const FLOWX_V2_SWAP_EVENT = `${IDS.FLOWX_V2_PKG}::pair::Swapped`;
const FLOWX_V3_SWAP_EVENT = `${IDS.FLOWX_V3_PKG_TYPES}::pool::Swap`;
const WATCHED_EVENTS: WatchedEventType[] = [
  { eventType: `${DEEPBOOK_EVENT_PKG}::order_info::OrderFilled`, poolIdField: "pool_id" },
  { eventType: CETUS_SWAP_EVENT, poolIdField: "pool" },
  { eventType: FLOWX_V2_SWAP_EVENT, matchByCoinTypes: true }, // no pool id on-chain
  { eventType: FLOWX_V3_SWAP_EVENT, poolIdField: "pool_id" },
];
// eventType -> dex for state updates (DeepBook fills don't touch router state)
const EVENT_DEX: Record<string, DexType> = {
  [CETUS_SWAP_EVENT]: "cetus",
  [FLOWX_V2_SWAP_EVENT]: "flowx_v2",
  [FLOWX_V3_SWAP_EVENT]: "flowx_v3",
};
const watcher = new Watcher(
  db.client,
  new EventRouter(
    WATCHED_EVENTS,
    makePairResolver({
      deepbookPoolToPair: new Map(PAIRS.map((p) => [p.poolId, p.poolKey])),
      routerPools: ROUTER_POOLS,
      pairsUsingPool: (poolId) => router.pairsUsingPool(poolId),
    }),
    SETTINGS.triggerDebounceMs,
  ),
  WATCHED_EVENTS,
  {
    // PRE-DEBOUNCE: every DEX swap event updates pool state — a debounced-away
    // reserve delta would mean wrong reserves quoted until the next state poll.
    // applySwapEvent no-ops pools outside our universe (unknown poolId / no entry).
    onEvent: (ev) => {
      const dex = EVENT_DEX[ev.type];
      if (dex && router.store.applySwapEvent(ev.parsedJson, dex)) eventsApplied[dex]++;
    },
    // CRITICAL PATH (spec): book read + cache compare + fire only — DEX state is
    // already event-updated via onEvent; no HTTP quote, no DEX state refresh here.
    onTrigger: (pairKey) => {
      const pair = PAIRS.find((p) => p.poolKey === pairKey)!;
      void refreshBookOnly(pair).then(() => checkAndFire(pair)).catch(() => {});
    },
  },
  SETTINGS.watcherPollMs,
);
watcher.start();

setInterval(() => {
  console.log(`[stats] ${JSON.stringify(stats)} | events=${JSON.stringify(eventsApplied)} | dryRun=${SETTINGS.dryRun}`);
}, SETTINGS.statsIntervalMs);

process.on("SIGINT", () => { watcher.stop(); console.log("bye", stats); process.exit(0); });
console.log(`deepbook-arb-bot started: ${PAIRS.length} pairs, dryRun=${SETTINGS.dryRun}`);
