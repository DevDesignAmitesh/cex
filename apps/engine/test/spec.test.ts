// SPEC TESTS - how the engine SHOULD behave.
//
// `test(...)`         = correct today, must stay correct.
// `test.failing(...)` = KNOWN BUG (numbers refer to claude-data/cex-architecture-review.md).
//                       Bun reports these as passing while the bug exists. When a
//                       fix lands, the test starts "unexpectedly passing" and fails
//                       the run -> change it to `test(...)` in the same commit.
import { beforeEach, describe, expect, test } from "bun:test";
import {
  addBalance,
  cancelOrder,
  DEFAULT_AXIS,
  DEFAULT_INR,
  ensureUsers,
  getBalance,
  getDepth,
  getOrders,
  consistencyViolations,
  invariantViolations,
  placeOrder,
  resetEngine,
  state,
  totals,
} from "./helpers";
import { randomSequence } from "./scenarios";

const bal = (u: string) => state().BALANCES[u];
const ordersOf = (id: string) => state().ORDERS.filter((o: any) => o.id === id);
const lastOrder = (id: string) => ordersOf(id).at(-1);
const asks = () => state().USERORDERBOOK.AXIS.asks;
const bids = () => state().USERORDERBOOK.AXIS.bids;

beforeEach(resetEngine);

describe("resting limit orders", () => {
  test("limit buy rests and locks price*qty INR", () => {
    const r: any = placeOrder({ userId: "alice", orderId: "a1", side: "BUY", price: 100, qty: 10 });
    expect(r.ok).toBe(true);
    expect(bids()[100].totalQuantity).toBe(10);
    expect(bal("alice").INR).toEqual({ total: DEFAULT_INR, locked: 1000 });
    expect(lastOrder("a1").status).toBe("OPEN");
  });

  test("limit sell rests and locks qty AXIS", () => {
    placeOrder({ userId: "bob", orderId: "b1", side: "SELL", price: 100, qty: 10 });
    expect(asks()[100].totalQuantity).toBe(10);
    expect(bal("bob").AXIS).toEqual({ total: DEFAULT_AXIS, locked: 10 });
  });

  test("rejects insufficient INR / AXIS", () => {
    expect((placeOrder({ userId: "a", orderId: "1", side: "BUY", price: 1000, qty: 11 }) as any).ok).toBe(false);
    expect((placeOrder({ userId: "b", orderId: "2", side: "SELL", price: 1, qty: 1001 }) as any).ok).toBe(false);
  });

  test("rejects zero price or zero qty", () => {
    expect((placeOrder({ userId: "a", orderId: "1", side: "BUY", price: 0, qty: 1 }) as any).ok).toBe(false);
    expect((placeOrder({ userId: "a", orderId: "2", side: "BUY", price: 1, qty: 0 }) as any).ok).toBe(false);
  });

  test.failing("#7 rejects negative qty", () => {
    const r: any = placeOrder({ userId: "a", orderId: "1", side: "SELL", price: 100, qty: -10 });
    expect(r.ok).toBe(false);
  });

  test.failing("#7 rejects negative price", () => {
    const r: any = placeOrder({ userId: "a", orderId: "1", side: "BUY", price: -100, qty: 10 });
    expect(r.ok).toBe(false);
  });
});

