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
  // Quote-cache TTLs gate on quotedAt = oldest pool-state fetchedAt on the route.
  // quoteTtlFireMs: quotes older than this are not used for execution.
  // quoteTtlDetectMs: quotes older than this are not used for detection either.
  quoteTtlFireMs: 10_000,
  quoteTtlDetectMs: 30_000,
  statePollMs: 10_000,    // how often to poll pool state from RPC
  stateDetectMs: 30_000,  // hard gate: quotePath returns null if any pool state is older than this
  tickWindow: 30,         // initialized-tick cache window: ticks each side of current
  slippageBps: 30,                  // route last-hop min-out: buildLeg asserts out >= quote*(1-slippageBps)
  minNetProfit: 0,                  // human quote units, on top of gas (loose threshold)
  profitGuardRatio: 0.3,            // on-chain guard keeps >= 30% of expected profit
  gasBudgetSui: 0.05,
  gasEstimateSui: 0.03,             // subtracted in profit calc
  cooldownAfterReverts: 3,
  cooldownMs: 30_000,
  triggerDebounceMs: 500,
  // watcher round sleep: 4 event streams/round — 400ms drove public-RPC 429s,
  // 1.5s keeps worst-case event latency ~2s (vs 10s state poll) at ~1/4 the load
  watcherPollMs: 1_500,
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
