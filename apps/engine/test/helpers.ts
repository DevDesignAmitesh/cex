import type { EngineResponse, RedisQueueData } from "@repo/common/common";
import { engineStore } from "../engine-store";
import { engineRequestHandler } from "../lib";

// Test-only access to the singleton's private state. Production code is untouched.
const store = engineStore as unknown as {
  ORDERS: any[];
  FILLS: any[];
  BALANCES: Record<string, any>;
  USERORDERBOOK: any;
  POSITIONS: any[];
  POSITIONS_MAPS: any;
  orderIndex?: Map<string, any>;
  lastSeq: string;
  replaying: boolean;
  defaultBalance: Record<string, number>;
  ctx: unknown;
};

/** Reset the engine to the same empty state the constructor falls back to. */
export function resetEngine() {
  store.ORDERS = [];
  store.FILLS = [];
  store.BALANCES = {};
  store.POSITIONS = [];
  store.POSITIONS_MAPS = { LONG: {}, SHORT: {} };
  store.USERORDERBOOK = {
    AXIS: { bids: {}, asks: {}, lastTradedPrice: 0 },
    TATA: { bids: {}, asks: {}, lastTradedPrice: 0 },
  };
  // Phase 1 engine keeps an orderId -> Order index next to ORDERS
  if (store.orderIndex) store.orderIndex = new Map();
  // The golden scenarios were written with the old starting balance in plain
  // numbers (10 000 INR / 1 000 AXIS). The engine is unit-agnostic, so keep it.
  store.defaultBalance = { INR: 10000, AXIS: 1000 };
  store.lastSeq = "0-0";
  store.replaying = false;
  store.ctx = null;
  globalThis.__published.length = 0;
  clientCounter = 0;
  seqCounter = 0;
}

export const state = () => store;
export const published = () => globalThis.__published;

let clientCounter = 0;

function envelope<T extends RedisQueueData["type"]>(
  type: T,
  data: Extract<RedisQueueData, { type: T }>["data"],
): RedisQueueData {
  return {
    type,
    data,
    clientId: `client-${++clientCounter}`,
    responseStream: "test-response-stream",
  } as RedisQueueData;
}

/** Calls the engine exactly the way apps/engine/index.ts does, catching throws. */
const MUTATING = new Set(["create_order", "cancel_order", "add_user_balance"]);
let seqCounter = 0;

/**
 * Calls the engine exactly the way apps/engine/index.ts does: state-changing
 * commands run inside runCommand (journal seq + clock), reads directly.
 */
function call(msg: RedisQueueData): EngineResponse | { thrown: string } {
  try {
    if (!MUTATING.has(msg.type)) return engineRequestHandler(msg);
    const n = ++seqCounter;
    return engineStore.runCommand(`${n}-0`, Date.now(), () => engineRequestHandler(msg));
  } catch (e) {
    return { thrown: (e as Error).message };
  }
}

export type OrderInput = {
  userId: string;
  orderId: string;
  side: "BUY" | "SELL";
  type?: "LIMIT" | "MARKET";
  price: number;
  qty: number;
};

export const placeOrder = (o: OrderInput) =>
  call(
    envelope("create_order", {
      userId: o.userId,
      orderId: o.orderId,
      symbol: "INR/AXIS",
      side: o.side,
      type: o.type ?? "LIMIT",
      price: o.price,
      qty: o.qty,
      market: "SPOT",
      way: "MANUAL",
    }),
  );

export const cancelOrder = (userId: string, orderId: string) =>
  call(envelope("cancel_order", { userId, orderId }));
export const getBalance = (userId: string) =>
  call(envelope("get_user_balance", { userId }));
export const addBalance = (userId: string, amount: number) =>
  call(envelope("add_user_balance", { userId, amount }));
export const getOrders = (userId: string, open?: boolean) =>
  call(envelope("get_orders", { userId, open }));
export const getOrder = (userId: string, orderId: string) =>
  call(envelope("get_order", { userId, orderId }));
export const getFills = (userId: string) =>
  call(envelope("get_fills", { userId }));
export const getDepth = (symbol: string) =>
  call(envelope("get_depth", { symbol }));
export const getTrades = () => call(envelope("get_trades", null));

/** Every user starts with 10000 INR / 1000 AXIS (engine default). */
export const DEFAULT_INR = 10000;
export const DEFAULT_AXIS = 1000;

/** Touch a user's balance so they exist in BALANCES with the defaults. */
/** Give users their starting balance (reads no longer create one; Phase 3). */
export function ensureUsers(...ids: string[]) {
  for (const id of ids) (engineStore as any).ensureBalance(id);
}

export function totals() {
  let INR = 0;
  let AXIS = 0;
  for (const b of Object.values(store.BALANCES)) {
    INR += b.INR.total;
    AXIS += b.AXIS.total;
  }
  return { INR, AXIS };
}

/**
 * Money-safety invariants that must hold after every operation:
 *  - total INR and total AXIS across all users never change through trading
 *  - nobody has negative totals or locks, and locked <= total
 * Returns a list of violations (empty = OK).
 */
