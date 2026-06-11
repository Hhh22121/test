import { walkTiers } from "./book.ts";
import { netProfitQuote, pickBest } from "./profit.ts";
import { toRaw, toHuman } from "./config.ts";
import type { QuoteCache } from "./quoteCache.ts";
import type { Book, Direction, Opportunity, PairConfig } from "./types.ts";

export interface DetectorCtx {
  now: number;
  gasQuote: number;        // gas in quote-token human units
  deepPerBase: number;     // DEEP per base unit traded (0 if whitelisted)
  deepPriceQuote: number;  // DEEP price in quote token
  capQuote: number;
  tiersBps: number[];
  minNetProfit: number;
}

export interface DetectedOpportunity extends Opportunity {
  net: number;
  cacheBand: "fire" | "detect";
  scaled: boolean;        // cached quote was for a different amount than desired
  desiredAggIn: bigint;   // exact raw amountIn the agg leg should be quoted/built at
}

export function findOpportunity(
  pair: PairConfig, book: Book, cache: QuoteCache, ctx: DetectorCtx,
): DetectedOpportunity | null {
  const candidates: DetectedOpportunity[] = [];

  for (const direction of ["buyOnDeepBook", "sellOnDeepBook"] as Direction[]) {
    const side = direction === "buyOnDeepBook" ? "ask" : "bid";
    const levels = side === "ask" ? book.asks : book.bids;
    const fills = walkTiers(levels, side, ctx.tiersBps, ctx.capQuote, pair.lotSizeBase, pair.minSizeBase);

    for (const fill of fills) {
      if (!fill) continue;
      const baseRaw = toRaw(fill.amountBase, pair.base.decimals);
      const key = `${pair.poolKey}:${direction}`;
      const hit = direction === "buyOnDeepBook"
        ? cache.lookup(key, baseRaw, ctx.now)
        : cache.lookup(key, toRaw(fill.amountQuote, pair.quote.decimals), ctx.now);
      if (!hit) continue;

      const deepFeeQuote = fill.amountBase * ctx.deepPerBase * ctx.deepPriceQuote * 1.05;
      let net: number;
      let desiredAggIn: bigint;
      if (direction === "buyOnDeepBook") {
        desiredAggIn = baseRaw;
        const aggOutQuote = toHuman(hit.estAmountOut, pair.quote.decimals);
        net = netProfitQuote(direction, { bookQuote: fill.amountQuote, aggQuote: aggOutQuote, deepFeeQuote, gasQuote: ctx.gasQuote });
      } else {
        // cached entry: quote->base. Need agg base out >= fill.amountBase.
        // Estimated quote needed = amountIn scaled so estOut == fill.amountBase.
        const estBaseOut = toHuman(hit.estAmountOut, pair.base.decimals);
        if (estBaseOut <= 0) continue;
        // price ratio MUST come from the raw cached entry (hit.quote), not the
        // lookup-scaled estAmountOut — scaling both sides would corrupt the ratio
        const quoteNeeded = (toHuman(hit.quote.amountIn, pair.quote.decimals) * fill.amountBase) / toHuman(hit.quote.amountOut, pair.base.decimals);
        desiredAggIn = toRaw(quoteNeeded, pair.quote.decimals);
        net = netProfitQuote(direction, { bookQuote: fill.amountQuote, aggQuote: quoteNeeded, deepFeeQuote, gasQuote: ctx.gasQuote });
      }
      // scaled = cached entry's size differs from the desired agg input by >0.1%
      // (relative tolerance, NOT exact bigint equality: desiredAggIn goes through
      // float ratio math for sellOnDeepBook and can be off by a few raw units;
      // and the sell-direction cache LOOKUP key amount is fill.amountQuote, which
      // legitimately differs from desiredAggIn, so hit.scaled must not be used here)
      const relDiff = Math.abs(Number(hit.quote.amountIn - desiredAggIn)) / Math.max(Number(desiredAggIn), 1);
      candidates.push({
        pair, direction, fill, aggQuote: hit.quote, deepFeeQuote,
        expectedProfitQuote: net + ctx.gasQuote, // guard baseline excludes gas (gas paid from gas coin)
        detectedAt: ctx.now, net, cacheBand: hit.band,
        scaled: relDiff > 0.001,
        desiredAggIn,
      });
    }
  }
  return pickBest(candidates, ctx.minNetProfit);
}
