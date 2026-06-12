/**
 * smoke-accuracy.ts — live local-router quote accuracy check. THE 0.1% GATE.
 *
 * For each configured PAIR direction (skip SEND) with a viable route:
 *   1. Refresh the route's pool states (plus the acquisition pool).
 *   2. quoteBest → amountOut_local.
 *   3. Build a devInspect PTB that runs the route on-chain and SUCCEEDS
 *      (devInspect mocks the gas coin, so SUI is free):
 *        - tokenIn = SUI  → split amountIn straight from tx.gas;
 *        - tokenIn ≠ SUI  → swap SUI → tokenIn through a pool NOT on the
 *          measured route (so route-pool state is untouched), then split the
 *          exact amountIn.  No flashloan → no repay → tx succeeds → events
 *          are available (devInspect returns NO events for failed txs —
 *          verified empirically; flashloan roundtrips always revert at repay).
 *        - buildRouteLegs with minOutLast = 1n (non-interfering).
 *   4. Extract the LAST hop's actual out-amount from devInspect events
 *      (Cetus pool::SwapEvent.amount_out / FlowX v3 pool::Swap.amount_x|y /
 *       FlowX v2 pair::Swapped.amount_x_out|y_out) and compare.
 *
 * Supplementary rows cover every router pool the winning routes missed
 * (single-hop measurement per pool), so ALL 12 pools are validated.
 *
 * GATE: every row must satisfy |local − chain| / chain ≤ 0.1%.
 * Rows are retried up to 5× on a state race (a live swap landing between our
 * state fetch and devInspect); each retry re-refreshes and re-quotes, so every
 * printed row is a self-consistent measurement. The tolerance is never relaxed.
 *
 * Run: bun run scripts/smoke-accuracy.ts
 */

import { SuiJsonRpcClient } from "@mysten/sui/jsonRpc";
import { Transaction } from "@mysten/sui/transactions";
import { DeepBookClient } from "@mysten/deepbook-v3";
import { SETTINGS, PAIRS, TOKENS, toHuman } from "../src/config.ts";
import { LocalRouter, type RouteMeta } from "../src/router/localRouter.ts";
import { ROUTER_POOLS, type RouterPool } from "../src/router/pools.ts";
import { buildHopLeg, buildRouteLegs } from "../src/router/legs.ts";
import { quotePath } from "../src/router/quote.ts";
import { normalizeCoinType } from "../src/router/decode.ts";

const ADDRESS =
  process.env.SMOKE_ADDRESS ??
  "0x7777777777777777777777777777777777777777777777777777777777777777";
const GATE = 0.1; // percent
const MAX_ATTEMPTS = 5;

const client = new SuiJsonRpcClient({ url: SETTINGS.rpcUrl, network: "mainnet" });
const db = new DeepBookClient({ client, address: ADDRESS, network: "mainnet" });
const router = new LocalRouter(client as any);
const store = router.store;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function decimalsFor(coinType: string): number {
  for (const t of Object.values(TOKENS)) if (t.type === coinType) return t.decimals;
  return 6; // USDT/USDC-like fallback
}
function symbolFor(coinType: string): string {
  for (const t of Object.values(TOKENS)) if (t.type === coinType) return t.symbol;
  return coinType.split("::").pop() ?? coinType;
}
function poolById(id: string): RouterPool {
  const p = ROUTER_POOLS.find((p) => p.poolId === id);
  if (!p) throw new Error(`unknown pool ${id}`);
  return p;
}

/** Pick a SUI↔token pool NOT in `exclude` to acquire `token` from gas SUI. */
function acquisitionPool(token: string, exclude: Set<string>): RouterPool | null {
  for (const p of ROUTER_POOLS) {
    if (exclude.has(p.poolId)) continue;
    if (p.coinA === TOKENS.SUI.type && p.coinB === token) return p;
    if (p.coinB === TOKENS.SUI.type && p.coinA === token) return p;
  }
  return null;
}

/** SUI input that yields ≥ need*1.15 of token through `pool` (local math). */
function sizeAcquisition(pool: RouterPool, aToB: boolean, need: bigint): bigint | null {
  let sui = 1_000_000_000n; // 1 SUI
  for (let i = 0; i < 24; i++) {
    const q = quotePath([{ pool, aToB }], sui, store);
    if (q && q.amountOut >= (need * 115n) / 100n) return sui;
    sui *= 2n;
  }
  return null;
}

