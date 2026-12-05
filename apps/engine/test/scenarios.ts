// Named trading scenarios. Each one runs against a freshly reset engine and
// returns the engine responses it got. golden.test.ts snapshots
// (responses + full engine state) for every scenario so ANY behaviour change
// - intended or not - shows up as a snapshot diff.
import {
  addBalance,
  cancelOrder,
  ensureUsers,
  getBalance,
  getDepth,
  getFills,
  getOrder,
  getOrders,
  getTrades,
  placeOrder,
  rng,
} from "./helpers";

export type Scenario = { name: string; run: () => unknown[] };

export const scenarios: Scenario[] = [
  {
    name: "limit buy rests in an empty book",
    run: () => [placeOrder({ userId: "alice", orderId: "a1", side: "BUY", price: 100, qty: 10 })],
  },
  {
    name: "limit sell rests in an empty book",
    run: () => [placeOrder({ userId: "bob", orderId: "b1", side: "SELL", price: 100, qty: 10 })],
  },
  {
    name: "exact full fill: sell 10@100 then buy 10@100",
    run: () => [
      placeOrder({ userId: "bob", orderId: "b1", side: "SELL", price: 100, qty: 10 }),
      placeOrder({ userId: "alice", orderId: "a1", side: "BUY", price: 100, qty: 10 }),
    ],
  },
  {
    name: "taker buys below maker size: sell 10, buy 4",
    run: () => [
      placeOrder({ userId: "bob", orderId: "b1", side: "SELL", price: 100, qty: 10 }),
      placeOrder({ userId: "alice", orderId: "a1", side: "BUY", price: 100, qty: 4 }),
    ],
  },
  {
    name: "taker buys above maker size: sell 10, buy 15 (remainder rests)",
    run: () => [
      placeOrder({ userId: "bob", orderId: "b1", side: "SELL", price: 100, qty: 10 }),
      placeOrder({ userId: "alice", orderId: "a1", side: "BUY", price: 100, qty: 15 }),
    ],
  },
  {
    name: "buy limit above best ask executes at maker price",
    run: () => [
      placeOrder({ userId: "bob", orderId: "b1", side: "SELL", price: 90, qty: 5 }),
      placeOrder({ userId: "alice", orderId: "a1", side: "BUY", price: 100, qty: 5 }),
    ],
  },
  {
    name: "sell limit below best bid executes at maker price",
    run: () => [
      placeOrder({ userId: "alice", orderId: "a1", side: "BUY", price: 110, qty: 5 }),
      placeOrder({ userId: "bob", orderId: "b1", side: "SELL", price: 100, qty: 5 }),
    ],
  },
  {
    name: "two makers at one level, two sequential takers",
    run: () => [
      placeOrder({ userId: "m1", orderId: "m1-o", side: "SELL", price: 100, qty: 5 }),
      placeOrder({ userId: "m2", orderId: "m2-o", side: "SELL", price: 100, qty: 5 }),
      placeOrder({ userId: "t1", orderId: "t1-o", side: "BUY", price: 100, qty: 5 }),
      placeOrder({ userId: "t2", orderId: "t2-o", side: "BUY", price: 100, qty: 5 }),
    ],
  },
  {
    name: "one taker sweeps two makers at one level",
    run: () => [
      placeOrder({ userId: "m1", orderId: "m1-o", side: "SELL", price: 100, qty: 5 }),
      placeOrder({ userId: "m2", orderId: "m2-o", side: "SELL", price: 100, qty: 5 }),
      placeOrder({ userId: "t1", orderId: "t1-o", side: "BUY", price: 100, qty: 10 }),
    ],
  },
  {
    name: "taker walks two price levels",
    run: () => [
      placeOrder({ userId: "m1", orderId: "m1-o", side: "SELL", price: 100, qty: 5 }),
      placeOrder({ userId: "m2", orderId: "m2-o", side: "SELL", price: 101, qty: 5 }),
      placeOrder({ userId: "t1", orderId: "t1-o", side: "BUY", price: 101, qty: 10 }),
    ],
  },
  {
    // Phase 3: prices are integer paise, so 10.50 / 10.20 INR are 1050 / 1020
    name: "fractional price levels: best ask selection",
    run: () => [
      placeOrder({ userId: "m1", orderId: "m1-o", side: "SELL", price: 1050, qty: 1 }),
      placeOrder({ userId: "m2", orderId: "m2-o", side: "SELL", price: 1020, qty: 1 }),
      placeOrder({ userId: "t1", orderId: "t1-o", side: "BUY", price: 1100, qty: 1 }),
    ],
  },
  {
    name: "non-integer price or qty is rejected by the engine",
    run: () => [
      placeOrder({ userId: "m1", orderId: "m1-o", side: "SELL", price: 10.5, qty: 1 }),
      placeOrder({ userId: "m1", orderId: "m1-p", side: "SELL", price: 10, qty: 1.5 }),
    ],
  },
  {
    name: "resting order lock survives an unrelated match",
    run: () => [
      placeOrder({ userId: "alice", orderId: "a-rest", side: "BUY", price: 50, qty: 10 }),
      placeOrder({ userId: "bob", orderId: "b1", side: "SELL", price: 100, qty: 1 }),
      placeOrder({ userId: "alice", orderId: "a-take", side: "BUY", price: 100, qty: 1 }),
    ],
  },
  {
    name: "cancel a resting order",
    run: () => [
      placeOrder({ userId: "alice", orderId: "a1", side: "BUY", price: 100, qty: 10 }),
      cancelOrder("alice", "a1"),
    ],
  },
  {
    name: "cancel an unknown order",
    run: () => [cancelOrder("alice", "nope")],
  },
  {
    name: "cancel someone else's order",
    run: () => [
      placeOrder({ userId: "alice", orderId: "a1", side: "BUY", price: 100, qty: 10 }),
      cancelOrder("mallory", "a1"),
    ],
  },
  {
    name: "rejects zero price / zero qty limit",
    run: () => [
      placeOrder({ userId: "alice", orderId: "a1", side: "BUY", price: 0, qty: 10 }),
      placeOrder({ userId: "alice", orderId: "a2", side: "BUY", price: 100, qty: 0 }),
    ],
  },
  {
    name: "negative qty limit sell",
    run: () => [placeOrder({ userId: "alice", orderId: "a1", side: "SELL", price: 100, qty: -10 })],
  },
  {
    name: "insufficient INR for limit buy",
    run: () => [placeOrder({ userId: "alice", orderId: "a1", side: "BUY", price: 1000, qty: 11 })],
  },
  {
    name: "insufficient AXIS for limit sell",
    run: () => [placeOrder({ userId: "alice", orderId: "a1", side: "SELL", price: 10, qty: 1001 })],
  },
  {
    name: "market buy by qty into empty book",
    run: () => [placeOrder({ userId: "alice", orderId: "a1", side: "BUY", type: "MARKET", price: 0, qty: 5 })],
  },
  {
    name: "market buy by qty with liquidity",
    run: () => [
      placeOrder({ userId: "bob", orderId: "b0", side: "SELL", price: 10, qty: 1 }),
      placeOrder({ userId: "carol", orderId: "c0", side: "BUY", price: 10, qty: 1 }), // sets last traded price = 10
      placeOrder({ userId: "bob", orderId: "b1", side: "SELL", price: 10, qty: 10 }),
      placeOrder({ userId: "alice", orderId: "a1", side: "BUY", type: "MARKET", price: 0, qty: 5 }),
    ],
  },
  {
    name: "market buy by amount with liquidity",
    run: () => [
      placeOrder({ userId: "bob", orderId: "b0", side: "SELL", price: 10, qty: 1 }),
      placeOrder({ userId: "carol", orderId: "c0", side: "BUY", price: 10, qty: 1 }),
      placeOrder({ userId: "bob", orderId: "b1", side: "SELL", price: 10, qty: 10 }),
      placeOrder({ userId: "alice", orderId: "a1", side: "BUY", type: "MARKET", price: 50, qty: 0 }),
    ],
  },
  {
    name: "market sell by qty with bid liquidity",
    run: () => [
      placeOrder({ userId: "bob", orderId: "b0", side: "SELL", price: 10, qty: 1 }),
      placeOrder({ userId: "carol", orderId: "c0", side: "BUY", price: 10, qty: 1 }),
      placeOrder({ userId: "carol", orderId: "c1", side: "BUY", price: 10, qty: 10 }),
      placeOrder({ userId: "alice", orderId: "a1", side: "SELL", type: "MARKET", price: 0, qty: 3 }),
    ],
  },
  {
    name: "market order with neither price nor qty",
    run: () => [placeOrder({ userId: "alice", orderId: "a1", side: "BUY", type: "MARKET", price: 0, qty: 0 })],
  },
  {
    name: "self trade",
    run: () => [
      placeOrder({ userId: "alice", orderId: "a1", side: "SELL", price: 100, qty: 5 }),
      placeOrder({ userId: "alice", orderId: "a2", side: "BUY", price: 100, qty: 5 }),
    ],
  },
  {
    name: "deposit and read balance",
    run: () => [getBalance("alice"), addBalance("alice", 25000), getBalance("alice")],
  },
  {
    name: "read APIs after some trading",
    run: () => [
      placeOrder({ userId: "bob", orderId: "b1", side: "SELL", price: 100, qty: 10 }),
      placeOrder({ userId: "alice", orderId: "a1", side: "BUY", price: 100, qty: 4 }),
      placeOrder({ userId: "alice", orderId: "a2", side: "BUY", price: 90, qty: 2 }),
      getOrders("alice"),
      getOrders("alice", true),
      getOrder("alice", "a1"),
      getOrder("alice", "missing"),
      getFills("alice"),
      getFills("bob"),
      getDepth("INR-AXIS"),
      getDepth("INR-TATA"),
      getDepth("INRAXIS"),
      getTrades(),
    ],
  },
];

