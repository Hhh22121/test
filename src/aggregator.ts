import { MetaAg, EProvider } from "@7kprotocol/sdk-ts";
import { Protocol } from "@flowx-finance/sdk";
import { getProvidersExcluding } from "@cetusprotocol/aggregator-sdk";
import type { Transaction, TransactionObjectArgument } from "@mysten/sui/transactions";
import type { SuiJsonRpcClient } from "@mysten/sui/jsonRpc";
import type { CachedQuote } from "./types.ts";
import { SETTINGS } from "./config.ts";

// bluefin7k uses an allowlist; exclude deepbook_v3 (and bluefinx RFQ which can't compose)
const B7K_SOURCES = [
  "suiswap", "turbos", "cetus", "bluemove", "kriya", "kriya_v3", "aftermath",
  "flowx", "flowx_v3", "bluefin", "springsui", "obric", "stsui", "steamm",
  "steamm_oracle_quoter", "steamm_oracle_quoter_v2", "magma", "haedal_pmm",
  "momentum", "fullsail", "cetus_dlmm", "ferra_dlmm", "ferra_clmm",
] as const;

export class Aggregator {
  #meta: MetaAg;

  constructor(client: SuiJsonRpcClient) {
    this.#meta = new MetaAg({
      client: client as any,
      slippageBps: SETTINGS.slippageBps,
      providers: {
        [EProvider.BLUEFIN7K]: { sources: [...B7K_SOURCES] as any },
        [EProvider.CETUS]: { sources: getProvidersExcluding(["DEEPBOOKV3"]), client: client as any },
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
      // a malformed provider response must not kill the whole quote round
      let out: bigint, inn: bigint;
      try {
        out = BigInt(q.amountOut);
        inn = BigInt(q.amountIn);
      } catch {
        continue;
      }
      if (out <= 0n || inn <= 0n) continue;
      if (!best || out > best.amountOut) {
        best = { provider: q.provider, amountIn: inn, amountOut: out, meta: q, quotedAt: Date.now() };
      }
    }
    return best;
  }

  /**
   * Compose the swap into tx. coinIn MUST hold exactly quote.amountIn (split beforehand).
   * Returns the coin-out TransactionObjectArgument (must be consumed by caller).
   */
  buildLeg(tx: Transaction, signer: string, cached: CachedQuote, coinIn: TransactionObjectArgument): Promise<TransactionObjectArgument> {
    // Use composeSlippageBps (not slippageBps) here: the 7K SDK's second settle::settle
    // call enforces minAmount = rawAmountOut * (1 - bps/10000) at devInspect time, which is
    // ~3 seconds after the quote was fetched. Oracle-based CLMM pools (Bluefin7K route)
    // re-price during buildTx via updatePythPriceFeedsIfAny, causing the actual on-chain
    // output to land ~3% below the quoted value. 30 bps aborts every time; 500 bps gives
    // headroom for that drift while still providing meaningful protection.
    return this.#meta.swap({ quote: cached.meta as any, signer, tx, coinIn }, SETTINGS.composeSlippageBps);
  }
}