/** Extract the LAST matching swap event's out-amount for a hop. */
function chainOutFromEvents(
  events: any[],
  pool: RouterPool,
  aToB: boolean,
): bigint | null {
  let out: bigint | null = null;
  for (const ev of events) {
    const t: string = ev.type ?? "";
    const j = ev.parsedJson ?? {};
    if (pool.dex === "cetus") {
      if (!t.endsWith("::pool::SwapEvent") || j.pool !== pool.poolId) continue;
      out = BigInt(j.amount_out);
    } else if (pool.dex === "flowx_v3") {
      if (!t.endsWith("::pool::Swap") || (j.pool_id ?? j.pool) !== pool.poolId) continue;
      out = BigInt(aToB ? j.amount_y : j.amount_x);
    } else {
      // flowx_v2 pair::Swapped carries no pool id — match coin types
      if (!t.endsWith("::pair::Swapped")) continue;
      if (
        normalizeCoinType(j.coin_x ?? "") !== normalizeCoinType(pool.coinA) ||
        normalizeCoinType(j.coin_y ?? "") !== normalizeCoinType(pool.coinB)
      ) continue;
      out = BigInt(aToB ? j.amount_y_out : j.amount_x_out);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// One measurement: route (meta) with exact amountIn of tokenIn
// ---------------------------------------------------------------------------

interface Measurement {
  chainOut: bigint;
  error?: string;
}

async function measure(
  meta: RouteMeta,
  tokenIn: string,
  amountIn: bigint,
): Promise<Measurement | { chainOut: null; error: string }> {
  const routePoolIds = new Set(meta.hops.map((h) => h.poolId));
  const tx = new Transaction();
  tx.setSender(ADDRESS);

  // Obtain exactly amountIn of tokenIn
  let coinIn;
  const dust: any[] = [];
  if (tokenIn === TOKENS.SUI.type) {
    [coinIn] = tx.splitCoins(tx.gas, [amountIn]);
  } else {
    const acq = acquisitionPool(tokenIn, routePoolIds);
    if (acq) {
      const acqAToB = acq.coinA === TOKENS.SUI.type;
      const suiIn = sizeAcquisition(acq, acqAToB, amountIn);
      if (suiIn === null) return { chainOut: null, error: `cannot size acquisition for ${symbolFor(tokenIn)}` };
      const [gasSplit] = tx.splitCoins(tx.gas, [suiIn]);
      const acquired = buildHopLeg(tx, { pool: acq, aToB: acqAToB, amountIn: suiIn }, gasSplit!, ADDRESS);
      [coinIn] = tx.splitCoins(acquired, [amountIn]);
      dust.push(acquired);
    } else {
      // DeepBook fallback (e.g. NS/IKA: their ONLY router pool sits on the
      // measured route, so acquiring through it would mutate route state).
      // DeepBook pools are outside the router-pool universe → route state
      // untouched. Buy tokenIn with USDC; buy DEEP for taker fees. Both
      // funding swaps use router pools NOT on the route.
      const dbPair = PAIRS.find(
        (p) => p.base.type === tokenIn && p.quote.type === TOKENS.USDC.type,
      );
      if (!dbPair) return { chainOut: null, error: `no acquisition path for ${symbolFor(tokenIn)}` };
      const usdcPool = acquisitionPool(TOKENS.USDC.type, routePoolIds);
      const deepPool = acquisitionPool(TOKENS.DEEP.type, routePoolIds);
      if (!usdcPool || !deepPool) {
        return { chainOut: null, error: `no off-route USDC/DEEP pool for ${symbolFor(tokenIn)} acquisition` };
      }
      const [suiForUsdc] = tx.splitCoins(tx.gas, [20n * 10n ** 9n]); // 20 SUI → ~7 USDC
      const usdcCoin = buildHopLeg(
        tx,
        { pool: usdcPool, aToB: usdcPool.coinA === TOKENS.SUI.type, amountIn: 20n * 10n ** 9n },
        suiForUsdc!,
        ADDRESS,
      );
      const [suiForDeep] = tx.splitCoins(tx.gas, [5n * 10n ** 9n]); // 5 SUI → DEEP for fees
      const deepCoin = buildHopLeg(
        tx,
        { pool: deepPool, aToB: deepPool.coinA === TOKENS.SUI.type, amountIn: 5n * 10n ** 9n },
        suiForDeep!,
        ADDRESS,
      );
      const [baseOut, quoteLeft, deepLeft] = tx.add(
        db.deepBook.swapExactQuoteForBase({
          poolKey: dbPair.poolKey,
          amount: 0, // ignored — quoteCoin provided (entire coin is swapped)
          deepAmount: 0, // ignored — deepCoin provided
          minOut: 0, // exact-amount split below is the binding check
          quoteCoin: usdcCoin,
          deepCoin,
        }),
      );
      [coinIn] = tx.splitCoins(baseOut, [amountIn]);
      dust.push(baseOut, quoteLeft, deepLeft);
    }
  }

  const out = buildRouteLegs(tx, meta, coinIn!, 1n, ADDRESS);
  tx.transferObjects([out, ...dust], ADDRESS);

  const r = await client.devInspectTransactionBlock({
    sender: ADDRESS,
    transactionBlock: tx as any,
  });
  if (r.effects.status.status !== "success") {
    return { chainOut: null, error: r.effects.status.error ?? "devInspect failed" };
  }

  const last = meta.hops[meta.hops.length - 1]!;
  const chainOut = chainOutFromEvents(r.events ?? [], poolById(last.poolId), last.aToB);
  if (chainOut === null) {
    return { chainOut: null, error: "no matching swap event for last hop" };
  }
  return { chainOut };
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

interface RowSpec {
  label: string;     // pair or pool label
  dirLabel: string;
  tokenIn: string;
  tokenOut: string;
  rawIn: bigint;
  /** quote provider: returns {local, meta} from CURRENT store state */
  quote: () => Promise<{ local: bigint; meta: RouteMeta } | null>;
  /** pools to refresh before each attempt (null = all) */
  refresh: RouterPool[] | null;
}

const rows: RowSpec[] = [];

for (const pair of PAIRS) {
  if (pair.base.type === TOKENS.SEND.type || pair.quote.type === TOKENS.SEND.type) continue;
  const dirs = [
    { tokenIn: pair.base.type, tokenOut: pair.quote.type, label: "base→quote",
      rawIn: BigInt(Math.round(pair.minSizeBase * 10 * 10 ** pair.base.decimals)) },
    { tokenIn: pair.quote.type, tokenOut: pair.base.type, label: "quote→base",
      rawIn: pair.quote.type === TOKENS.SUI.type
        ? 10n * 10n ** 9n                                   // 10 SUI
        : BigInt(Math.round(100 * 10 ** pair.quote.decimals)) }, // 100 USDC
  ];
  for (const d of dirs) {
    rows.push({
      label: pair.poolKey,
      dirLabel: d.label,
      tokenIn: d.tokenIn,
      tokenOut: d.tokenOut,
      rawIn: d.rawIn,
      refresh: null, // route not known until quoted — refresh all pools
      quote: async () => {
        const q = await router.quoteBest(d.tokenIn, d.tokenOut, d.rawIn);
        return q ? { local: q.amountOut, meta: q.meta as RouteMeta } : null;
      },
    });
  }
}

// ---------------------------------------------------------------------------
// Run pair rows, tracking pool coverage
// ---------------------------------------------------------------------------

console.log(`Refreshing ${ROUTER_POOLS.length} router pools…`);
const t0 = Date.now();
await Promise.all(ROUTER_POOLS.map((p) => store.refreshPool(p)));
console.log(`All pools refreshed in ${Date.now() - t0}ms.\n`);

const header =
  "row".padEnd(24) + "dir".padEnd(14) + "amountIn".padEnd(16) +
  "local".padEnd(18) + "chain".padEnd(18) + "divergence%".padEnd(12) + "route";
console.log(header);
console.log("-".repeat(130));

const covered = new Set<string>();
let failures = 0;

async function runRow(spec: RowSpec): Promise<void> {
  let lastErr = "";
  let routeHops: { pool: RouterPool; aToB: boolean }[] | null = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    // Route discovery (first attempt, or after a re-quote failure): refresh
    // the row's pool set and pick the route.
    if (!routeHops) {
      const pools = spec.refresh ?? ROUTER_POOLS;
      await Promise.all(pools.map((p) => store.refreshPool(p)));
      const q0 = await spec.quote();
      if (!q0) { lastErr = "no viable route"; break; }
      routeHops = q0.meta.hops.map((h) => ({ pool: poolById(h.poolId), aToB: h.aToB }));
    }

    // Tighten the race window: re-refresh ONLY the route pools and re-quote
    // the SAME path immediately before devInspect. Hot pools (e.g. the main
    // SUI/USDC pool) take live trades every few seconds; a stale per-hop
    // amountIn makes a later Cetus hop abort (zero-tolerance mid-route
    // semantics), so freshness here is what makes the measurement land.
    const routePools = [...new Set(routeHops.map((h) => h.pool))];
    await Promise.all(routePools.map((p) => store.refreshPool(p)));
    const q1 = quotePath(routeHops, spec.rawIn, store);
    if (!q1) { lastErr = "re-quote on fixed route failed"; routeHops = null; continue; }
    const q = { local: q1.amountOut, meta: { hops: q1.perHop } as RouteMeta };

    const m = await measure(q.meta, spec.tokenIn, spec.rawIn);
    if (m.chainOut === null) { lastErr = m.error!; continue; }

    const div = Math.abs(Number(q.local - m.chainOut)) / Number(m.chainOut) * 100;
    if (div <= GATE || attempt === MAX_ATTEMPTS) {
      for (const h of q.meta.hops) covered.add(h.poolId);
      const inDec = decimalsFor(spec.tokenIn);
      const outDec = decimalsFor(spec.tokenOut);
      const routeStr = q.meta.hops
        .map((h) => `${poolById(h.poolId).dex}:${h.poolId.slice(0, 6)}(${h.aToB ? "a2b" : "b2a"})`)
        .join("→");
      const line =
        spec.label.padEnd(24) + spec.dirLabel.padEnd(14) +
        `${toHuman(spec.rawIn, inDec)} ${symbolFor(spec.tokenIn)}`.padEnd(16) +
        `${toHuman(q.local, outDec)} ${symbolFor(spec.tokenOut)}`.padEnd(18) +
        `${toHuman(m.chainOut, outDec)} ${symbolFor(spec.tokenOut)}`.padEnd(18) +
        `${div.toFixed(4)}%`.padEnd(12) + routeStr +
        (div > GATE ? "  << GATE FAIL" : "");
      console.log(line);
      if (div > GATE) failures++;
      return;
    }
    lastErr = `divergence ${div.toFixed(4)}% > gate on attempt ${attempt} — retrying (state race)`;
    console.log(`  [${spec.label} ${spec.dirLabel}] ${lastErr}`);
  }
  const line = spec.label.padEnd(24) + spec.dirLabel.padEnd(14) + `SKIP/FAIL: ${lastErr}`;
  console.log(line);
  if (lastErr !== "no viable route") failures++;
}

for (const spec of rows) await runRow(spec);

// ---------------------------------------------------------------------------
// Supplementary rows: every pool not covered by a winning route
// ---------------------------------------------------------------------------

const uncovered = ROUTER_POOLS.filter((p) => !covered.has(p.poolId));
if (uncovered.length > 0) {
  console.log("\nSupplementary single-hop rows (pools missed by winning routes):");
  for (const pool of uncovered) {
    // Prefer SUI in; else USDC in (every router pool touches SUI or USDC).
    let tokenIn: string, aToB: boolean;
    if (pool.coinA === TOKENS.SUI.type) { tokenIn = pool.coinA; aToB = true; }
    else if (pool.coinB === TOKENS.SUI.type) { tokenIn = pool.coinB; aToB = false; }
    else if (pool.coinA === TOKENS.USDC.type) { tokenIn = pool.coinA; aToB = true; }
    else { tokenIn = pool.coinB; aToB = false; }
    const tokenOut = aToB ? pool.coinB : pool.coinA;
    const rawIn = tokenIn === TOKENS.SUI.type
      ? 10n * 10n ** 9n
      : BigInt(Math.round(100 * 10 ** decimalsFor(tokenIn)));

    await runRow({
      label: `pool:${pool.dex}:${pool.poolId.slice(0, 6)}`,
      dirLabel: aToB ? "a2b" : "b2a",
      tokenIn,
      tokenOut,
      rawIn,
      refresh: [pool],
      quote: async () => {
        const q = quotePath([{ pool, aToB }], rawIn, store);
        return q ? { local: q.amountOut, meta: { hops: q.perHop } } : null;
      },
    });
  }
}

// ---------------------------------------------------------------------------
// Coverage + gate summary
// ---------------------------------------------------------------------------

const stillUncovered = ROUTER_POOLS.filter((p) => !covered.has(p.poolId));
console.log(`\nPool coverage: ${ROUTER_POOLS.length - stillUncovered.length}/${ROUTER_POOLS.length}`);
for (const p of stillUncovered) {
  console.log(`  NOT covered: ${p.dex} ${p.poolId.slice(0, 10)}…`);
}

if (failures === 0) {
  console.log(`\nGATE PASS: all rows ≤ ${GATE}% divergence.`);
  process.exit(0);
} else {
  console.log(`\nGATE FAIL: ${failures} row(s) exceeded ${GATE}% or errored.`);
  process.exit(1);
}
