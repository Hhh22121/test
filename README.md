# DeepBook Arbitrage Bot

Automated Sui mainnet arbitrage bot that detects price inefficiencies between DeepBook V3 orderbooks (8 liquid pairs) and the rest of the market via 7K Protocol's MetaAg aggregator (quoting Bluefin 7K, Cetus, and FlowX). Atomic flashloan PTBs with on-chain profit guards ensure losses are bounded to gas on reverted trades.

## Setup

```bash
bun install
cp .env.example .env
# Edit .env with your settings (see below)
```

**Required environment variables:**
- `PRIVATE_KEY`: Sui private key (`suiprivkey...` format). Generate via `sui keytool generate ed25519 --word-length 12` and back it up securely.
- `SUI_RPC_URL` (optional): RPC endpoint (defaults to public `fullnode.mainnet.sui.io`). **Strongly recommended**: use a paid/private RPC — the public endpoint rate-limits (429s) within minutes of running.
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
3. **Calibration:** Run DRY_RUN for a few hours first. Check console `[stats]` lines — only go live when you see a meaningful success rate (e.g., ≥5% execution ratio). If most detected edges fail on simulation, raise `minNetProfit` in `src/config.ts` to filter phantom edges (aggregator quotes can overstate output ~2% on oracle-repriced routes due to Pyth price updates during route buildTx). Note: the `expectedProfitMixed` stat is *expected* profit in mixed quote units (USDC + SUI summed), not realized PnL.
4. Each reverted trade costs ~0.01–0.05 SUI in gas. Per-pair cooldown (3 reverts → 30s pause) caps the burn rate if the market is choppy.

## Settings Reference

Key tuning parameters in `src/config.ts` (defaults tuned for Sui mainnet):

| Setting | Type | Default | Notes |
|---------|------|---------|-------|
| `depthTiersBps` | number[] | `[0, 10, 30]` | Orderbook depth tiers (bps from mid); tier 0 = best level only |
| `capQuote` | object | `{USDC: 10000, SUI: 4000}` | Max quote per trade (human units); blocks runaway losses |
| `refreshMs` | number | `2500` | Pair loop cadence |
| `quoteTtlFireMs` | number | `3000` | Quote cache TTL for execution |
| `quoteTtlDetectMs` | number | `5000` | Quote cache TTL for opportunity detection |
| `aggTimeoutMs` | number | `1500` | Aggregator request timeout |
| `slippageBps` | number | `30` | Aggregator quote-comparison buffer (informational) |
| `composeSlippageBps` | number | `500` | PTB settle tolerance (~5% oracle drift during buildTx) |
| `minNetProfit` | number | `0` | Min profit threshold (human quote units, on top of gas); raise to filter false edges |
| `profitGuardRatio` | number | `0.3` | On-chain guard keeps ≥30% of expected profit |
| `gasBudgetSui` | number | `0.05` | Per-transaction gas budget |
| `gasEstimateSui` | number | `0.03` | Subtracted in profit calculation |
| `cooldownAfterReverts` | number | `3` | Reverts before per-pair cooldown kicks in |
| `cooldownMs` | number | `30000` | Cooldown duration after threshold |
| `triggerDebounceMs` | number | `500` | Event debounce to avoid rapid retries |
| `statsIntervalMs` | number | `60000` | Stats log interval |

## Smoke Tests

Quick sanity checks to verify the pipeline:

```bash
# Fetch and display 8 DeepBook orderbooks
bun run scripts/smoke-book.ts

# Fetch aggregator quotes for a sample route (SUI→USDC)
bun run scripts/smoke-quote.ts

# Build and devInspect a full arbitrage PTB (expected: revert at repay split with no real edge)
bun run scripts/smoke-arb.ts
```

All three should complete without errors; `smoke-arb.ts` expects a simulation revert (the on-chain composition pass confirms PTB structure is valid).

## Architecture

**Core modules:**
- **config**: pair/token registry, flashloan pool map, settings (see Settings Reference above), unit helpers
- **types**: shared TS interfaces (PairConfig, Book, CachedQuote, Opportunity…)
- **book**: pure depth-walk sizing math (`walkTiers`, `floorToLot`) — derives trade size from orderbook depth tiers
- **quoteCache**: two-band-TTL cache of aggregator quotes (≤3s usable to fire, ≤5s for detection only)
- **profit**: pure net-profit math and best-candidate selection
- **guards**: per-pair fire lock + revert cooldown (3 reverts → 30s)
- **deepbook**: DeepBook V3 SDK wrapper — orderbook fetch, whitelist/taker-fee/DEEP-fee info, flashloan + swap PTB leg builders
- **aggregator**: 7K MetaAg wrapper quoting bluefin7k/cetus/flowx in parallel (DeepBook excluded from routing), composes the agg swap leg into the PTB
- **detector**: compares DeepBook book fills vs cached aggregator quotes across direction × depth tier; fee-aware sizing
- **executor**: atomic PTB assembly — flashloan borrow, two swap legs, repay, on-chain profit guard; devInspect or sign+send
- **watcher**: cursor-based DeepBook fill-event polling, per-pair debounced triggers. *Note: v1 triggers on every fill (debounced 500ms); the spec's per-trade USD size threshold is not implemented yet.*
- **index**: main loop — staggered per-pair refresh, quote cache priming, trigger handling, stats

Design history and architectural rationale in `docs/superpowers/specs/` and `docs/superpowers/plans/`.