describe("matching", () => {
  test("exact full fill moves balances at the maker price", () => {
    placeOrder({ userId: "bob", orderId: "b1", side: "SELL", price: 100, qty: 10 });
    const r: any = placeOrder({ userId: "alice", orderId: "a1", side: "BUY", price: 100, qty: 10 });
    expect(r.ok).toBe(true);
    expect(r.data.data.status).toBe("FILLED");
    expect(bal("alice").INR.total).toBe(DEFAULT_INR - 1000);
    expect(bal("alice").AXIS.total).toBe(DEFAULT_AXIS + 10);
    expect(bal("bob").INR.total).toBe(DEFAULT_INR + 1000);
    expect(bal("bob").AXIS.total).toBe(DEFAULT_AXIS - 10);
    expect(asks()[100]).toBeUndefined();
    expect(state().USERORDERBOOK.AXIS.lastTradedPrice).toBe(100);
  });

  test("buyer crossing above best ask pays the maker price", () => {
    placeOrder({ userId: "bob", orderId: "b1", side: "SELL", price: 90, qty: 5 });
    placeOrder({ userId: "alice", orderId: "a1", side: "BUY", price: 100, qty: 5 });
    expect(bal("alice").INR.total).toBe(DEFAULT_INR - 450);
  });

  test("partial taker: maker level keeps the rest", () => {
    placeOrder({ userId: "bob", orderId: "b1", side: "SELL", price: 100, qty: 10 });
    placeOrder({ userId: "alice", orderId: "a1", side: "BUY", price: 100, qty: 4 });
    expect(asks()[100].totalQuantity).toBe(6);
  });

  test.failing("#1 second taker is filled by the NEXT maker in the queue, not the first again", () => {
    placeOrder({ userId: "m1", orderId: "m1-o", side: "SELL", price: 100, qty: 5 });
    placeOrder({ userId: "m2", orderId: "m2-o", side: "SELL", price: 100, qty: 5 });
    placeOrder({ userId: "t1", orderId: "t1-o", side: "BUY", price: 100, qty: 5 });
    placeOrder({ userId: "t2", orderId: "t2-o", side: "BUY", price: 100, qty: 5 });
    expect(bal("m1").AXIS.total).toBe(DEFAULT_AXIS - 5);
    expect(bal("m2").AXIS.total).toBe(DEFAULT_AXIS - 5);
  });

  test.failing("#1 a filled maker is removed from the price level's queue", () => {
    placeOrder({ userId: "m1", orderId: "m1-o", side: "SELL", price: 100, qty: 5 });
    placeOrder({ userId: "m2", orderId: "m2-o", side: "SELL", price: 100, qty: 5 });
    placeOrder({ userId: "t1", orderId: "t1-o", side: "BUY", price: 100, qty: 5 });
    expect(asks()[100].users.map((u: any) => u.id)).toEqual(["m2"]);
  });

  test.failing("#2 maker order status becomes FILLED / PARTIAL_FILLED", () => {
    placeOrder({ userId: "bob", orderId: "b1", side: "SELL", price: 100, qty: 10 });
    placeOrder({ userId: "alice", orderId: "a1", side: "BUY", price: 100, qty: 4 });
    expect(lastOrder("b1").status).toBe("PARTIAL_FILLED");
    expect(lastOrder("b1").filledQty).toBe(4);
  });

  test.failing("#3 one fill per maker, each with that maker's quantity", () => {
    placeOrder({ userId: "m1", orderId: "m1-o", side: "SELL", price: 100, qty: 3 });
    placeOrder({ userId: "m2", orderId: "m2-o", side: "SELL", price: 100, qty: 7 });
    placeOrder({ userId: "t1", orderId: "t1-o", side: "BUY", price: 100, qty: 10 });
    const fills = state().FILLS.map((f: any) => [f.makerOrderId, f.filledQty]);
    expect(fills).toEqual([
      ["m1-o", 3],
      ["m2-o", 7],
    ]);
  });

  test.failing("#9 partial fill keeps a single order record per orderId", () => {
    placeOrder({ userId: "bob", orderId: "b1", side: "SELL", price: 100, qty: 10 });
    placeOrder({ userId: "alice", orderId: "a1", side: "BUY", price: 100, qty: 15 });
    expect(ordersOf("a1").length).toBe(1);
    expect(lastOrder("a1")).toMatchObject({ qty: 15, filledQty: 10, status: "PARTIAL_FILLED" });
  });

  test.failing("#10 best ask is the LOWEST price even with fractional prices", () => {
    placeOrder({ userId: "m1", orderId: "m1-o", side: "SELL", price: 10.5, qty: 1 });
    placeOrder({ userId: "m2", orderId: "m2-o", side: "SELL", price: 10.2, qty: 1 });
    placeOrder({ userId: "t1", orderId: "t1-o", side: "BUY", price: 11, qty: 1 });
    expect(bal("m2").AXIS.total).toBe(DEFAULT_AXIS - 1);
  });

  test.failing("#12 an order does not match the same user's resting order", () => {
    placeOrder({ userId: "alice", orderId: "a1", side: "SELL", price: 100, qty: 5 });
    placeOrder({ userId: "alice", orderId: "a2", side: "BUY", price: 100, qty: 5 });
    expect(state().FILLS.length).toBe(0);
  });
});