/** Reproducible mixed workload: limit/market buys & sells plus cancels. */
export function randomSequence(seed: number, ops: number) {
  const r = rng(seed);
  const users = ["u1", "u2", "u3", "u4"];
  ensureUsers(...users);
  const placed: { userId: string; orderId: string }[] = [];
  const out: unknown[] = [];
  for (let i = 0; i < ops; i++) {
    const userId = users[Math.floor(r() * users.length)]!;
    const roll = r();
    if (roll < 0.1 && placed.length > 0) {
      const p = placed[Math.floor(r() * placed.length)]!;
      out.push({ op: "cancel", ...p, res: cancelOrder(p.userId, p.orderId) });
      continue;
    }
    const side = r() < 0.5 ? "BUY" : "SELL";
    const market = roll > 0.9;
    const orderId = `r${seed}-${i}`;
    const price = market ? 0 : 95 + Math.floor(r() * 11); // 95..105
    const qty = 1 + Math.floor(r() * 5);
    placed.push({ userId, orderId });
    out.push({
      op: `${market ? "MARKET" : "LIMIT"} ${side}`,
      userId,
      orderId,
      price,
      qty,
      res: placeOrder({ userId, orderId, side, type: market ? "MARKET" : "LIMIT", price, qty }),
    });
  }
  return out;
}
