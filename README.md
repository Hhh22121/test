# DeepBook Arbitrage Bot

Automated Sui mainnet arbitrage bot that detects price inefficiencies between DeepBook V3 orderbooks (8 liquid pairs) and the rest of the market via a **local router** that quotes entirely from in-RAM pool state — no external HTTP aggregator. Atomic flashloan PTBs with on-chain profit guards ensure losses are bounded to gas on reverted trades.

## Setup

```bash
bun install
cp .env.example .env
# Edit .env with your settings (see below)
```

**Required environment variables:**
- `PRIVATE_KEY`: Sui private key (`suiprivkey...` format). Generate via `sui keytool generate ed25519 --word-length 12` and back it up securely.
- `SUI_RPC_URL` (optional): RPC endpoint (defaults to public `fullnode.mainnet.sui.io`). **Strongly recommended**: use a paid/private RPC — the public endpoint rate-limits (429s). The bot runs 4 event-stream cursors plus a state poll loop; on a public fullnode 429s are observed within minutes. Lower `watcherPollMs` on a private RPC.
- `DRY_RUN` (optional, default `true`): see *DRY_RUN and going live* below.

## Running

**Development (foreground):**
```bash
bun start
```

**Production (pm2 daemon):**
```bash
pm2 start ecosystem.config.cjs  # starts with DRY_RUN=true
pm2 logs deepbook-arb            # tail output
pm2 stop deepbook-arb            # pause
pm2 restart deepbook-arb         # restart
pm2 delete deepbook-arb          # stop and remove from pm2
```

Logs go to `logs/out.log` (stdout) and `logs/err.log` (stderr); pm2 creates the directory on first run.

## DRY_RUN and Going Live

**DRY_RUN=true** (default):
- devInspect transactions instead of signing.
- Full pipeline: detects edges, builds PTBs, runs simulation.
- Zero risk; safe to run 24/7.

**Going live** (DRY_RUN=false):
1. Fund the wallet with **1–2 SUI for gas** (no trading capital needed; flashloans fund all trades).
2. Set `DRY_RUN=false` in `.env`.
3. **Calibration:** Run DRY_RUN for a few hours first. Check console `[stats]` lines — only go live when you see a meaningful success rate (e.g., ≥5% execution ratio). If most detected edges fail on simulation, raise `minNetProfit` in `src/config.ts`. Note: `expectedProfitMixed` is *expected* profit in mixed quote units (USDC + SUI summed), not realized PnL.
4. Each reverted trade costs ~0.01–0.05 SUI in gas. Per-pair cooldown (3 reverts → 30 s pause) caps the burn rate if the market is choppy.

## Settings Reference

Key tuning parameters in `src/config.ts` (defaults tuned for Sui mainnet):

| Setting | Type | Default | Notes |
|---------|------|---------|-------|
| `depthTiersBps` | number[] | `[0, 10, 30]` | Orderbook depth tiers (bps from mid); tier 0 = best level only |
| `capQuote` | object | `{USDC: 10000, SUI: 4000}` | Max quote per trade (human units); blocks runaway losses |
| `refreshMs` | number | `2500` | Pair loop cadence (ms) |
| `quoteTtlFireMs` | number | `10000` | Quote cache TTL for execution: quotes with `quotedAt` older than this are not used to fire trades |
| `quoteTtlDetectMs` | number | `30000` | Quote cache TTL for opportunity detection: quotes older than this are not used for detection either |
| `statePollMs` | number | `10000` | Pool-state RPC poll interval (ms); round-robins across all 12 router pools |
| `stateDetectMs` | number | `30000` | Hard gate: `quotePath` returns no quote if any pool state on the route is older than this |
| `tickWindow` | number | `30` | Initialized-tick cache window: ticks each side of tickCurrent loaded per CLMM pool |
| `watcherPollMs` | number | `1500` | Watcher round sleep (ms): 4 event streams × this ≈ worst-case event latency; 1.5 s on public RPC, lower on private |
| `slippageBps` | number | `30` | Route last-hop min-out: `buildLeg` asserts out ≥ quoted × (1 − slippageBps/10000) |
| `minNetProfit` | number | `0` | Min profit threshold (human quote units, on top of gas); raise to filter false edges |
| `profitGuardRatio` | number | `0.3` | On-chain guard keeps ≥30% of expected profit |
| `gasBudgetSui` | number | `0.05` | Per-transaction gas budget |
| `gasEstimateSui` | number | `0.03` | Subtracted in profit calculation |
| `cooldownAfterReverts` | number | `3` | Reverts before per-pair cooldown kicks in |
| `cooldownMs` | number | `30000` | Cooldown duration after threshold (ms) |
| `triggerDebounceMs` | number | `500` | Event debounce to avoid rapid retries (ms) |
| `statsIntervalMs` | number | `60000` | Stats log interval (ms) |

## Smoke Tests

Quick sanity checks to verify the pipeline:

```bash
# Fetch and display 8 DeepBook orderbooks
bun run scripts/smoke-book.ts

# Fetch + decode all 12 router pools from mainnet; assert coinA/coinB order matches config
bun run scripts/smoke-pools.ts

# Per-DEX swap-leg devInspect smoke: Cetus, FlowX v2, FlowX v3 (expect 3/3 pass)
bun run scripts/smoke-legs.ts

# Live 0.1% accuracy gate: local-router amountOut vs on-chain devInspect (takes minutes)
bun run scripts/smoke-accuracy.ts

# Build and devInspect a full arbitrage PTB (expect revert at repay — no real edge)
bun run scripts/smoke-arb.ts
```

`smoke-arb.ts` expects a simulation revert at the repay split; all other scripts should complete without errors.

## Architecture

**Core modules:**
- **config**: pair/token registry, flashloan pool map, settings (see Settings Reference above), unit helpers
- **types**: shared TS interfaces (PairConfig, Book, CachedQuote, Opportunity, RouterLike…)
- **book**: pure depth-walk sizing math (`walkTiers`, `floorToLot`) — derives trade size from orderbook depth tiers
- **quoteCache**: two-band-TTL cache of local-router quotes (≤10 s usable to fire, ≤30 s for detection only)
- **profit**: pure net-profit math and best-candidate selection
- **guards**: per-pair fire lock + revert cooldown (3 reverts → 30 s)
- **deepbook**: DeepBook V3 SDK wrapper — orderbook fetch, whitelist/taker-fee/DEEP-fee info, flashloan + swap PTB leg builders
- **router/**: local router subsystem (see below)
- **detector**: compares DeepBook book fills vs cached local-router quotes across direction × depth tier; fee-aware sizing
- **executor**: atomic PTB assembly — flashloan borrow, two swap legs, repay, on-chain profit guard; devInspect or sign+send
- **watcher**: cursor-based event polling for 4 event streams (DeepBook fills + Cetus/FlowX v2/FlowX v3 swaps); pre-debounce `onEvent` hook updates pool state; per-pair debounced `onTrigger` fires the critical path
- **index**: main loop — staggered per-pair refresh, quote cache priming, trigger handling, stats

### Local Router

The local router (`src/router/`) replaces the external HTTP aggregator entirely. It quotes from in-RAM pool state using pure-bigint math.

**Pool universe (12 curated pools):**
- Cetus CLMM: 2× USDC/SUI, 2× DEEP/SUI, 1× DEEP/USDC, 2× WAL/SUI, 1× IKA/SUI, 1× NS/SUI
- FlowX v2 AMM: 1× SUI/USDC
- FlowX v3 CLMM: 1× SUI/USDC, 1× USDT/USDC (routing reference only; never on a bot-token path)

**≤3-hop precomputed paths:** `enumeratePaths` (graph.ts) pre-builds all acyclic paths up to 3 hops at construction time. `bestRoute` (quote.ts) picks the highest-output path for a given amountIn using the in-RAM state.

**quotedAt semantics:** `CachedQuote.quotedAt` is the oldest `fetchedAt` timestamp across all pools on the winning route. The two-band TTL (10 s fire / 30 s detect) directly reflects pool-state staleness, not an HTTP round-trip age.

**State updates — event-driven + poll fallback:**
- **4 event streams** (pre-debounce, via `onEvent`): DeepBook `OrderFilled`, Cetus `SwapEvent`, FlowX v2 `Swapped`, FlowX v3 `Swap`. Every DEX swap event calls `applySwapEvent` to update in-RAM reserves/sqrtPrice/tick before the debounce filter runs — a dropped reserve delta would mean wrong reserves until the next poll.
  - Cetus: updates sqrtPriceX64 + tickCurrent; accumulates crossing liquidityNet deltas from cached ticks.
  - FlowX v2: reserve deltas from `amount_x_in/out` / `amount_y_in/out`.
  - FlowX v3: full post-swap state from the event (sqrtPrice, liquidity, tick).
- **~10 s poll fallback:** a round-robin `setInterval` refreshes one pool per tick (interval = `statePollMs / numPools`), so each of the 12 pools is refreshed from RPC roughly every `statePollMs` (10 s) regardless of event activity.
- **Staleness bands:** `quotedAt` = oldest pool-state `fetchedAt` on the route. `quoteTtlFireMs = 10 s` gates execution; `quoteTtlDetectMs = 30 s` gates detection. `stateDetectMs = 30 s` hard-gates quoting: `quotePath` returns null if any pool on the route is older.

**Tick window:** CLMM pools cache `SETTINGS.tickWindow = 30` initialized ticks each side of `tickCurrent`. A quote that walks outside this window returns `insufficientTickData` (null quote for that path) and invalidates the pool's tick directory, so the next `refreshPool` re-discovers it (picking up ticks initialized after startup). If a swap event moves `tickCurrent` outside the cached window the pool is marked dirty; the next `refreshPool` re-fetches the window from the cached directory.

**SEND caveat:** SEND has no viable DEX pool in the router universe. `SEND_USDC` paths are empty at construction; the startup routability log prints `[router] SEND: NOT routable` — this is expected. The DeepBook SEND_USDC pair still appears in `PAIRS` and participates in the book loop, but `quoteBest` always returns null for SEND directions.

Design history and architectural rationale in `docs/superpowers/specs/` and `docs/superpowers/plans/`.
