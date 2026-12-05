// SPEC TESTS - how the engine SHOULD behave.
//
// `test(...)`         = must hold. Tags like "#5" name the bug (architecture review
//                       numbering) that the test guards; all of these were fixed in Phase 1.
// `test.failing(...)` = KNOWN BUG not fixed yet. Bun reports it as passing while the
//                       bug exists; once fixed it fails the run -> make it `test(...)`.
import { readLegacyFiles } from "../persistence";
import { engineStore } from "../engine-store";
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

  test("#7 rejects negative qty", () => {
    const r: any = placeOrder({ userId: "a", orderId: "1", side: "SELL", price: 100, qty: -10 });
    expect(r.ok).toBe(false);
  });

  test("#7 rejects negative price", () => {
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

  test("#1 second taker is filled by the NEXT maker in the queue, not the first again", () => {
    placeOrder({ userId: "m1", orderId: "m1-o", side: "SELL", price: 100, qty: 5 });
    placeOrder({ userId: "m2", orderId: "m2-o", side: "SELL", price: 100, qty: 5 });
    placeOrder({ userId: "t1", orderId: "t1-o", side: "BUY", price: 100, qty: 5 });
    placeOrder({ userId: "t2", orderId: "t2-o", side: "BUY", price: 100, qty: 5 });
    expect(bal("m1").AXIS.total).toBe(DEFAULT_AXIS - 5);
    expect(bal("m2").AXIS.total).toBe(DEFAULT_AXIS - 5);
  });

  test("#1 a filled maker is removed from the price level's queue", () => {
    placeOrder({ userId: "m1", orderId: "m1-o", side: "SELL", price: 100, qty: 5 });
    placeOrder({ userId: "m2", orderId: "m2-o", side: "SELL", price: 100, qty: 5 });
    placeOrder({ userId: "t1", orderId: "t1-o", side: "BUY", price: 100, qty: 5 });
    expect(asks()[100].users.map((u: any) => u.id)).toEqual(["m2"]);
  });

  test("#2 maker order status becomes FILLED / PARTIAL_FILLED", () => {
    placeOrder({ userId: "bob", orderId: "b1", side: "SELL", price: 100, qty: 10 });
    placeOrder({ userId: "alice", orderId: "a1", side: "BUY", price: 100, qty: 4 });
    expect(lastOrder("b1").status).toBe("PARTIAL_FILLED");
    expect(lastOrder("b1").filledQty).toBe(4);
  });

  test("#3 one fill per maker, each with that maker's quantity", () => {
    placeOrder({ userId: "m1", orderId: "m1-o", side: "SELL", price: 100, qty: 3 });
    placeOrder({ userId: "m2", orderId: "m2-o", side: "SELL", price: 100, qty: 7 });
    placeOrder({ userId: "t1", orderId: "t1-o", side: "BUY", price: 100, qty: 10 });
    const fills = state().FILLS.map((f: any) => [f.makerOrderId, f.filledQty]);
    expect(fills).toEqual([
      ["m1-o", 3],
      ["m2-o", 7],
    ]);
  });

  test("#9 partial fill keeps a single order record per orderId", () => {
    placeOrder({ userId: "bob", orderId: "b1", side: "SELL", price: 100, qty: 10 });
    placeOrder({ userId: "alice", orderId: "a1", side: "BUY", price: 100, qty: 15 });
    expect(ordersOf("a1").length).toBe(1);
    expect(lastOrder("a1")).toMatchObject({ qty: 15, filledQty: 10, status: "PARTIAL_FILLED" });
  });

  test("#10 best ask is the LOWEST price (10.50 vs 10.20 INR, in paise)", () => {
    placeOrder({ userId: "m1", orderId: "m1-o", side: "SELL", price: 1050, qty: 1 });
    placeOrder({ userId: "m2", orderId: "m2-o", side: "SELL", price: 1020, qty: 1 });
    placeOrder({ userId: "t1", orderId: "t1-o", side: "BUY", price: 1100, qty: 1 });
    expect(bal("m2").AXIS.total).toBe(DEFAULT_AXIS - 1);
  });

  test("Phase 3: money is never a float: non-integer price/qty is rejected", () => {
    const r1 = placeOrder({ userId: "m1", orderId: "m1-o", side: "SELL", price: 10.5, qty: 1 }) as any;
    const r2 = placeOrder({ userId: "m1", orderId: "m1-p", side: "SELL", price: 10, qty: 1.5 }) as any;
    expect(r1.ok).toBe(false);
    expect(r2.ok).toBe(false);
    expect(state().ORDERS).toEqual([]);
  });

  test("#12 an order does not match the same user's resting order", () => {
    placeOrder({ userId: "alice", orderId: "a1", side: "SELL", price: 100, qty: 5 });
    placeOrder({ userId: "alice", orderId: "a2", side: "BUY", price: 100, qty: 5 });
    expect(state().FILLS.length).toBe(0);
  });
});

