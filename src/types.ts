import type { Transaction, TransactionObjectArgument } from "@mysten/sui/transactions";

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
  meta: unknown;        // RouteMeta for the local router (needed to build the swap leg)
  quotedAt: number;     // ms epoch
}

/** Quoting+leg-building surface the executor depends on (implemented by LocalRouter). */
export interface RouterLike {
  quoteBest(coinTypeIn: string, coinTypeOut: string, amountIn: bigint): Promise<CachedQuote | null>;
  buildLeg(tx: Transaction, signer: string, cached: CachedQuote, coinIn: TransactionObjectArgument): Promise<TransactionObjectArgument>;
  /** Force-refresh the pool states backing a previously returned quote's route. */
  ensureFresh?(meta: unknown): Promise<void>;
}

export interface Opportunity {
  pair: PairConfig;
  direction: Direction;
  fill: TierFill;
  aggQuote: CachedQuote;       // quote used for the aggregator leg
  expectedProfitQuote: number; // human quote units, net of fees but EXCLUDING gas (on-chain guard baseline; gas is paid from the gas coin)
  deepFeeQuote: number;        // quote spent buying DEEP for fees (0 if whitelisted)
  detectedAt: number;
  /** Fee-adjusted minimum base out for the DeepBook buy leg (human units).
   *  Accounts for taker fee + 2-lot safety shave. If absent, executor falls back
   *  to fill.amountBase (old behaviour, used by smoke scripts that construct ops directly). */
  minBaseOut?: number;
}
