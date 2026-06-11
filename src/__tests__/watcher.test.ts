import { describe, expect, test } from "bun:test";
import { EventRouter } from "../watcher.ts";

describe("EventRouter", () => {
  const router = () => new EventRouter(
    [{ eventType: "0xdb::order_info::OrderFilled", poolIdField: "pool_id" }],
    new Map([["0xpool1", "SUI_USDC"]]),
    500,
  );
  test("maps event with known pool id to pair", () => {
    const r = router();
    expect(r.route({ type: "0xdb::order_info::OrderFilled", parsedJson: { pool_id: "0xpool1" } }, 0)).toBe("SUI_USDC");
  });
  test("unknown pool -> null", () => {
    const r = router();
    expect(r.route({ type: "0xdb::order_info::OrderFilled", parsedJson: { pool_id: "0xother" } }, 0)).toBeNull();
  });
  test("debounce: second event within window -> null", () => {
    const r = router();
    expect(r.route({ type: "0xdb::order_info::OrderFilled", parsedJson: { pool_id: "0xpool1" } }, 0)).toBe("SUI_USDC");
    expect(r.route({ type: "0xdb::order_info::OrderFilled", parsedJson: { pool_id: "0xpool1" } }, 300)).toBeNull();
    expect(r.route({ type: "0xdb::order_info::OrderFilled", parsedJson: { pool_id: "0xpool1" } }, 600)).toBe("SUI_USDC");
  });
});
