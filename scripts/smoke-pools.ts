/**
 * smoke-pools.ts — LIVE mainnet read-only verification of the pool state store.
 *
 * Fetches + decodes all router pools via PoolStateStore, prints per pool:
 * dex, human price (A in B), liquidity/reserves, ticks cached, staleness.
 * Asserts the configured coinA/coinB order matches on-chain type params and
 * prints `FIX:` lines for any mismatch (config order, fee rate, USDT type).
 *
 * Run: bun run scripts/smoke-pools.ts        (uses SUI_RPC_URL or default)
 */

import { SuiJsonRpcClient } from "@mysten/sui/jsonRpc";
import { SETTINGS, TOKENS } from "../src/config.ts";
import { ROUTER_POOLS } from "../src/router/pools.ts";
import { PoolStateStore } from "../src/router/state.ts";
import { normalizeCoinType } from "../src/router/decode.ts";

// Decimals: derive from TOKENS config; fallback small map by symbol for coins
// outside the bot universe (USDT).
const FALLBACK_DECIMALS: Record<string, number> = {
  SUI: 9, USDC: 6, USDT: 6, DEEP: 6, WAL: 9, IKA: 9, NS: 6,
};
const decimalsByType = new Map<string, number>();
for (const t of Object.values(TOKENS)) decimalsByType.set(normalizeCoinType(t.type), t.decimals);

function symbolOf(coinType: string): string {
  return coinType.split("::").pop() ?? coinType;
}
function decimalsOf(coinType: string): number {
  const d = decimalsByType.get(normalizeCoinType(coinType)) ?? FALLBACK_DECIMALS[symbolOf(coinType).toUpperCase()];
  if (d === undefined) throw new Error(`no decimals known for ${coinType}`);
  return d;
}

const client = new SuiJsonRpcClient({ url: SETTINGS.rpcUrl, network: "mainnet" });
const store = new PoolStateStore(client, ROUTER_POOLS);

let fixes = 0;
const fix = (msg: string) => {
  fixes++;
  console.log(`  FIX: ${msg}`);
};

for (const pool of ROUTER_POOLS) {
  const t0 = Date.now();
  const { state, typeParams, halted } = await store.refreshPool(pool);
  const entry = store.getState(pool.poolId)!;
  const staleness = Date.now() - entry.fetchedAt;

  // On-chain A/B come from the object's type params.
  const [chainA, chainB] = typeParams;
  if (!chainA || !chainB) throw new Error(`no type params for ${pool.poolId}`);
  const decA = decimalsOf(chainA);
  const decB = decimalsOf(chainB);
  const symA = symbolOf(chainA);
  const symB = symbolOf(chainB);

  let price: number; // human price of 1 A in B
  let detail: string;
  let ticksCached = 0;
  if (state.kind === "clmm") {
    price = (Number(state.sqrtPriceX64) / 2 ** 64) ** 2 * 10 ** (decA - decB);
    ticksCached = state.ticks.length;
    detail = `L=${state.liquidity} tick=${state.tickCurrent} spacing=${state.tickSpacing} window=[${state.tickWindowLo},${state.tickWindowHi}]`;
  } else {
    price =
      Number(state.reserveY) / 10 ** decB / (Number(state.reserveX) / 10 ** decA);
    detail = `reserves=${state.reserveX}/${state.reserveY}`;
  }

  console.log(
    `${pool.dex.padEnd(8)} ${`${symA}/${symB}`.padEnd(10)} 1 ${symA} = ${price.toPrecision(6)} ${symB}` +
      `  | ${detail} | ticksCached=${ticksCached} | fetch=${Date.now() - t0}ms stale=${staleness}ms${halted ? " | HALTED" : ""}`,
  );

  // -- assertions ------------------------------------------------------------
  if (normalizeCoinType(pool.coinA) !== normalizeCoinType(chainA)) {
    fix(`${pool.poolId} coinA mismatch: config=${pool.coinA} chain=${chainA}`);
  }
  if (normalizeCoinType(pool.coinB) !== normalizeCoinType(chainB)) {
    fix(`${pool.poolId} coinB mismatch: config=${pool.coinB} chain=${chainB}`);
  }
  if (state.feeRate !== pool.feeRate) {
    fix(`${pool.poolId} feeRate mismatch: config=${pool.feeRate} chain=${state.feeRate}`);
  }
  if (state.kind === "clmm" && pool.tickSpacing !== undefined && pool.tickSpacing !== state.tickSpacing) {
    fix(`${pool.poolId} tickSpacing mismatch: config=${pool.tickSpacing} chain=${state.tickSpacing}`);
  }

  // USDT coin type from the stable pool's type params
  if (symA.toUpperCase() === "USDT" || symB.toUpperCase() === "USDT") {
    const usdtType = symA.toUpperCase() === "USDT" ? chainA : chainB;
    console.log(`  USDT coin type (on-chain): ${usdtType}`);
  }
}

console.log(fixes === 0 ? "\nCLEAN: all pools match config." : `\n${fixes} FIX line(s) — correct src/router/pools.ts and re-run.`);
process.exit(fixes === 0 ? 0 : 1);
