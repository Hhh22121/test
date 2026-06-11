import type { SuiJsonRpcClient } from "@mysten/sui/jsonRpc";

export interface WatchedEventType { eventType: string; poolIdField: string }

export class EventRouter {
  #lastTrigger = new Map<string, number>();
  constructor(
    private eventTypes: WatchedEventType[],
    private poolToPair: Map<string, string>,
    private debounceMs: number,
  ) {}
  route(ev: { type: string; parsedJson?: any }, now: number): string | null {
    const cfg = this.eventTypes.find((t) => ev.type === t.eventType);
    if (!cfg) return null;
    const poolId = ev.parsedJson?.[cfg.poolIdField];
    const pairKey = poolId && this.poolToPair.get(poolId);
    if (!pairKey) return null;
    const last = this.#lastTrigger.get(pairKey);
    if (last !== undefined && now - last < this.debounceMs) return null;
    this.#lastTrigger.set(pairKey, now);
    return pairKey;
  }
}

export class Watcher {
  #cursors = new Map<string, any>();
  #running = false;
  constructor(
    private client: SuiJsonRpcClient,
    private router: EventRouter,
    private eventTypes: WatchedEventType[],
    private onTrigger: (pairKey: string) => void,
    private pollMs = 400,
  ) {}

  start(): void {
    this.#running = true;
    void this.#loop();
  }
  stop(): void { this.#running = false; }

  /** Seed a cursor at the NEWEST event so the ascending loop starts from "now".
   *  (cursor:null + ascending would start at genesis and crawl years of history.) */
  async #seedCursor(t: WatchedEventType): Promise<void> {
    const page = await this.client.queryEvents({
      query: { MoveEventType: t.eventType },
      order: "descending",
      limit: 1,
    });
    if (page.nextCursor) this.#cursors.set(t.eventType, page.nextCursor);
  }

  async #loop(): Promise<void> {
    while (this.#running) {
      for (const t of this.eventTypes) {
        try {
          if (!this.#cursors.has(t.eventType)) {
            await this.#seedCursor(t); // first round, or retry after a failed seed
            continue; // process events from the next round onward
          }
          const page = await this.client.queryEvents({
            query: { MoveEventType: t.eventType },
            cursor: this.#cursors.get(t.eventType),
            order: "ascending",
            limit: 50,
          });
          if (page.nextCursor) this.#cursors.set(t.eventType, page.nextCursor);
          for (const ev of page.data) {
            const pairKey = this.router.route(ev as any, Date.now());
            if (pairKey) this.onTrigger(pairKey);
          }
        } catch (e) {
          console.error(`watcher ${t.eventType}:`, e);
        }
      }
      await new Promise((r) => setTimeout(r, this.pollMs));
    }
  }
}
