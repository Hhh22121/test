// Builds a real arb PTB (direction buyOnDeepBook) sized at tier-0.
// Pass criterion: all legs execute; a revert at the repay split
// (InsufficientCoinBalance in the final commands) is EXPECTED for a
// no-edge roundtrip — fees make repay impossible without a real arb
// edge; only build-time errors or aborts before the repay (other than
// book-move aborts in the trade leg) indicate composition bugs.
import { DeepBook } from "../src/deepbook.ts";
import { LocalRouter } from "../src/router/localRouter.ts";
import { ROUTER_POOLS } from "../src/router/pools.ts";
import { Executor } from "../src/executor.ts";
import { walkTiers, floorToLot } from "../src/book.ts";
import { PAIRS, toRaw } from "../src/config.ts";

const ADDRESS = process.env.SMOKE_ADDRESS ?? "0x7777777777777777777777777777777777777777777777777777777777777777";
const poolKey = process.env.SMOKE_POOL ?? "SUI_USDC";
const pair = PAIRS.find((p) => p.poolKey === poolKey)!;
const db = new DeepBook(ADDRESS);
const agg = new LocalRouter(db.client);
const ex = new Executor(db, agg, null, ADDRESS);

// prime router pool state (all pools) before quoting
await Promise.all(ROUTER_POOLS.map((p) => agg.store.refreshPool(p)));

const book = await db.fetchBook(pair);
const [fill] = walkTiers(book.asks, "ask", [0], 1000, pair.lotSizeBase, pair.minSizeBase);
if (!fill) throw new Error("empty book tier");

// fee-aware effective base (same computation as the detector): taker fee + 2-lot shave
const takerFeeRate = await db.takerFeeRate(pair.poolKey);
const minBaseOut = floorToLot(fill.amountBase * (1 - takerFeeRate), pair.lotSizeBase) - 2 * pair.lotSizeBase;
if (minBaseOut < pair.minSizeBase) throw new Error("tier too small after fee shave");
const aggQuote = await agg.quoteBest(pair.base.type, pair.quote.type, toRaw(minBaseOut, pair.base.decimals));
if (!aggQuote) throw new Error("no agg quote");

// estimate DEEP fee cost in quote units (whitelisted pools -> 0)
const deepPerBase = await db.deepPerBase(pair, Math.max(pair.minSizeBase * 10, 1));
const deepBook = await db.fetchBook(PAIRS.find((p) => p.poolKey === (pair.quote.symbol === "USDC" ? "DEEP_USDC" : "DEEP_SUI"))!);
const deepMid = deepBook.bids[0] && deepBook.asks[0] ? (deepBook.bids[0].price + deepBook.asks[0].price) / 2 : 0;
const deepFeeQuote = deepPerBase * fill.amountBase * deepMid * 1.1;

console.log(`pair=${pair.poolKey} fill base=${fill.amountBase} quote=${fill.amountQuote} minBaseOut=${minBaseOut} aggIn=${aggQuote.amountIn} deepFeeQuote=${deepFeeQuote}`);
const result = await ex.execute({
  pair, direction: "buyOnDeepBook", fill, aggQuote, minBaseOut,
  expectedProfitQuote: 0, deepFeeQuote, detectedAt: Date.now(),
});
console.log(result);
