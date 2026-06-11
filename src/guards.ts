export class PairGuard {
  #locked = new Set<string>();
  #reverts = new Map<string, number>();
  #cooldownUntil = new Map<string, number>();
  #maxReverts: number;
  #cooldownMs: number;

  constructor(opts: { maxReverts: number; cooldownMs: number }) {
    this.#maxReverts = opts.maxReverts;
    this.#cooldownMs = opts.cooldownMs;
  }

  tryAcquire(pair: string, now: number): boolean {
    if (this.#locked.has(pair)) return false;
    if ((this.#cooldownUntil.get(pair) ?? 0) > now) return false;
    this.#locked.add(pair);
    return true;
  }
  release(pair: string): void { this.#locked.delete(pair); }

  onRevert(pair: string, now: number): void {
    const n = (this.#reverts.get(pair) ?? 0) + 1;
    this.#reverts.set(pair, n);
    if (n >= this.#maxReverts) {
      this.#cooldownUntil.set(pair, now + this.#cooldownMs);
      this.#reverts.set(pair, 0);
    }
  }
  onSuccess(pair: string): void { this.#reverts.set(pair, 0); }
}