describe("locks", () => {
  test.failing("#4 a match does not wipe the lock of another resting order", () => {
    placeOrder({ userId: "alice", orderId: "a-rest", side: "BUY", price: 50, qty: 10 }); // locks 500
    placeOrder({ userId: "bob", orderId: "b1", side: "SELL", price: 100, qty: 1 });
    placeOrder({ userId: "alice", orderId: "a-take", side: "BUY", price: 100, qty: 1 });
    expect(bal("alice").INR.locked).toBe(500);
  });
});

describe("cancel", () => {
  test("unknown order -> error", () => {
    expect((cancelOrder("alice", "nope") as any).ok).toBe(false);
  });

  test("cannot cancel someone else's order", () => {
    placeOrder({ userId: "alice", orderId: "a1", side: "BUY", price: 100, qty: 10 });
    expect((cancelOrder("mallory", "a1") as any).ok).toBe(false);
  });

  test.failing("#5 cancel removes the order from the book", () => {
    placeOrder({ userId: "alice", orderId: "a1", side: "BUY", price: 100, qty: 10 });
    cancelOrder("alice", "a1");
    expect(bids()[100]).toBeUndefined();
  });

  test.failing("#5 cancel releases the locked balance", () => {
    placeOrder({ userId: "alice", orderId: "a1", side: "BUY", price: 100, qty: 10 });
    cancelOrder("alice", "a1");
    expect(bal("alice").INR.locked).toBe(0);
  });

  test.failing("#5 cancelled order is CANCELLED and cannot be cancelled twice", () => {
    placeOrder({ userId: "alice", orderId: "a1", side: "BUY", price: 100, qty: 10 });
    cancelOrder("alice", "a1");
    expect(lastOrder("a1").status).toBe("CANCELLED");
    expect((cancelOrder("alice", "a1") as any).ok).toBe(false);
  });

  test.failing("#5 cancel emits exactly one cancel_order event", () => {
    placeOrder({ userId: "alice", orderId: "a1", side: "BUY", price: 100, qty: 10 });
    globalThis.__published.length = 0;
    cancelOrder("alice", "a1");
    const cancels = globalThis.__published.filter((p: any) => p.data?.data?.type === "cancel_order");
    expect(cancels.length).toBe(1);
  });

  test.failing("#6 a taker filling across two levels never emits cancel_order", () => {
    placeOrder({ userId: "m1", orderId: "m1-o", side: "SELL", price: 100, qty: 5 });
    placeOrder({ userId: "m2", orderId: "m2-o", side: "SELL", price: 101, qty: 5 });
    placeOrder({ userId: "t1", orderId: "t1-o", side: "BUY", price: 101, qty: 10 });
    const cancels = globalThis.__published.filter((p: any) => p.data?.data?.type === "cancel_order");
    expect(cancels.length).toBe(0);
  });
});

