/**
 * smoke-accuracy.ts — live local-router quote accuracy check.
 *
 * For each configured PAIR direction (skip SEND):
 *   1. Construct a LocalRouter and refresh all router-pool states.
 *   2. Call quoteBest at the pair's fire-size (base in for quote→base,
 *      quote in for base→quote; falls back to 100 USDC-equivalent).
 *   3. Print a table: pair direction, amountIn (human), local amountOut (human),
 *      implied price, and the route (poolId+direction).
 *
 * TODO(Task 8): devInspect comparison — THE 0.1% GATE
 *   After buildLeg is implemented, run each route through devInspect and
 *   assert |localOut - chainOut| / chainOut < 0.001 (0.1%).
 *
 * Run: bun run scripts/smoke-accuracy.ts
 */

import { SuiJsonRpcClient } from "@mysten/sui/jsonRpc";
import { SETTINGS, PAIRS, TOKENS, toHuman } from "../src/config.ts";
import { LocalRouter, type RouteMeta } from "../src/router/localRouter.ts";
import { ROUTER_POOLS } from "../src/router/pools.ts";

const client = new SuiJsonRpcClient({ url: SETTINGS.rpcUrl, network: "mainnet" });
const router = new LocalRouter(client as any);

// Warm up all router pools in parallel
console.log(`Refreshing ${ROUTER_POOLS.length} router pools…`);
const t0 = Date.now();
await Promise.all(ROUTER_POOLS.map((p) => router.store.refreshPool(p)));
console.log(`All pools refreshed in ${Date.now() - t0}ms.\n`);

// Helper: decimals by coin type
function decimalsFor(coinType: string): number {
  for (const t of Object.values(TOKENS)) {
    if (t.type === coinType) return t.decimals;
  }
  return 6; // USDC-like fallback
}

function symbolFor(coinType: string): string {
  for (const t of Object.values(TOKENS)) {
    if (t.type === coinType) return t.symbol;
  }
  return coinType.split("::").pop() ?? coinType;
}

// Table header
console.log(
  "pair".padEnd(22) +
  "direction".padEnd(18) +
  "amountIn".padEnd(18) +
  "amountOut".padEnd(18) +
  "impliedPrice".padEnd(16) +
  "route",
);
console.log("-".repeat(120));

for (const pair of PAIRS) {
  // Skip SEND — no router paths
  if (pair.base.type === TOKENS.SEND.type || pair.quote.type === TOKENS.SEND.type) continue;

  const directions: { coinIn: string; coinOut: string; label: string; rawIn: bigint }[] = [
    // base→quote: buy base on DeepBook side — sell base through router (base → quote)
    {
      coinIn: pair.base.type,
      coinOut: pair.quote.type,
      label: "base→quote",
      rawIn: BigInt(Math.round(pair.minSizeBase * 10 * 10 ** pair.base.decimals)),
    },
    // quote→base
    {
      coinIn: pair.quote.type,
      coinOut: pair.base.type,
      label: "quote→base",
      rawIn: BigInt(Math.round(100 * 10 ** pair.quote.decimals)), // 100 USDC-equivalent
    },
  ];

  for (const dir of directions) {
    const quote = await router.quoteBest(dir.coinIn, dir.coinOut, dir.rawIn);

    if (!quote) {
      console.log(
        pair.poolKey.padEnd(22) +
        dir.label.padEnd(18) +
        "n/a".padEnd(18) +
        "n/a (no viable route)".padEnd(18),
      );
      continue;
    }

    const inDec  = decimalsFor(dir.coinIn);
    const outDec = decimalsFor(dir.coinOut);
    const inHuman  = toHuman(quote.amountIn, inDec);
    const outHuman = toHuman(quote.amountOut, outDec);
    const price = outHuman / inHuman;

    const inSymbol  = symbolFor(dir.coinIn);
    const outSymbol = symbolFor(dir.coinOut);

    const meta = quote.meta as RouteMeta;
    const routeStr = meta.hops
      .map((h) => `${h.poolId.slice(0, 8)}…(${h.aToB ? "AtoB" : "BtoA"})`)
      .join(" → ");

    console.log(
      pair.poolKey.padEnd(22) +
      dir.label.padEnd(18) +
      `${inHuman.toFixed(4)} ${inSymbol}`.padEnd(18) +
      `${outHuman.toFixed(4)} ${outSymbol}`.padEnd(18) +
      price.toPrecision(6).padEnd(16) +
      routeStr,
    );
  }
}

console.log("\nDone.");
// TODO(Task 8): devInspect comparison — THE 0.1% GATE
//   For each quote above, call devInspect with the built PTB and assert:
//     |localAmountOut - chainAmountOut| / chainAmountOut < 0.001
