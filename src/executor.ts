import { Transaction } from "@mysten/sui/transactions";
import type { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import type { DeepBook } from "./deepbook.ts";
import type { Aggregator } from "./aggregator.ts";
import type { Opportunity } from "./types.ts";
import { FLASHLOAN_POOLS, SETTINGS, toRaw } from "./config.ts";

export function pickFlashloanPool(fundingSymbol: string, tradePoolKey: string) {
  const prefs = FLASHLOAN_POOLS[fundingSymbol];
  if (!prefs) throw new Error(`no flashloan pool for ${fundingSymbol}`);
  const pick = prefs.find((p) => p.poolKey !== tradePoolKey);
  if (!pick) throw new Error(`no alternate flashloan pool for ${fundingSymbol} vs ${tradePoolKey}`);
  return pick;
}

export function computeBorrow(tradeQuote: number, deepCostQuote: number): number {
  return (tradeQuote + deepCostQuote) * 1.001;
}

export class Executor {
  constructor(
    private deepbook: DeepBook,
    private agg: Aggregator,
    private keypair: Ed25519Keypair | null, // null in DRY_RUN
    private address: string,
  ) {}

  async buildTx(op: Opportunity): Promise<Transaction> {
    const tx = new Transaction();
    tx.setSender(this.address);
    tx.setGasBudget(toRaw(SETTINGS.gasBudgetSui, 9));

    const pair = op.pair;
    const funding = pair.quote;
    const fl = pickFlashloanPool(funding.symbol, pair.poolKey);
    const tradeQuote = op.direction === "buyOnDeepBook"
      ? op.fill.amountQuote
      : Number(op.aggQuote.amountIn) / 10 ** funding.decimals;
    const borrow = computeBorrow(tradeQuote, op.deepFeeQuote);

    const [borrowed, loan] = tx.add(this.deepbook.borrowQuote(fl.poolKey, fl.side, borrow));

    // optional DEEP fee leg
    let deepCoin: any = undefined;
    if (op.deepFeeQuote > 0) {
      const deepPoolKey = funding.symbol === "USDC" ? "DEEP_USDC" : "DEEP_SUI";
      const [deepCost] = tx.splitCoins(borrowed, [toRaw(op.deepFeeQuote, funding.decimals)]);
      const [deepOut, qLeft, dLeft] = tx.add(this.deepbook.swapQuoteForBase({
        poolKey: deepPoolKey, amount: op.deepFeeQuote, minOut: 0, quoteCoin: deepCost,
      }));
      deepCoin = deepOut;
      tx.transferObjects([qLeft, dLeft], this.address);
    }

    let repayCoin: any;
    const dust: any[] = [];

    if (op.direction === "buyOnDeepBook") {
      const [tradeIn] = tx.splitCoins(borrowed, [toRaw(op.fill.amountQuote, funding.decimals)]);
      const [baseOut, quoteLeft, deepLeft] = tx.add(this.deepbook.swapQuoteForBase({
        poolKey: pair.poolKey, amount: op.fill.amountQuote,
        // fee-aware floor: on-chain output lands below the walked base by the taker
        // fee + lot rounding; minBaseOut accounts for that (fallback: legacy walk value)
        minOut: op.minBaseOut ?? op.fill.amountBase, quoteCoin: tradeIn, deepCoin,
      }));
      const [aggIn] = tx.splitCoins(baseOut, [op.aggQuote.amountIn]); // aborts if book moved
      const quoteFromAgg = await this.agg.buildLeg(tx, this.address, op.aggQuote, aggIn);
      tx.mergeCoins(quoteFromAgg, [quoteLeft, borrowed]); // borrow buffer remainder returns to repay
      repayCoin = quoteFromAgg;
      dust.push(baseOut, deepLeft);
    } else {
      const [aggIn] = tx.splitCoins(borrowed, [op.aggQuote.amountIn]);
      const baseFromAgg = await this.agg.buildLeg(tx, this.address, op.aggQuote, aggIn);
      const [baseLeft, quoteOut, deepLeft] = tx.add(this.deepbook.swapBaseForQuote({
        poolKey: pair.poolKey, amount: op.fill.amountBase,
        minOut: 0, // repay+profit-guard is the binding protection
        baseCoin: baseFromAgg, deepCoin,
      }));
      tx.mergeCoins(quoteOut, [borrowed]); // borrowed still holds remainder after split
      repayCoin = quoteOut;
      dust.push(baseLeft, deepLeft);
    }

    const leftover = tx.add(this.deepbook.returnQuote(fl.poolKey, fl.side, borrow, repayCoin, loan));
    // on-chain profit guard: abort unless >= guard amount remains
    const minProfitRaw = toRaw(
      Math.max(op.expectedProfitQuote * SETTINGS.profitGuardRatio, 0),
      funding.decimals,
    );
    const [guard] = tx.splitCoins(leftover, [minProfitRaw]);
    tx.transferObjects([guard, leftover, ...dust], this.address);
    return tx;
  }

  /** Returns "success" | "revert" | "error". DRY_RUN -> devInspect. */
  async execute(op: Opportunity): Promise<{ status: "success" | "revert" | "error"; detail: string }> {
    try {
      const tx = await this.buildTx(op);
      if (SETTINGS.dryRun || !this.keypair) {
        const r = await this.deepbook.client.devInspectTransactionBlock({
          sender: this.address, transactionBlock: tx as any,
        });
        const ok = r.effects.status.status === "success";
        return { status: ok ? "success" : "revert", detail: `DRY ${r.effects.status.error ?? "ok"}` };
      }
      const r = await this.deepbook.client.signAndExecuteTransaction({
        signer: this.keypair, transaction: tx,
        options: { showEffects: true, showBalanceChanges: true },
      });
      const ok = r.effects?.status.status === "success";
      return { status: ok ? "success" : "revert", detail: `${r.digest} ${r.effects?.status.error ?? ""}` };
    } catch (e) {
      return { status: "error", detail: String(e) };
    }
  }
}
