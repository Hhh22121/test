/**
 * smoke-legs.ts — per-DEX swap-leg devInspect smoke.
 *
 * For each dex (cetus, flowx_v2, flowx_v3): borrow via DeepBook flashloan
 * (sender holds no coins), swap through ONE hop of that dex, swap BACK through
 * the same pool (reverse direction), repay the flashloan, devInspect.
 *
 * PASS per dex: status "success" OR a revert at/after the repay commands
 * (fees make exact repay impossible on a no-edge roundtrip). An abort INSIDE
 * the dex swap itself is a composition bug → FAIL with the full error.
 *
 * Run: bun run scripts/smoke-legs.ts
 */

import { SuiJsonRpcClient } from "@mysten/sui/jsonRpc";
import { Transaction } from "@mysten/sui/transactions";
import { DeepBookClient } from "@mysten/deepbook-v3";
import { SETTINGS, TOKENS } from "../src/config.ts";
import { ROUTER_POOLS, type RouterPool } from "../src/router/pools.ts";
import { buildHopLeg } from "../src/router/legs.ts";
import { PoolStateStore } from "../src/router/state.ts";
import { quotePath, type StoreView } from "../src/router/quote.ts";

const ADDRESS =
  process.env.SMOKE_ADDRESS ??
  "0x7777777777777777777777777777777777777777777777777777777777777777";

const client = new SuiJsonRpcClient({ url: SETTINGS.rpcUrl, network: "mainnet" });
const db = new DeepBookClient({ client, address: ADDRESS, network: "mainnet" });
const store = new PoolStateStore(client as any, ROUTER_POOLS);

// One pool per dex, all with SUI on one side so a single SUI flashloan funds all.
const CASES: { dex: string; pool: RouterPool }[] = [
  { dex: "cetus",    pool: ROUTER_POOLS.find((p) => p.dex === "cetus" && p.coinB === TOKENS.SUI.type && p.coinA === TOKENS.USDC.type)! },
  { dex: "flowx_v2", pool: ROUTER_POOLS.find((p) => p.dex === "flowx_v2")! },
  { dex: "flowx_v3", pool: ROUTER_POOLS.find((p) => p.dex === "flowx_v3" && (p.coinA === TOKENS.SUI.type || p.coinB === TOKENS.SUI.type))! },
];

const ONE_SUI = 1_000_000_000n;

let failures = 0;

for (const { dex, pool } of CASES) {
  await store.refreshPool(pool);
  const view: StoreView = store;

  // direction of hop 1: SUI in
  const suiIsA = pool.coinA === TOKENS.SUI.type;
  const dir1 = suiIsA; // aToB if SUI is coinA

  // Local quote for hop 1 (to size the reverse Cetus hop's `amount`), shaved 1%
  // so the reverse hop never asks for more than the chain actually produced.
  const q1 = quotePath([{ pool, aToB: dir1 }], ONE_SUI, view);
  if (!q1) {
    console.log(`${dex}: FAIL — local quote for hop 1 returned null`);
    failures++;
    continue;
  }
  const reverseIn = (q1.amountOut * 99n) / 100n;

  const tx = new Transaction();
  tx.setSender(ADDRESS);
  const [borrowed, loan] = tx.add(db.flashLoans.borrowBaseAsset("SUI_USDC", 1)); // 1 SUI

  const swapStart = countCommands(tx);
  const mid = buildHopLeg(tx, { pool, aToB: dir1, amountIn: ONE_SUI }, borrowed, ADDRESS);
  const back = buildHopLeg(tx, { pool, aToB: !dir1, amountIn: reverseIn }, mid, ADDRESS);
  const repayStart = countCommands(tx);

  const leftover = tx.add(db.flashLoans.returnBaseAsset("SUI_USDC", 1, back, loan));
  tx.transferObjects([leftover], ADDRESS);

  const r = await client.devInspectTransactionBlock({
    sender: ADDRESS,
    transactionBlock: tx as any,
  });

  const status = r.effects.status.status;
  const error = r.effects.status.error ?? "";
  const evCount = (r.events ?? []).length;

  if (status === "success") {
    console.log(`${dex}: PASS (success) events=${evCount}`);
  } else {
    const cmd = errorCommandIndex(error);
    if (cmd !== null && cmd >= repayStart) {
      console.log(`${dex}: PASS (revert-at-repay, command ${cmd} >= repayStart ${repayStart}) events=${evCount}`);
    } else {
      console.log(`${dex}: FAIL — abort inside swap (commands ${swapStart}..${repayStart - 1})`);
      console.log(`  full error: ${error}`);
      failures++;
    }
  }
}

process.exit(failures === 0 ? 0 : 1);

// ---------------------------------------------------------------------------

function countCommands(tx: Transaction): number {
  return tx.getData().commands.length;
}

function errorCommandIndex(error: string): number | null {
  const m = /command(?:_index)?[^0-9]*(\d+)/i.exec(error);
  return m ? Number(m[1]) : null;
}
