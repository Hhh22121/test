import type { BookLevel, TierFill } from "./types.ts";

/**
 * Round `amount` down to the nearest lot boundary.
 * The +1e-9 epsilon recovers fp drift on true multiples (same pattern as walkTiers).
 */
export function floorToLot(amount: number, lot: number): number {
  return Math.floor(amount / lot + 1e-9) * lot;
}

/**
 * Walk one side of the book and compute fill amounts per depth tier.
 * - levels: asks ascending or bids descending (as returned by deepbook.ts)
 * - side "ask": buying base with quote (amountQuote = quote spent)
 * - side "bid": selling base for quote (amountQuote = quote received)
 * - capQuote: max quote notional per trade (safety cap)
 * Returns one TierFill (or null) per tier, lot-rounded down, exact level-walk pricing.
 */
export function walkTiers(
  levels: BookLevel[],
  side: "ask" | "bid",
  tiersBps: number[],
  capQuote: number,
  lotSize: number,
  minSize: number,
): (TierFill | null)[] {
  if (levels.length === 0) return tiersBps.map(() => null);
  const best = levels[0]!.price;

  return tiersBps.map((bps) => {
    const limit = side === "ask" ? best * (1 + bps / 10_000) : best * (1 - bps / 10_000);
    // 1) total base available within tier + cap
    let base = 0;
    let quoteBudget = capQuote;
    for (const lv of levels) {
      if (side === "ask" ? lv.price > limit + 1e-12 : lv.price < limit - 1e-12) break;
      const maxBaseByCap = quoteBudget / lv.price;
      const take = Math.min(lv.quantity, maxBaseByCap);
      base += take;
      quoteBudget -= take * lv.price;
      if (quoteBudget <= 1e-12) break;
    }
    // 2) round down to lot, check min
    // The +1e-9 epsilon recovers fp drift on true integers. It assumes input
    // quantities are exact multiples of lotSize (DeepBook protocol invariant);
    // book data from other sources could round up one lot incorrectly.
    base = Math.floor(base / lotSize + 1e-9) * lotSize;
    if (base < minSize) return null;
    // 3) exact quote by re-walking with the rounded base amount
    let remaining = base;
    let quote = 0;
    for (const lv of levels) {
      const take = Math.min(lv.quantity, remaining);
      quote += take * lv.price;
      remaining -= take;
      if (remaining <= 1e-12) break;
    }
    return { tierBps: bps, amountBase: base, amountQuote: quote };
  });
}
