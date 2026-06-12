import type { SuiJsonRpcClient } from "@mysten/sui/jsonRpc";
import { normalizeCoinType } from "./router/decode.ts";
import type { RouterPool } from "./router/pools.ts";

export interface WatchedEventType {
  eventType: string;
  /** parsedJson field carrying the pool object id (default "pool_id") */
  poolIdField?: string;
  /** FlowX v2 `Swapped` carries NO pool id — resolve via coin_x/coin_y type strings */
  matchByCoinTypes?: boolean;
}

/** What an event identifies its pool by: object id, or (v2) coin type pair. */
export type PoolRef = { poolId: string } | { coinTypes: [string, string] };

/** Resolves a pool reference to the bot pairKeys it should trigger. */
export type PairResolver = (ref: PoolRef) => string[];

/**
 * Standard resolver:
 *  - DeepBook pools keep their 1:1 poolId -> poolKey mapping;
 *  - DEX pools fan out to EVERY pair whose quote paths traverse them
 *    (LocalRouter.pairsUsingPool);
 *  - coin-type refs (FlowX v2) match the single v2 pool in the universe —
 *    types are normalized so the on-chain no-0x form compares canonically.
 */
export function makePairResolver(opts: {
  deepbookPoolToPair: Map<string, string>;
  routerPools: RouterPool[];
  pairsUsingPool: (poolId: string) => string[];
}): PairResolver {
  return (ref) => {
    if ("poolId" in ref) {
      const dbPair = opts.deepbookPoolToPair.get(ref.poolId);
      return dbPair ? [dbPair] : opts.pairsUsingPool(ref.poolId);
    }
    const x = normalizeCoinType(ref.coinTypes[0]);
    const y = normalizeCoinType(ref.coinTypes[1]);
    const pool = opts.routerPools.find(
      (p) =>
        p.dex === "flowx_v2" &&
        normalizeCoinType(p.coinA) === x &&
        normalizeCoinType(p.coinB) === y,
    );
    return pool ? opts.pairsUsingPool(pool.poolId) : [];
  };
}

export class EventRouter {
  #lastTrigger = new Map<string, number>();
  constructor(
    private routes: WatchedEventType[],
    private resolve: PairResolver,
    private debounceMs: number,
  ) {}

  /** pairKeys to trigger for this event — deduped, debounced per pairKey. */
  route(ev: { type: string; parsedJson?: any }, now: number): string[] {
    const cfg = this.routes.find((t) => ev.type === t.eventType);
    if (!cfg) return [];

    let ref: PoolRef;
    if (cfg.matchByCoinTypes) {
      const x = ev.parsedJson?.coin_x;
      const y = ev.parsedJson?.coin_y;
      if (typeof x !== "string" || typeof y !== "string") return [];
      ref = { coinTypes: [x, y] };
    } else {
      const poolId = ev.parsedJson?.[cfg.poolIdField ?? "pool_id"];
      if (typeof poolId !== "string" || poolId.length === 0) return [];
      ref = { poolId };
    }

    const out: string[] = [];
    for (const pairKey of new Set(this.resolve(ref))) {
      const last = this.#lastTrigger.get(pairKey);
      if (last !== undefined && now - last < this.debounceMs) continue;
      this.#lastTrigger.set(pairKey, now);
      out.push(pairKey);
    }
    return out;
  }
}

export interface WatcherHandlers {
  /** Debounced pair trigger — the checkAndFire critical path. */
  onTrigger: (pairKey: string) => void;
  /**
   * Raw pre-debounce hook: called for EVERY fetched event BEFORE route().
   * State updates flow through here — they must never be debounced away
   * (a dropped reserve delta = wrong reserves until the next state poll).
   */
  onEvent?: (ev: { type: string; parsedJson?: any }) => void;
}

export class Watcher {
  #cursors = new Map<string, any>();
  #running = false;
  constructor(
    private client: SuiJsonRpcClient,
    private router: EventRouter,
    private eventTypes: WatchedEventType[],
    private handlers: WatcherHandlers,
    private pollMs = 1_500, // SETTINGS.watcherPollMs; avoids 429s on public RPC
  ) {}

  start(): void {
    this.#running = true;
    void this.#loop();
  }
  stop(): void { this.#running = false; }

  /** onEvent for every event (never debounced), then debounced pair triggers. */
  dispatch(events: { type: string; parsedJson?: any }[]): void {
    for (const ev of events) {
      try {
        this.handlers.onEvent?.(ev);
      } catch (e) {
        console.error(`watcher onEvent: ${e instanceof Error ? e.message : e}`);
      }
      for (const pairKey of this.router.route(ev, Date.now())) {
        this.handlers.onTrigger(pairKey);
      }
    }
  }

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
          this.dispatch(page.data as { type: string; parsedJson?: any }[]);
        } catch (e) {
          console.error(`watcher ${t.eventType}: ${e instanceof Error ? e.message : e}`);
        }
      }
      await new Promise((r) => setTimeout(r, this.pollMs));
    }
  }
}
