import { SuiJsonRpcClient } from "@mysten/sui/jsonRpc";
import { Aggregator } from "../src/aggregator.ts";
import { TOKENS, SETTINGS } from "../src/config.ts";

const client = new SuiJsonRpcClient({ url: SETTINGS.rpcUrl, network: "mainnet" });
const agg = new Aggregator(client);
const amountIn = 100_000_000_000n; // 100 SUI
const q = await agg.quoteBest(TOKENS.SUI.type, TOKENS.USDC.type, amountIn);
if (!q) throw new Error("no quote");
console.log(`best provider=${q.provider} 100 SUI -> ${Number(q.amountOut) / 1e6} USDC`);
const q2 = await agg.quoteBest(TOKENS.USDC.type, TOKENS.WAL.type, 100_000_000n);
console.log(`100 USDC -> ${q2 ? Number(q2.amountOut) / 1e9 : "?"} WAL via ${q2?.provider}`);