export function invariantViolations(expected: { INR: number; AXIS: number }) {
  const v: string[] = [];
  const t = totals();
  if (Math.abs(t.INR - expected.INR) > 1e-9) v.push(`INR total ${t.INR} != ${expected.INR}`);
  if (Math.abs(t.AXIS - expected.AXIS) > 1e-9) v.push(`AXIS total ${t.AXIS} != ${expected.AXIS}`);
  for (const [user, b] of Object.entries(store.BALANCES)) {
    for (const asset of ["INR", "AXIS"] as const) {
      const { total, locked } = b[asset];
      if (total < 0) v.push(`${user} ${asset}.total < 0 (${total})`);
      if (locked < 0) v.push(`${user} ${asset}.locked < 0 (${locked})`);
      if (locked > total + 1e-9) v.push(`${user} ${asset}.locked ${locked} > total ${total}`);
    }
  }
  return v;
}

/**
 * Deterministic view of the whole engine for golden snapshots:
 * random UUIDs become <uuid-1>, <uuid-2>... in order of appearance and
 * timestamps become <ts>, so the same behaviour always yields the same text.
 */
export function normalized(extra: Record<string, unknown> = {}) {
  const raw = {
    ...extra,
    balances: store.BALANCES,
    orderbook: store.USERORDERBOOK.AXIS,
    orders: store.ORDERS,
    fills: store.FILLS,
    positions: store.POSITIONS,
    published: globalThis.__published.map(compactEvent),
  };
  const uuids = new Map<string, string>();
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const walk = (v: unknown, key?: string): unknown => {
    if (v instanceof Date) return "<ts>";
    if (typeof v === "string") {
      if (UUID.test(v)) {
        if (!uuids.has(v)) uuids.set(v, `<uuid-${uuids.size + 1}>`);
        return uuids.get(v);
      }
      if (/^\d{4}-\d{2}-\d{2}T/.test(v)) return "<ts>";
      return v;
    }
    if (typeof v === "number" && (key === "createdAt" || key === "ts")) return "<ts>";
    if (Array.isArray(v)) return v.map((x) => walk(x));
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v)) out[k] = walk(val, k);
      return out;
    }
    return v;
  };
  return walk(JSON.parse(JSON.stringify(raw, (_k, val) => (val === undefined ? "<undefined>" : val))));
}

/**
 * Stronger consistency checks (latest record per orderId is the truth):
 *  - each user's INR.locked == sum(price * remaining) over their open BUY orders
 *  - each user's AXIS.locked == sum(remaining) over their open SELL orders
 *  - every book level's totalQuantity == sum(remaining) of open orders at that price/side
 */
export function consistencyViolations() {
  const v: string[] = [];
  const latest = new Map<string, any>();
  for (const o of store.ORDERS) latest.set(o.id, o);
  const open = [...latest.values()].filter((o) => o.status === "OPEN" || o.status === "PARTIAL_FILLED");

  const expectedLocks: Record<string, { INR: number; AXIS: number }> = {};
  const expectedBook: Record<"bids" | "asks", Record<string, number>> = { bids: {}, asks: {} };
  for (const o of open) {
    const remaining = o.qty - o.filledQty;
    const l = (expectedLocks[o.userId] ??= { INR: 0, AXIS: 0 });
    if (o.side === "BUY") l.INR += o.price * remaining;
    else l.AXIS += remaining;
    const side = o.side === "BUY" ? "bids" : "asks";
    expectedBook[side][String(o.price)] = (expectedBook[side][String(o.price)] ?? 0) + remaining;
  }
  for (const [user, b] of Object.entries(store.BALANCES)) {
    const e = expectedLocks[user] ?? { INR: 0, AXIS: 0 };
    if (Math.abs(b.INR.locked - e.INR) > 1e-9) v.push(`${user} INR.locked ${b.INR.locked} != ${e.INR}`);
    if (Math.abs(b.AXIS.locked - e.AXIS) > 1e-9) v.push(`${user} AXIS.locked ${b.AXIS.locked} != ${e.AXIS}`);
  }
  for (const side of ["bids", "asks"] as const) {
    const book = store.USERORDERBOOK.AXIS[side] as Record<string, { totalQuantity: number }>;
    const prices = new Set([...Object.keys(book), ...Object.keys(expectedBook[side])]);
    for (const p of prices) {
      const got = book[p]?.totalQuantity ?? 0;
      const want = expectedBook[side][p] ?? 0;
      if (Math.abs(got - want) > 1e-9) v.push(`${side}@${p} book ${got} != open orders ${want}`);
    }
  }
  return v;
}

/** order_book events carry the whole book; keep only price -> qty per side + LTP. */
function compactEvent(e: { stream: string; data: any }) {
  // published shape: { stream, data: { type: "engine-to-common", data: { type: "order_book", data: {...} } } }
  if (e.data?.data?.type !== "order_book") return e;
  const axis = e.data.data.data.orderBook.AXIS;
  const level = (side: Record<string, { totalQuantity: number }>) =>
    Object.fromEntries(Object.entries(side).map(([p, l]) => [p, l.totalQuantity]));
  return {
    stream: e.stream,
    data: { type: "order_book", AXIS: { asks: level(axis.asks), bids: level(axis.bids), ltp: axis.lastTradedPrice } },
  };
}

/** Small seeded PRNG (mulberry32) so random scenarios are reproducible. */
export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
