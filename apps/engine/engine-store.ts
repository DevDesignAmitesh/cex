import {
  COMMON_STREAM_CONFIGS,
  LIQUIDATION_PERCENTAGE,
  type Balance,
  type EngineResponse,
  type RedisDbQueueData,
  type BalanceKey,
  type LedgerLine,
  type LedgerReason,
  type Fill,
  type Order,
  type OrderBookKey,
  type OrderBookOrder,
  type orderSide,
  type orderType,
  type Position,
  type POSITIONS_MAPS,
  type postionType,
  type RedisQueueData,
  type UserBasedOrderBook,
  type UserInOrderBook,
} from "@repo/common/common";
import { redisManager } from "@repo/redis/redis";
import { createHash } from "node:crypto";

type BookSide = "bids" | "asks";

/** One planned match against a resting (maker) order. Planning never mutates state. */
type PlannedFill = { entry: UserInOrderBook; level: OrderBookOrder; price: number; q: number };

type Plan = {
  fills: PlannedFill[];
  /** matching stopped because the next resting order belongs to the taker */
  selfTrade: boolean;
};

const OPEN_STATUSES = new Set(["OPEN", "PARTIAL_FILLED"]);

/** Same input -> same uuid-shaped id (sha1 based), so a replay recreates identical ids. */
export function deterministicId(...parts: string[]): string {
  const h = createHash("sha1").update(parts.join("|")).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Everything needed to rebuild the engine (the book is derived from open orders). */
export type EngineState = {
  version: 2;
  unit: "paise";
  /** last journal entry applied */
  lastSeq: string;
  orders: Order[];
  fills: Fill[];
  balances: Balance;
  lastTradedPrice: Record<OrderBookKey, number>;
  positions: Position[];
  positionsMaps: POSITIONS_MAPS;
};

/** The command being applied: its clock, id and what it changed. */
type CommandContext = {
  seq: string;
  ts: number;
  touched: Set<string>;
  lines: LedgerLine[];
  orders: Map<string, Order>;
  fills: Fill[];
};

const emptyBook = (): UserBasedOrderBook => ({
  AXIS: { bids: {}, asks: {}, lastTradedPrice: 0 },
  TATA: { bids: {}, asks: {}, lastTradedPrice: 0 },
});

class EngineStore {
  private static instance: EngineStore;
  private FILLS: Fill[];
  private ORDERS: Order[];
  private BALANCES: Balance;
  private USERORDERBOOK: UserBasedOrderBook;
  private POSITIONS: Position[];
  private POSITIONS_MAPS: POSITIONS_MAPS;
  /** orderId -> the single Order object stored in ORDERS (updated in place) */
  private orderIndex: Map<string, Order>;

  /** last journal entry applied ("0-0" = none) */
  lastSeq = "0-0";
  /** true while the journal is replayed at boot (no live book broadcasts) */
  replaying = false;
  /** what a new user starts with: 10 000 INR (in paise) and 1 000 AXIS */
  defaultBalance: Record<BalanceKey, number> = { INR: 1_000_000, AXIS: 1000 };
  private ctx: CommandContext | null = null;

  constructor() {
    this.ORDERS = [];
    this.FILLS = [];
    this.POSITIONS = [];
    this.POSITIONS_MAPS = { LONG: {}, SHORT: {} };
    this.BALANCES = {};
    this.USERORDERBOOK = emptyBook();
    this.orderIndex = new Map();
  }

  static getInstance = (): EngineStore => {
    if (!EngineStore.instance) EngineStore.instance = new EngineStore();
    return EngineStore.instance;
  };

  /**
   * Snapshots written by older engine versions can contain duplicate order
   * records, book entries without an orderId and locks that drifted from the
   * open orders. Rebuild a consistent state from the latest record per order:
   * the book is rebuilt from open orders and every lock is recomputed.
   */
  private normalizeLoadedState = () => {
    const latest = new Map<string, Order>();
    for (const o of this.ORDERS) latest.set(o.id, o);
    this.ORDERS = [...latest.values()];
    this.orderIndex = latest;

    for (const key of Object.keys(this.USERORDERBOOK) as OrderBookKey[]) {
      this.USERORDERBOOK[key].bids = {};
      this.USERORDERBOOK[key].asks = {};
    }
    for (const balance of Object.values(this.BALANCES)) {
      balance.INR.locked = 0;
      balance.AXIS.locked = 0;
    }

    // stable sort: orders created in the same millisecond keep their array order
    const open = this.ORDERS.filter((o) => OPEN_STATUSES.has(o.status)).sort(
      (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
    );
    for (const o of open) {
      const remaining = o.qty - o.filledQty;
      if (remaining <= 0) continue;
      this.addToBook(o, remaining);
      const balance = this.ensureBalance(o.userId);
      if (o.side === "BUY") balance.INR.locked += o.price * remaining;
      else balance.AXIS.locked += remaining;
    }
  };

  // ---------------------------------------------------------------------------
  // Order entry
  // ---------------------------------------------------------------------------

  placeOrder = (msg: RedisQueueData): EngineResponse => {
    if (msg.type !== "create_order") {
      return { clientId: msg.clientId, ok: false, error: "invalid type" };
    }
    const fail = (error: string): EngineResponse => ({ clientId: msg.clientId, ok: false, error });
    const { side, type, userId, price, qty, orderId, market } = msg.data;

    if (market !== "SPOT") return fail("Only the SPOT market is supported");
    if (side !== "BUY" && side !== "SELL") return fail("invalid side");
    // integers only: price in paise, qty in whole units (money must never be a float)
    if (!Number.isSafeInteger(price) || !Number.isSafeInteger(qty) || price < 0 || qty < 0) {
      return fail("Price and quantity must be non-negative whole numbers (price in paise)");
    }
    if (this.orderIndex.has(orderId)) return fail("An order with this id already exists");

    if (type === "LIMIT") {
      if (qty === 0 || price === 0) return fail("Both should be greater than 0");
      return this.placeLimit(msg.clientId, orderId, userId, side, price, qty);
    }
    if (type === "MARKET") {
      if (price === 0 && qty === 0) return fail("Atleast price or qty one should be greater than 0");
      if (price > 0 && qty > 0) return fail("For a market order give either price (amount) or qty, not both");
      return this.placeMarket(msg.clientId, orderId, userId, side, price, qty);
    }
    return fail("invalid order type");
  };

  private placeLimit = (
    clientId: string,
    orderId: string,
    userId: string,
    side: orderSide,
    price: number,
    qty: number,
  ): EngineResponse => {
    const balance = this.ensureBalance(userId);
    const fail = (error: string): EngineResponse => ({ clientId, ok: false, error });

    if (side === "BUY" && price * qty > balance.INR.total - balance.INR.locked) return fail("Insufficient balance.");
    if (side === "SELL" && qty > balance.AXIS.total - balance.AXIS.locked) return fail("Insufficient balance.");

    const plan = this.plan(userId, side, price, qty, null);
    if (plan.fills.length === 0 && plan.selfTrade) return fail("Order would match your own resting order");

    // reserve the full order up front; every fill / the resting remainder releases its share
    if (side === "BUY") balance.INR.locked += price * qty;
    else balance.AXIS.locked += qty;

    const order = this.newOrder(orderId, userId, "LIMIT", side, price, qty);
    const fills = this.execute(order, plan, price);
    const remaining = qty - order.filledQty;

    if (remaining > 0 && plan.selfTrade) {
      // self-trade prevention (cancel newest): drop the remainder instead of resting it
      if (side === "BUY") balance.INR.locked -= price * remaining;
      else balance.AXIS.locked -= remaining;
      order.status = "CANCELLED";
    } else if (remaining > 0) {
      this.addToBook(order, remaining);
      order.status = order.filledQty > 0 ? "PARTIAL_FILLED" : "OPEN";
    } else {
      order.status = "FILLED";
    }

    this.publishResult(order, fills, plan);

    if (fills.length === 0) {
      return {
        clientId,
        ok: true,
        data: {
          message: "Order added in the order book",
          data: { status: "OPEN", filledQty: 0, averagePrice: null, fills: [] },
        },
        type: "ORDER_IN_ORDERBOOK",
      } as EngineResponse;
    }
    return this.filledResponse(clientId, order, fills);
  };

  /**
   * Market orders are immediate-or-cancel: they take what the book offers and
   * never rest. Either `qty` (units) or `price` (an INR amount) is given.
   */
  private placeMarket = (
    clientId: string,
    orderId: string,
    userId: string,
    side: orderSide,
    amount: number,
    qty: number,
  ): EngineResponse => {
    const balance = this.ensureBalance(userId);
    const fail = (error: string): EngineResponse => ({ clientId, ok: false, error });
    const availableINR = balance.INR.total - balance.INR.locked;
    const availableAXIS = balance.AXIS.total - balance.AXIS.locked;

    let plan: Plan;
    if (side === "BUY") {
      if (amount > 0 && amount > availableINR) return fail("Insufficient balance.");
      plan = qty > 0 ? this.plan(userId, side, null, qty, null) : this.plan(userId, side, null, null, amount);
    } else {
      if (qty > 0 && qty > availableAXIS) return fail("Insufficient balance.");
      plan = qty > 0 ? this.plan(userId, side, null, qty, null) : this.plan(userId, side, null, availableAXIS, amount);
    }

    if (plan.fills.length === 0) {
      return fail(plan.selfTrade ? "Order would match your own resting order" : "available price not found");
    }

    const plannedQty = plan.fills.reduce((s, f) => s + f.q, 0);
    const plannedCost = plan.fills.reduce((s, f) => s + f.q * f.price, 0);
    if (side === "BUY" && plannedCost > availableINR) return fail("Insufficient balance.");
    if (side === "SELL" && plannedQty > availableAXIS) return fail("Insufficient balance.");

    // reserve exactly what the plan consumes; execute() releases it fill by fill
    if (side === "BUY") balance.INR.locked += plannedCost;
    else balance.AXIS.locked += plannedQty;

    const requestedQty = qty > 0 ? qty : plannedQty;
    const order = this.newOrder(orderId, userId, "MARKET", side, plan.fills.at(-1)!.price, requestedQty);
    const fills = this.execute(order, plan, null);
    // an unfilled market remainder is cancelled, never rested
    order.status = order.filledQty >= order.qty ? "FILLED" : "CANCELLED";

    this.publishResult(order, fills, plan);
    return this.filledResponse(clientId, order, fills);
  };

  private newOrder = (
    id: string,
    userId: string,
    type: orderType,
    side: orderSide,
    price: number,
    qty: number,
  ): Order => {
    const now = this.now();
    const order: Order = {
      id,
      userId,
      type,
      status: "OPEN",
      filledQty: 0,
      qty,
      price,
      market: "AXIS",
      side,
      createdAt: now,
      updatedAt: now,
    };
    if (this.ctx) order.seq = this.ctx.seq;
    this.changed(order);
    this.ORDERS.push(order);
    this.orderIndex.set(id, order);
    return order;
  };

  private filledResponse = (clientId: string, order: Order, fills: Fill[]): EngineResponse => {
    const notional = fills.reduce((s, f) => s + f.price * f.filledQty, 0);
    return {
      clientId,
      ok: true,
      data: {
        message: "Order swapped successfully",
        data: {
          status: order.status,
          orderId: order.id,
          fills,
          filledQty: order.filledQty,
          averagePrice: order.filledQty > 0 ? notional / order.filledQty : null,
        },
      },
    };
  };

  /** db-worker events: every touched maker order, then the taker with its fills, then the book. */
  /** Makers and fills go into the command's single event (see runCommand). */
  private publishResult = (taker: Order, fills: Fill[], _plan: Plan) => {
    for (const f of fills) this.changed(this.orderIndex.get(f.makerOrderId)!);
    this.changed(taker);
    this.ctx?.fills.push(...fills);
    this.sendOrderbook();
  };

  // ---------------------------------------------------------------------------
  // Matching
  // ---------------------------------------------------------------------------

  /** Opposite-side price levels, best first: asks ascending, bids descending. */
  private levelsFor = (takerSide: orderSide): [number, OrderBookOrder][] => {
    const side: BookSide = takerSide === "BUY" ? "asks" : "bids";
    const levels = Object.entries(this.USERORDERBOOK.AXIS[side]).map(
      ([p, l]) => [Number(p), l] as [number, OrderBookOrder],
    );
    levels.sort((a, b) => (takerSide === "BUY" ? a[0] - b[0] : b[0] - a[0]));
    return levels;
  };

  /**
   * Walk the book price-time (FIFO) and decide which resting orders a taker
   * would hit, without changing anything.
   *  limitPrice: null = market (any price crosses)
   *  maxQty:     stop after this many units (null = no unit limit)
   *  maxQuote:   stop after spending/receiving this much INR (null = no limit);
   *              quantities are floored to whole units in this mode
   */
  private plan = (
    takerUserId: string,
    takerSide: orderSide,
    limitPrice: number | null,
    maxQty: number | null,
    maxQuote: number | null,
  ): Plan => {
    const fills: PlannedFill[] = [];
    let remQty = maxQty ?? Infinity;
    let remQuote = maxQuote ?? Infinity;

    for (const [price, level] of this.levelsFor(takerSide)) {
      if (limitPrice !== null) {
        if (takerSide === "BUY" && price > limitPrice) break;
        if (takerSide === "SELL" && price < limitPrice) break;
      }
      for (const entry of level.users) {
        if (remQty <= 0 || remQuote <= 0) return { fills, selfTrade: false };
        if (entry.qty <= 0) continue;
        if (entry.id === takerUserId) return { fills, selfTrade: true };
        let q = Math.min(remQty, entry.qty);
        if (maxQuote !== null) q = Math.min(q, Math.floor(remQuote / price));
        if (q <= 0) return { fills, selfTrade: false };
        fills.push({ entry, level, price, q });
        remQty -= q;
        remQuote -= q * price;
      }
    }
    return { fills, selfTrade: false };
  };

  /**
   * Apply a plan: move balances, release locks, shrink/remove book entries,
   * update maker orders and record one fill per maker.
   *  takerBuyLockPrice: the per-unit price the taker reserved INR at
   *  (its limit price), or null when it reserved exactly the fill cost (market).
   */
  private execute = (taker: Order, plan: Plan, takerBuyLockPrice: number | null): Fill[] => {
    const fills: Fill[] = [];
    const takerBal = this.ensureBalance(taker.userId);

    for (const { entry, level, price, q } of plan.fills) {
      const maker = this.orderIndex.get(entry.orderId)!;
      const makerBal = this.ensureBalance(maker.userId);
      const buyer = taker.side === "BUY" ? takerBal : makerBal;
      const seller = taker.side === "BUY" ? makerBal : takerBal;

      buyer.INR.total -= price * q;
      buyer.AXIS.total += q;
      seller.INR.total += price * q;
      seller.AXIS.total -= q;
      const fillId = deterministicId("fill", taker.id, maker.id);
      const buyerId = taker.side === "BUY" ? taker.userId : maker.userId;
      const sellerId = taker.side === "BUY" ? maker.userId : taker.userId;
      this.ledger(buyerId, "INR", -price * q, "trade", fillId);
      this.ledger(buyerId, "AXIS", q, "trade", fillId);
      this.ledger(sellerId, "AXIS", -q, "trade", fillId);
      this.ledger(sellerId, "INR", price * q, "trade", fillId);

      // maker releases what it reserved when it rested (bids rest at their own price)
      if (maker.side === "BUY") makerBal.INR.locked -= maker.price * q;
      else makerBal.AXIS.locked -= q;
      // taker releases what it reserved for this part of the order
      if (taker.side === "BUY") takerBal.INR.locked -= (takerBuyLockPrice ?? price) * q;
      else takerBal.AXIS.locked -= q;

      const now = this.now();
      maker.filledQty += q;
      maker.status = maker.filledQty >= maker.qty ? "FILLED" : "PARTIAL_FILLED";
      maker.updatedAt = now;
      taker.filledQty += q;
      taker.updatedAt = now;

      entry.qty -= q;
      level.totalQuantity -= q;
      if (entry.qty <= 0) {
        level.users.splice(level.users.indexOf(entry), 1);
        // a level's createdAt is the time of its oldest resting order (so a
        // book rebuilt from the open orders is identical to the live one)
        if (level.users[0]) level.createdAt = level.users[0].createdAt;
      }
      if (level.users.length === 0) {
        const side: BookSide = maker.side === "BUY" ? "bids" : "asks";
        delete this.USERORDERBOOK.AXIS[side][price];
      }
      this.USERORDERBOOK.AXIS.lastTradedPrice = price;

      const fill: Fill = {
        id: fillId,
        makerOrderId: maker.id,
        takerOrderId: taker.id,
        makerId: maker.userId,
        takerId: taker.userId,
        filledQty: q,
        askedQty: taker.qty,
        price,
        asset: "AXIS",
        type: "TAKER",
        side: taker.side,
        createdAt: now,
      };
      this.FILLS.push(fill);
      fills.push(fill);
    }
    return fills;
  };

  private addToBook = (order: Order, qty: number) => {
    const side: BookSide = order.side === "BUY" ? "bids" : "asks";
    const levels = this.USERORDERBOOK.AXIS[side];
    const createdAt = new Date(order.createdAt).getTime();
    const level = (levels[order.price] ??= { createdAt, totalQuantity: 0, users: [] });
    level.users.push({
      id: order.userId,
      orderId: order.id,
      qty,
      price: order.price,
      createdAt,
    });
    level.totalQuantity += qty;
  };

  // ---------------------------------------------------------------------------
  // Cancel
  // ---------------------------------------------------------------------------

  cancelOrder = (clientId: string, userId: string, orderId: string): EngineResponse => {
    const order = this.orderIndex.get(orderId);
    if (!order || order.userId !== userId) {
      return { clientId, ok: false, error: "Order with the given Id not found" };
    }
    if (!OPEN_STATUSES.has(order.status)) {
      return { clientId, ok: false, error: "Order is not open" };
    }

    const side: BookSide = order.side === "BUY" ? "bids" : "asks";
    const level = this.USERORDERBOOK.AXIS[side][order.price];
    if (level) {
      const idx = level.users.findIndex((u) => u.orderId === orderId);
      if (idx !== -1) {
        level.totalQuantity -= level.users[idx]!.qty;
        level.users.splice(idx, 1);
        if (level.users[0]) level.createdAt = level.users[0].createdAt;
      }
      if (level.users.length === 0) delete this.USERORDERBOOK.AXIS[side][order.price];
    }

    const remaining = order.qty - order.filledQty;
    const balance = this.ensureBalance(userId);
    if (order.side === "BUY") balance.INR.locked -= order.price * remaining;
    else balance.AXIS.locked -= remaining;

    order.status = "CANCELLED";
    order.updatedAt = this.now();

    this.changed(order);
    this.sendOrderbook();

    return {
      clientId,
      ok: true,
      data: { message: "Order deleted successfully", data: undefined },
    };
  };

  // ---------------------------------------------------------------------------
  // Events
  // ---------------------------------------------------------------------------

  /**
   * Publish an event on common-stream. The payload is serialized synchronously
   * (so later state changes cannot leak into it) and events keep their order
   * because they share one connection. A Redis failure is logged, never thrown
   * into the matching code. (Making events durable is Phase 3.)
   */
  private emit(data: RedisDbQueueData) {
    redisManager
      .addToStream(COMMON_STREAM_CONFIGS.stream, { type: "engine-to-common", data })
      .catch((e: unknown) => console.error("[engine] could not publish event", data.type, e));
  }


  sendOrderbook() {
    if (this.replaying) return; // one book is broadcast after the replay instead
    this.emit({ type: "order_book", data: { orderBook: this.USERORDERBOOK } });
  }

  // ---------------------------------------------------------------------------
  // Commands, clock, ledger
  // ---------------------------------------------------------------------------

  /**
   * Apply one state-changing command (create/cancel order, deposit) taken from
   * the journal entry `seq`, written at time `ts`. Time and ids come from the
   * entry, never from the wall clock, so replaying the journal on top of a
   * snapshot rebuilds exactly the same state. Emits ONE `engine_command` event
   * with everything the command changed (the db-worker writes it in one
   * transaction, so Postgres is never "half a command" ahead).
   */
  runCommand = <T>(seq: string, ts: number, fn: () => T): T => {
    this.ctx = { seq, ts, touched: new Set(), lines: [], orders: new Map(), fills: [] };
    try {
      return fn();
    } finally {
      const ctx = this.ctx;
      this.ctx = null;
      this.lastSeq = seq;
      const balances: Balance = {};
      for (const userId of ctx.touched) balances[userId] = structuredClone(this.BALANCES[userId]!);
      this.emit({
        type: "engine_command",
        data: {
          seq,
          ts,
          orders: [...ctx.orders.values()],
          fills: ctx.fills,
          balances,
          lines: ctx.lines,
          lastTradedPrice: {
            AXIS: this.USERORDERBOOK.AXIS.lastTradedPrice,
            TATA: this.USERORDERBOOK.TATA.lastTradedPrice,
          },
        },
      });
    }
  };

  private now = () => new Date(this.ctx?.ts ?? Date.now());

  private changed = (order: Order) => {
    this.ctx?.orders.set(order.id, order);
  };

  private ledger = (userId: string, asset: BalanceKey, delta: number, reason: LedgerReason, refId: string) => {
    if (!this.ctx || delta === 0) return;
    this.ctx.lines.push({ id: deterministicId("ledger", reason, refId, userId, asset), userId, asset, delta, reason, refId });
  };

  /** The stored balance of a user, created with the starting grant on first use. */
  private ensureBalance = (userId: string) => {
    let balance = this.BALANCES[userId];
    if (!balance) {
      balance = this.BALANCES[userId] = {
        AXIS: { locked: 0, total: this.defaultBalance.AXIS },
        INR: { locked: 0, total: this.defaultBalance.INR },
      };
      this.ledger(userId, "INR", this.defaultBalance.INR, "signup_grant", userId);
      this.ledger(userId, "AXIS", this.defaultBalance.AXIS, "signup_grant", userId);
    }
    this.ctx?.touched.add(userId);
    return balance;
  };

  // ---------------------------------------------------------------------------
  // State export / import (snapshots, recovery)
  // ---------------------------------------------------------------------------

  exportState = (): EngineState => ({
    version: 2,
    unit: "paise",
    lastSeq: this.lastSeq,
    orders: this.ORDERS,
    fills: this.FILLS,
    balances: this.BALANCES,
    lastTradedPrice: {
      AXIS: this.USERORDERBOOK.AXIS.lastTradedPrice,
      TATA: this.USERORDERBOOK.TATA.lastTradedPrice,
    },
    positions: this.POSITIONS,
    positionsMaps: this.POSITIONS_MAPS,
  });

  importState = (state: EngineState) => {
    const toDate = (d: unknown) => new Date(d as string);
    this.ORDERS = state.orders.map((o) => ({ ...o, createdAt: toDate(o.createdAt), updatedAt: toDate(o.updatedAt) }));
    this.FILLS = state.fills.map((f) => ({ ...f, createdAt: toDate(f.createdAt) }));
    this.BALANCES = structuredClone(state.balances);
    this.POSITIONS = state.positions ?? [];
    this.POSITIONS_MAPS = state.positionsMaps ?? { LONG: {}, SHORT: {} };
    this.USERORDERBOOK = emptyBook();
    this.USERORDERBOOK.AXIS.lastTradedPrice = state.lastTradedPrice?.AXIS ?? 0;
    this.USERORDERBOOK.TATA.lastTradedPrice = state.lastTradedPrice?.TATA ?? 0;
    this.lastSeq = state.lastSeq;
    this.normalizeLoadedState();
  };

  // ---------------------------------------------------------------------------
  // Reads
  // ---------------------------------------------------------------------------

  getSymbolDepth = (symbol: string) => {
    // symbol === CURRENCY-STOCK (INR-AXIS)
    const stock = symbol.split("-")[1] as OrderBookKey | undefined;
    if (!stock) return null;
    return this.USERORDERBOOK[stock];
  };

  getFills = (userId?: string, orderId?: string) => {
    return this.FILLS.filter((f) => {
      const userMatch = !userId || f.takerId === userId || f.makerId === userId;
      const orderMatch = !orderId || f.makerOrderId === orderId || f.takerOrderId === orderId;
      return (userId || orderId) && userMatch && orderMatch;
    });
  };

  getOrder = (orderId: string, userId: string) => {
    const order = this.orderIndex.get(orderId);
    if (!order || order.userId !== userId || order.status === "CANCELLED") return undefined;
    return order;
  };

  getOrders = (userId: string, open?: boolean) => {
    return this.ORDERS.filter((o) => o.userId === userId && (!open || OPEN_STATUSES.has(o.status)));
  };

  /** Read-only: a user without a stored balance sees the starting grant (nothing is created). */
  getUserBalance = (userId: string) => {
    return (
      this.BALANCES[userId] ?? {
        AXIS: { locked: 0, total: this.defaultBalance.AXIS },
        INR: { locked: 0, total: this.defaultBalance.INR },
      }
    );
  };

  getAllBalances = () => ({ lastSeq: this.lastSeq, balances: this.BALANCES });

  /** amount in paise */
  addUserBalance = (userId: string, amount: number) => {
    if (!Number.isSafeInteger(amount) || amount <= 0) return false;
    const balance = this.ensureBalance(userId);
    balance.INR.total += amount;
    this.ledger(userId, "INR", amount, "deposit", this.ctx?.seq ?? "untracked");
    return true;
  };

  getLastTradingPrice() {
    return this.USERORDERBOOK["AXIS"].lastTradedPrice;
  }

  getTrades = () => {
    return this.ORDERS.filter((ord) => ord.status === "FILLED" || ord.status === "PARTIAL_FILLED");
  };

  // ---------------------------------------------------------------------------
  // Positions (PERPS). Not reachable from the API: placeOrder only accepts SPOT.
  // Kept unchanged for the liquidation helpers in utils.ts; redesigned later.
  // ---------------------------------------------------------------------------

  createPosition = (position: Position) => {
    this.POSITIONS.push(position);

    // create postion map using price and users
    // TODO: it will be liquidationPrice or price (that the user traded on)
    if (!this.POSITIONS_MAPS[position.type][position.liquidationPrice]) {
      this.POSITIONS_MAPS[position.type][position.liquidationPrice] = [];
    }

    this.POSITIONS_MAPS[position.type][position.liquidationPrice]!.push(position.userId);
  };

  getAllPositions = (orderId?: string) => {
    if (orderId) {
      return this.POSITIONS.filter((pos) => pos.orderId === orderId);
    }
    return this.POSITIONS;
  };

  getLiquidablePosition = (price: number, qty: number, type: postionType) => {
    if (type === "LONG") {
      return this.getAllPositions()
        .filter((pos) => pos.type !== "LONG")
        .find((pos) => pos.averagePrice >= price && pos.qty >= qty);
    } else {
      return this.getAllPositions()
        .filter((pos) => pos.type !== "SHORT")
        .find((pos) => pos.averagePrice <= price && pos.qty >= qty);
    }
  };

  getPosition = (userId: string) => {
    return this.getAllPositions().find((ps) => ps.userId === userId);
  };

  getAllPositionsMaps = () => {
    return this.POSITIONS_MAPS;
  };

  calculateAveragePrice = (userId: string, type: orderType) => {
    const orders = this.getOrders(userId);

    let totalPrice = 0;
    let totalQty = 0;

    for (let i = 0; i < orders.length; i++) {
      const order = orders[i];
      if (!order) continue;
      if (order.type !== type) continue;

      totalPrice += order.price * order.qty;
      totalQty += order.qty;
    }

    return totalPrice / totalQty;
  };

  calculateFinalPriceWithLeverage = (userId: string, price: number, qty: number) => {
    const balance = this.ensureBalance(userId);

    // 1 = 1x || 2 = 2x and so on
    let leverage = 0;
    let lockedPrice = 0;

    const priceAskedByUser = price * qty;

    const userActualBalance = balance.INR.total - balance.INR.locked;

    if (userActualBalance >= priceAskedByUser) {
      lockedPrice = priceAskedByUser;
      leverage = 1;
    } else {
      lockedPrice = userActualBalance;
      leverage = priceAskedByUser / userActualBalance;
    }

    return { leverage, priceAskedByUser, userActualBalance, lockedPrice };
  };

  deletePosition = (userId: string) => {
    const position = this.getAllPositions().find((pos) => pos.userId === userId);
    if (!position) return;

    this.POSITIONS = this.POSITIONS.filter((pos) => pos.userId !== userId);
    delete this.POSITIONS_MAPS[position.type][position.liquidationPrice];
  };

  handlePosistionCreationAndCompensation = (
    userId: string,
    orderBookKey: number,
    availableQty: number,
    side: orderSide,
    type: orderType,
    presentUser: boolean,
    orderId: string,
  ) => {
    const position = this.getPosition(userId);
    const usersPriceIncludingLeverage = this.calculateFinalPriceWithLeverage(userId, orderBookKey, availableQty);
    const { leverage, priceAskedByUser } = usersPriceIncludingLeverage;

    const averagePrice = this.calculateAveragePrice(userId, type);
    const margin = priceAskedByUser / leverage;
    let liquidationPrice = 0;

    if (presentUser) {
      if (side === "BUY") {
        liquidationPrice = averagePrice * LIQUIDATION_PERCENTAGE;
      } else {
        liquidationPrice = averagePrice + (averagePrice - averagePrice * LIQUIDATION_PERCENTAGE);
      }
    } else {
      if (side === "BUY") {
        liquidationPrice = averagePrice + (averagePrice - averagePrice * LIQUIDATION_PERCENTAGE);
      } else {
        liquidationPrice = averagePrice * LIQUIDATION_PERCENTAGE;
      }
    }

    let currentType: postionType;

    if (presentUser) {
      currentType = side === "BUY" ? "LONG" : "SHORT";
    } else {
      currentType = side === "BUY" ? "SHORT" : "LONG";
    }

    if (!position) {
      this.createPosition({
        averagePrice,
        liquidationPrice,
        margin,
        market: "AXIS",
        qty: availableQty,
        type: currentType,
        userId,
        orderId,
        pnl: 0,
        isProfit: false,
      });
    } else {
      if (position.type === currentType) {
        this.deletePosition(userId);
        this.createPosition({
          averagePrice,
          liquidationPrice,
          margin,
          market: "AXIS",
          qty: position.qty + availableQty,
          type: position.type,
          userId,
          orderId,
          pnl: position.pnl,
          isProfit: false,
        });
      } else {
        // if user already had 4 long and done a 4 short then delete the position
        if (position.qty === availableQty) {
          this.deletePosition(userId);
        } else if (position.qty > availableQty) {
          this.deletePosition(userId);
          this.createPosition({
            averagePrice,
            liquidationPrice,
            margin,
            market: "AXIS",
            qty: position.qty - availableQty,
            type: position.type,
            userId,
            orderId,
            pnl: position.pnl,
            isProfit: false,
          });
        } else {
          this.deletePosition(userId);
          this.createPosition({
            averagePrice,
            liquidationPrice,
            margin,
            market: "AXIS",
            qty: availableQty - position.qty,
            type: currentType,
            userId,
            orderId,
            pnl: 0,
            isProfit: false,
          });
        }
      }
    }
  };

}

export const engineStore = EngineStore.getInstance();