describe("market orders", () => {
  const seedLtp10 = () => {
    placeOrder({ userId: "bob", orderId: "b0", side: "SELL", price: 10, qty: 1 });
    placeOrder({ userId: "carol", orderId: "c0", side: "BUY", price: 10, qty: 1 });
  };

  test("market order into an empty book is rejected", () => {
    expect((placeOrder({ userId: "a", orderId: "1", side: "BUY", type: "MARKET", price: 0, qty: 5 }) as any).ok).toBe(false);
  });

  test("market order without price or qty is rejected", () => {
    expect((placeOrder({ userId: "a", orderId: "1", side: "BUY", type: "MARKET", price: 0, qty: 0 }) as any).ok).toBe(false);
  });

  test.failing("#8 market buy by qty fills at the ask and charges qty*price", () => {
    seedLtp10();
    placeOrder({ userId: "bob", orderId: "b1", side: "SELL", price: 10, qty: 100 });
    // 5 * 10 = 50 INR; with qty^2 locking this needs 5*50=250 -> fine, so use a
    // size where the buggy lock (qty*total) exceeds the balance but the real cost does not.
    const r: any = placeOrder({ userId: "alice", orderId: "a1", side: "BUY", type: "MARKET", price: 0, qty: 40 });
    expect(r.ok).toBe(true);
    expect(bal("alice").INR.total).toBe(DEFAULT_INR - 400);
    expect(bal("alice").AXIS.total).toBe(DEFAULT_AXIS + 40);
  });

  test.failing("#8 market sell by qty matches the best bid", () => {
    seedLtp10();
    placeOrder({ userId: "carol", orderId: "c1", side: "BUY", price: 10, qty: 10 });
    const r: any = placeOrder({ userId: "alice", orderId: "a1", side: "SELL", type: "MARKET", price: 0, qty: 3 });
    expect(r.ok).toBe(true);
    expect(bal("alice").INR.total).toBe(DEFAULT_INR + 30);
  });

  test.failing("#8 market buy never drives a level's quantity negative", () => {
    seedLtp10();
    placeOrder({ userId: "bob", orderId: "b1", side: "SELL", price: 10, qty: 2 });
    placeOrder({ userId: "alice", orderId: "a1", side: "BUY", type: "MARKET", price: 50, qty: 0 }); // wants 5
    for (const l of Object.values(asks()) as any[]) expect(l.totalQuantity).toBeGreaterThanOrEqual(0);
    expect(bal("bob").AXIS.total).toBeGreaterThanOrEqual(DEFAULT_AXIS - 3);
  });
});

describe("read APIs", () => {
  test("default balance is 10000 INR / 1000 AXIS", () => {
    const r: any = getBalance("new-user");
    expect(r.data.data).toEqual({ AXIS: { locked: 0, total: 1000 }, INR: { locked: 0, total: 10000 } });
  });

  test("deposit adds INR", () => {
    addBalance("alice", 25000);
    expect(bal("alice").INR.total).toBe(DEFAULT_INR + 25000);
  });

  test("depth for INR-AXIS returns the book", () => {
    placeOrder({ userId: "bob", orderId: "b1", side: "SELL", price: 100, qty: 10 });
    const r: any = getDepth("INR-AXIS");
    expect(r.ok).toBe(true);
    expect(r.data.data.asks[100].totalQuantity).toBe(10);
  });

  test.failing("#14 getOrders(open=true) returns only open orders", () => {
    placeOrder({ userId: "bob", orderId: "b1", side: "SELL", price: 100, qty: 10 });
    placeOrder({ userId: "alice", orderId: "a1", side: "BUY", price: 100, qty: 10 }); // FILLED
    placeOrder({ userId: "alice", orderId: "a2", side: "BUY", price: 90, qty: 1 }); // OPEN
    const r: any = getOrders("alice", true);
    expect(r.data.data.map((o: any) => o.id)).toEqual(["a2"]);
  });

  test("unknown symbol depth returns ok=false", () => {
    expect((getDepth("INR-NOPE") as any).ok).toBe(false);
  });
});

describe("money invariants", () => {
  test("simple trades conserve INR and AXIS", () => {
    ensureUsers("alice", "bob");
    const start = totals();
    placeOrder({ userId: "bob", orderId: "b1", side: "SELL", price: 100, qty: 10 });
    placeOrder({ userId: "alice", orderId: "a1", side: "BUY", price: 100, qty: 4 });
    placeOrder({ userId: "alice", orderId: "a2", side: "BUY", price: 100, qty: 6 });
    expect(invariantViolations(start)).toEqual([]);
  });

  for (const seed of [42, 7, 2026]) {
    test(`random workload (seed ${seed}) conserves INR/AXIS, no negative balances`, () => {
      ensureUsers("u1", "u2", "u3", "u4");
      const start = totals();
      randomSequence(seed, 300);
      expect(invariantViolations(start)).toEqual([]);
    });

    test.failing(`#1/#2/#4/#5 random workload (seed ${seed}): locks and book match open orders`, () => {
      ensureUsers("u1", "u2", "u3", "u4");
      randomSequence(seed, 300);
      expect(consistencyViolations()).toEqual([]);
    });
  }
});
