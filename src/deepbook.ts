import { SuiJsonRpcClient } from "@mysten/sui/jsonRpc";
import { DeepBookClient } from "@mysten/deepbook-v3";
import type { TransactionObjectArgument } from "@mysten/sui/transactions";
import type { Book, PairConfig } from "./types.ts";
import { SETTINGS } from "./config.ts";

export class DeepBook {
  // SuiJsonRpcClient exposes BOTH `.core` (needed by DeepBookClient v1.4.1's
  // devInspect-based reads) and the JSON-RPC methods the rest of the bot needs
  // (queryEvents for the watcher, devInspectTransactionBlock/signAndExecuteTransaction
  // for the executor).
  readonly client: SuiJsonRpcClient;
  readonly db: DeepBookClient;
  readonly address: string;
  #whitelisted = new Map<string, boolean>();
  // deepRequired per 1 base unit, refreshed slowly; scaled linearly by callers
  #deepPerBase = new Map<string, { value: number; at: number }>();
  // taker fee rate per pool (fraction, e.g. 0.001); cached forever (governance changes are rare)
  #takerFeeRate = new Map<string, number>();

  constructor(address: string) {
    this.client = new SuiJsonRpcClient({ url: SETTINGS.rpcUrl, network: "mainnet" });
    this.address = address;
    this.db = new DeepBookClient({ client: this.client, address, network: "mainnet" });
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

  /** Taker fee rate for a pool (fraction, e.g. 0.001). Cached forever — fee changes
   *  are rare governance events; bot restarts will pick them up. Whitelisted pools
   *  return the SDK-reported value (which is zero for them). */
  async takerFeeRate(poolKey: string): Promise<number> {
    if (this.#takerFeeRate.has(poolKey)) return this.#takerFeeRate.get(poolKey)!;
    const params = await this.db.poolTradeParams(poolKey);
    const rate = Number(params.takerFee);
    this.#takerFeeRate.set(poolKey, rate);
    return rate;
  }

  /** DEEP needed per 1 base unit traded (cached SETTINGS.deepRequiredRefreshMs). */
  async deepPerBase(pair: PairConfig, probeBase: number): Promise<number> {
    if (probeBase <= 0) throw new RangeError("probeBase must be > 0");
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
