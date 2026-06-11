// Builds a real arb PTB (direction buyOnDeepBook) sized at tier-0 with profit
// guard forced to 0 so it should SUCCEED in devInspect even with no real edge.
// Runs for SUI_USDC (DEEP-fee pool) — exercises the DEEP fee leg too.
import { DeepBook } from "../src/deepbook.ts";
import { Aggregator } from "../src/aggregator.ts";
import { Executor } from "../src/executor.ts";
import { walkTiers } from "../src/book.ts";
import { PAIRS, toRaw } from "../src/config.ts";

const ADDRESS = process.env.SMOKE_ADDRESS ?? "0x0000000000000000000000000000000000000000000000000000000000000000";
const poolKey = process.env.SMOKE_POOL ?? "SUI_USDC";
const pair = PAIRS.find((p) => p.poolKey === poolKey)!;
const db = new DeepBook(ADDRESS);
const agg = new Aggregator();
const ex = new Executor(db, agg, null, ADDRESS);

const book = await db.fetchBook(pair);
const [fill] = walkTiers(book.asks, "ask", [0], 1000, pair.lotSizeBase, pair.minSizeBase);
if (!fill) throw new Error("empty book tier");
const aggQuote = await agg.quoteBest(pair.base.type, pair.quote.type, toRaw(fill.amountBase, pair.base.decimals));
if (!aggQuote) throw new Error("no agg quote");

// estimate DEEP fee cost in quote units (whitelisted pools -> 0)
const deepPerBase = await db.deepPerBase(pair, Math.max(pair.minSizeBase * 10, 1));
const deepBook = await db.fetchBook(PAIRS.find((p) => p.poolKey === (pair.quote.symbol === "USDC" ? "DEEP_USDC" : "DEEP_SUI"))!);
const deepMid = deepBook.bids[0] && deepBook.asks[0] ? (deepBook.bids[0].price + deepBook.asks[0].price) / 2 : 0;
const deepFeeQuote = deepPerBase * fill.amountBase * deepMid * 1.1;

console.log(`pair=${pair.poolKey} fill base=${fill.amountBase} quote=${fill.amountQuote} aggIn=${aggQuote.amountIn} deepFeeQuote=${deepFeeQuote}`);
const result = await ex.execute({
  pair, direction: "buyOnDeepBook", fill, aggQuote,
  expectedProfitQuote: 0, deepFeeQuote, detectedAt: Date.now(),
});
console.log(result);
