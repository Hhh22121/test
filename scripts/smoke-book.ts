import { DeepBook } from "../src/deepbook.ts";
import { PAIRS } from "../src/config.ts";

const db = new DeepBook("0x0000000000000000000000000000000000000000000000000000000000000000");
for (const pair of PAIRS) {
  const book = await db.fetchBook(pair, 5);
  const wl = await db.isWhitelisted(pair.poolKey);
  console.log(
    pair.poolKey.padEnd(10),
    `bid ${book.bids[0]?.price} ask ${book.asks[0]?.price}`,
    `levels ${book.bids.length}/${book.asks.length}`,
    wl ? "whitelisted" : "DEEP-fee",
  );
}
