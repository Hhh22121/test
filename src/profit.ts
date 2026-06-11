import type { Direction } from "./types.ts";

export function netProfitQuote(
  direction: Direction,
  x: { bookQuote: number; aggQuote: number; deepFeeQuote: number; gasQuote: number },
): number {
  const gross = direction === "buyOnDeepBook"
    ? x.aggQuote - x.bookQuote
    : x.bookQuote - x.aggQuote;
  return gross - x.deepFeeQuote - x.gasQuote;
}

export function pickBest<T extends { net: number }>(candidates: T[], minNet: number): T | null {
  let best: T | null = null;
  for (const c of candidates) {
    if (c.net > minNet && (!best || c.net > best.net)) best = c;
  }
  return best;
}