describe("locks", () => {
  test("#4 a match does not wipe the lock of another resting order", () => {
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

  test("#5 cancel removes the order from the book", () => {
    placeOrder({ userId: "alice", orderId: "a1", side: "BUY", price: 100, qty: 10 });
    cancelOrder("alice", "a1");
    expect(bids()[100]).toBeUndefined();
  });

  test("#5 cancel releases the locked balance", () => {
    placeOrder({ userId: "alice", orderId: "a1", side: "BUY", price: 100, qty: 10 });
    cancelOrder("alice", "a1");
    expect(bal("alice").INR.locked).toBe(0);
  });

  test("#5 cancelled order is CANCELLED and cannot be cancelled twice", () => {
    placeOrder({ userId: "alice", orderId: "a1", side: "BUY", price: 100, qty: 10 });
    cancelOrder("alice", "a1");
    expect(lastOrder("a1").status).toBe("CANCELLED");
    expect((cancelOrder("alice", "a1") as any).ok).toBe(false);
  });

  test("#5 cancel emits exactly one DB event, with the order CANCELLED", () => {
    placeOrder({ userId: "alice", orderId: "a1", side: "BUY", price: 100, qty: 10 });
    globalThis.__published.length = 0;
    cancelOrder("alice", "a1");
    // Phase 3: one engine_command event per command (was: one cancel_order event)
    const events = globalThis.__published.filter((p: any) => p.data?.data?.type !== "order_book");
    expect(events.length).toBe(1);
    const ev = (events[0] as any).data.data;
    expect(ev.type).toBe("engine_command");
    expect(ev.data.orders.map((o: any) => [o.id, o.status])).toEqual([["a1", "CANCELLED"]]);
  });

  test("#6 a taker filling across two levels never cancels anything", () => {
    placeOrder({ userId: "m1", orderId: "m1-o", side: "SELL", price: 100, qty: 5 });
    placeOrder({ userId: "m2", orderId: "m2-o", side: "SELL", price: 101, qty: 5 });
    placeOrder({ userId: "t1", orderId: "t1-o", side: "BUY", price: 101, qty: 10 });
    const statuses = globalThis.__published
      .map((p: any) => p.data.data)
      .filter((e: any) => e.type === "engine_command")
      .flatMap((e: any) => e.data.orders.map((o: any) => o.status));
    expect(statuses).not.toContain("CANCELLED");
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

  test("#8 market buy by qty fills at the ask and charges qty*price", () => {
    seedLtp10();
    placeOrder({ userId: "bob", orderId: "b1", side: "SELL", price: 10, qty: 100 });
    // 5 * 10 = 50 INR; with qty^2 locking this needs 5*50=250 -> fine, so use a
    // size where the buggy lock (qty*total) exceeds the balance but the real cost does not.
    const r: any = placeOrder({ userId: "alice", orderId: "a1", side: "BUY", type: "MARKET", price: 0, qty: 40 });
    expect(r.ok).toBe(true);
    expect(bal("alice").INR.total).toBe(DEFAULT_INR - 400);
    expect(bal("alice").AXIS.total).toBe(DEFAULT_AXIS + 40);
  });

  test("#8 market sell by qty matches the best bid", () => {
    seedLtp10();
    placeOrder({ userId: "carol", orderId: "c1", side: "BUY", price: 10, qty: 10 });
    const r: any = placeOrder({ userId: "alice", orderId: "a1", side: "SELL", type: "MARKET", price: 0, qty: 3 });
    expect(r.ok).toBe(true);
    expect(bal("alice").INR.total).toBe(DEFAULT_INR + 30);
  });

  test("#8 market buy never drives a level's quantity negative", () => {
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

  test("#14 getOrders(open=true) returns only open orders", () => {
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

    test(`#1/#2/#4/#5 random workload (seed ${seed}): locks and book match open orders`, () => {
      ensureUsers("u1", "u2", "u3", "u4");
      randomSequence(seed, 300);
      expect(consistencyViolations()).toEqual([]);
    });
  }
});

describe("loading snapshots written by the old engine", () => {
  const repair = () => (state() as any).normalizeLoadedState?.call(state());

  test("duplicate order records, book entries without orderId and wiped locks are repaired", () => {
    const s: any = state();
    const t0 = "2026-01-01T00:00:00.000Z";
    const t1 = "2026-01-01T00:00:01.000Z";
    s.BALANCES = {
      alice: { INR: { total: 10000, locked: 0 }, AXIS: { total: 1000, locked: 0 } }, // lock wiped (#4)
      bob: { INR: { total: 10000, locked: 0 }, AXIS: { total: 1000, locked: 7 } },
    };
    s.ORDERS = [
      // old engine pushed a second record for the same id (#9); the LAST one is the truth
      { id: "a1", userId: "alice", side: "BUY", type: "LIMIT", price: 100, qty: 15, filledQty: 10, status: "PARTIAL_FILLED", market: "AXIS", createdAt: t0, updatedAt: t0 },
      { id: "a1", userId: "alice", side: "BUY", type: "LIMIT", price: 100, qty: 5, filledQty: 0, status: "OPEN", market: "AXIS", createdAt: t1, updatedAt: t1 },
      { id: "b1", userId: "bob", side: "SELL", type: "LIMIT", price: 120, qty: 3, filledQty: 0, status: "OPEN", market: "AXIS", createdAt: t0, updatedAt: t0 },
      { id: "b2", userId: "bob", side: "SELL", type: "LIMIT", price: 110, qty: 9, filledQty: 9, status: "FILLED", market: "AXIS", createdAt: t0, updatedAt: t0 },
    ];
    s.USERORDERBOOK.AXIS.bids = { 100: { createdAt: 0, totalQuantity: 99, users: [{ id: "alice", qty: 99, price: 100, createdAt: 0 }] } };
    s.USERORDERBOOK.AXIS.asks = { 110: { createdAt: 0, totalQuantity: 9, users: [{ id: "bob", qty: 9, price: 110, createdAt: 0 }] } };

    repair();

    expect(s.ORDERS.map((o: any) => o.id)).toEqual(["a1", "b1", "b2"]);
    expect(s.ORDERS[0].qty).toBe(5);
    expect(s.USERORDERBOOK.AXIS.bids).toEqual({
      100: { createdAt: expect.any(Number), totalQuantity: 5, users: [expect.objectContaining({ id: "alice", orderId: "a1", qty: 5 })] },
    });
    expect(Object.keys(s.USERORDERBOOK.AXIS.asks)).toEqual(["120"]); // filled b2 is gone
    expect(s.BALANCES.alice.INR.locked).toBe(500);
    expect(s.BALANCES.bob.AXIS.locked).toBe(3);
    expect(consistencyViolations()).toEqual([]);

    // and the repaired book trades correctly
    placeOrder({ userId: "carol", orderId: "c1", side: "SELL", price: 100, qty: 5 });
    expect(s.orderIndex.get("a1").status).toBe("FILLED");
    expect(s.BALANCES.alice.INR.locked).toBe(0);
  });

  test("Phase 3: the old engine's JSON files are imported (rupees -> paise) into a consistent state", async () => {
    // test/fixtures/legacy = the files that used to be committed in apps/engine
    const dir = new URL("./fixtures/legacy", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
    const legacy = readLegacyFiles(dir)!;
    expect(legacy).not.toBeNull();
    expect(legacy.lastSeq).toBe("0-0");

    engineStore.importState(legacy);
    const s: any = state();
    expect(s.ORDERS.length).toBeGreaterThan(0);
    // OPEN buy 10 @ 10 INR -> price 1000 paise, locks 10 000 paise (the files said locked: 0, bug #4)
    expect(s.ORDERS[0].price).toBe(1000);
    const user = s.ORDERS[0].userId;
    expect(s.BALANCES[user].INR.total).toBe(10000 * 100);
    expect(s.BALANCES[user].INR.locked).toBe(10 * 1000);
    expect(consistencyViolations()).toEqual([]);
    for (const level of Object.values(s.USERORDERBOOK.AXIS.bids) as any[]) {
      for (const u of level.users) expect(typeof u.orderId).toBe("string");
    }
  });
});
