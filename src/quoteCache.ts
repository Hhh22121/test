import type { CachedQuote } from "./types.ts";

export interface CacheHit {
  quote: CachedQuote;
  estAmountOut: bigint;
  scaled: boolean;          // true if amountIn differs from the cached entry
  band: "fire" | "detect";
}

export class QuoteCache {
  #entries = new Map<string, CachedQuote[]>();
  #fireTtlMs: number;
  #detectTtlMs: number;

  constructor(opts: { fireTtlMs: number; detectTtlMs: number }) {
    this.#fireTtlMs = opts.fireTtlMs;
    this.#detectTtlMs = opts.detectTtlMs;
  }

  put(key: string, quotes: CachedQuote[]): void {
    this.#entries.set(key, quotes);
  }

  lookup(key: string, amountIn: bigint, now: number): CacheHit | null {
    const list = (this.#entries.get(key) ?? []).filter(
      // amountIn/amountOut > 0n guard divisions downstream (scaling here,
      // implied-price ratio in the detector) against degenerate cached entries
      (e) => now - e.quotedAt <= this.#detectTtlMs && e.amountIn > 0n && e.amountOut > 0n,
    );
    if (list.length === 0) return null;
    // nearest amountIn (ratio distance)
    let bestEntry = list[0]!;
    let bestDist = Infinity;
    for (const e of list) {
      const d = Math.abs(Math.log(Number(amountIn) / Number(e.amountIn)));
      if (d < bestDist) { bestDist = d; bestEntry = e; }
    }
    const scaled = bestEntry.amountIn !== amountIn;
    const estAmountOut = scaled
      ? (bestEntry.amountOut * amountIn) / bestEntry.amountIn
      : bestEntry.amountOut;
    const age = now - bestEntry.quotedAt;
    return {
      quote: bestEntry,
      estAmountOut,
      scaled,
      band: age <= this.#fireTtlMs ? "fire" : "detect",
    };
  }
}
