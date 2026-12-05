import z, { type ZodError } from "zod";
import { sign, verify, type JwtPayload } from "jsonwebtoken";
import { type UTCTimestamp } from "lightweight-charts";

export const zodErrorMessage = ({ error }: { error: ZodError }) => {
  return error.issues.map((er) => `${er.path.join(".")}: ${er.message}`).join(", ");
};

export const getKlinesSchema = z.object({
  market: z.enum(["AXIS", "TATA"]),
  interval: z.enum(["1m", "1h", "1d", "1w"]),
});

export const signupSchema = z.object({
  email: z.email(),
  password: z.string().min(3, "password should be atleast 4 words"),
});

// ---------------------------------------------------------------------------
// Money. The API speaks RUPEES (max 2 decimals); the engine, Redis events and
// Postgres use integer PAISE. Quantities are whole units everywhere.
// Convert only at the edges (http, ws) with the helpers below.
// ---------------------------------------------------------------------------
export const PAISE_PER_RUPEE = 100;
export const toPaise = (rupees: number) => Math.round(rupees * PAISE_PER_RUPEE);
export const fromPaise = (paise: number) => paise / PAISE_PER_RUPEE;
const hasAtMost2Decimals = (n: number) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-6;
/** rupee amount: finite, >= 0, at most 2 decimals (whole paise) */
export const rupees = () =>
  z.number().nonnegative().refine(hasAtMost2Decimals, "at most 2 decimal places (whole paise)");
/** quantity: whole units */
export const units = () => z.number().int("quantity must be a whole number").nonnegative();

export const addBalanceSchema = z.object({
  amount: rupees().min(20000),
});

export const signinSchema = z.object({
  email: z.email(),
  password: z.string().min(3, "password should be atleast 4 words"),
});

export const deleteSingleOrderSchema = z.object({
  orderId: z.uuid(),
});

export const getSymbolDepthSchema = z.object({
  symbol: z.string().includes("-"),
});

export const getSingleOrderSchema = z.object({
  orderId: z.uuid(),
  userId: z.uuid(),
});

export const getOrdersSchema = z.object({
  open: z.boolean().default(false),
  userId: z.uuid(),
});

export const createOrderSchema = z.object({
  userId: z.uuid(),
  orderId: z.uuid(),
  symbol: z.string().includes("/"),
  price: rupees(),
  qty: units(),
  side: z.enum(["BUY", "SELL"]),
  type: z.enum(["LIMIT", "MARKET"]),
  market: z.enum(["SPOT", "PERPS"]),
  way: z.enum(["MANUAL", "EXCHANGE"]),
});

export const createOrderClientSchema = z.object({
  symbol: z.string().includes("/"),
  price: rupees(),
  qty: units(),
  side: z.enum(["BUY", "SELL"]),
  type: z.enum(["LIMIT", "MARKET"]),
  market: z.enum(["SPOT", "PERPS"]),
});

export type CreateOrder = z.infer<typeof createOrderSchema>;

export const generateToken = (userId: string, secret: string) => {
  return sign({ userId }, secret);
};

export const verifyToken = (token: string, secret: string) => {
  try {
    return verify(token, secret) as JwtPayload;
  } catch (e) {
    return null;
  }
};

export type RedisDbQueueData =
  | {
      type: "create_order_fills_position";
      data: {
        order: Order,
        fills: Fill[],
        positions: Position[],
      }
    }
    | {
      type: "cancel_order";
      data: { orderId: string; userId: string };
    }
  | {
    type: "order_book",
    data: { orderBook: UserBasedOrderBook }
  }
  | {
    // THE event of a state-changing engine command (journal entry `seq`):
    // everything it changed, written by the db-worker in ONE transaction.
    type: "engine_command",
    data: EngineCommandEvent
  }

export type RedisWsQueueData =
  // | {
  //     type: "order_book";
  //     data: OrderBook
  //   }
  | {
      type: "order_book";
      data: UserBasedOrderBook
    }

export type LedgerReason = "trade" | "deposit" | "signup_grant";

export type LedgerLine = {
  /** deterministic, so a replayed event inserts nothing twice */
  id: string;
  userId: string;
  asset: BalanceKey;
  /** INR in paise, AXIS in units */
  delta: number;
  reason: LedgerReason;
  refId: string;
};

export type EngineCommandEvent = {
  seq: string;
  ts: number;
  /** final state of every order the command created or changed */
  orders: Order[];
  /** fills the command created */
  fills: Fill[];
  /** absolute balances of every user the command touched */
  balances: Balance;
  /** every change of a total balance, with its reason */
  lines: LedgerLine[];
  lastTradedPrice: Record<OrderBookKey, number>;
};

export type RedisQueueData =
  | {
      type: "create_order";
      data: CreateOrder;
      clientId: string;
      responseStream: string; 
}
  | {
      type: "cancel_order";
      data: { orderId: string; userId: string };
      clientId: string;
      responseStream: string;
}
  | {
      type: "get_order";
      data: { orderId: string; userId: string };
      clientId: string;
      responseStream: string;
}
  | {
      type: "get_depth";
      data: { symbol: string };
      clientId: string;
      responseStream: string;
}
  | {
      type: "get_orders";
      data: { userId: string; open?: boolean };
      clientId: string;
      responseStream: string;
}
  | {
      type: "get_fills";
      data: { userId: string };
      clientId: string;
      responseStream: string;
}
  | {
      type: "get_trades";
      data: null;
      clientId: string;
      responseStream: string;
}
  | {
      type: "get_user_balance";
      data: { userId: string };
      clientId: string;
      responseStream: string;
}
  | {
      type: "add_user_balance";
      data: { userId: string, amount: number };
      clientId: string;
      responseStream: string;
    }
  | {
      // internal (reconciliation script), not exposed over HTTP
      type: "get_all_balances";
      data: null;
      clientId: string;
      responseStream: string;
    };

export type EngineCommandType =
  | "create_order"
  | "get_depth"
  | "get_user_balance"
  | "get_order"
  | "get_orders"
  | "get_fills"
  | "cancel_order";

export type EngineResponse =  {
  clientId: string;
  ok: boolean;
  data?: {
    message: string,
    data: unknown
  }
  error?: string;
}

export type BeforeOrderResponse = EngineResponse & {
  type: "ORDER_IN_ORDERBOOK" | "ERROR" | "AVAILABLE_PRICE"
}

export type BalanceKey = "INR" | "AXIS";

export type Balance = Record<
  string,
  Record<
    BalanceKey,
    {
      total: number;
      locked: number;
    }
  >
>;

export type Profile = {
  id: string;
  name: string;
}

export type Order = {
  id: string;
  userId: string;
  market: OrderBookKey;
  price: number;
  qty: number;
  type: orderType;
  side: orderSide
  filledQty: number;
  status: orderStatus;
  createdAt: Date;
  updatedAt: Date;
  /** journal entry of the command that created it (FIFO order on recovery) */
  seq?: string;
};

export type OrderBook = Record<
  OrderBookKey,
  {
    bids: Record<
      number,
      {
        totalQuantity: number;
      }
    >;
    asks: Record<
      number,
      {
        totalQuantity: number;
      }
    >;
    lastTradedPrice: number;
  }
>;

export type orderStatus = "FILLED" | "CANCELLED" | "PARTIAL_FILLED" | "OPEN";
export type orderSide = "BUY" | "SELL";
export type orderType = "LIMIT" | "MARKET";
export type OrderBookKey = "AXIS" | "TATA";


// export type OrderBookOrder = {
//   totalQuantity: number;
//   userId: string
//   price: number, 
//   createdAt: Date
// }

// id = userId of the resting order's owner, orderId = that order
export type UserInOrderBook = { id: string, orderId: string, qty: number, price: number, createdAt: number }

export type OrderBookOrder = { 
  totalQuantity: number, 
  createdAt: number, 
  users: UserInOrderBook[] 
}

export type UserBasedOrderBook = Record<
  OrderBookKey,
  {
    bids: Record<
      number,
      OrderBookOrder
    >;
    asks: Record<
      number,
      OrderBookOrder
    >;
    lastTradedPrice: number;
  }
>;

export type ClientOrderBook = {
  asks: {
    price: number;
    qty: number;
  }[];
  bids: {
    price: number;
    qty: number;
  }[];
  lastTradedPrice: number;
}

export type postionType = "LONG" | "SHORT"

export type Position = {
  market: OrderBookKey;
  type: postionType;
  qty: number;
  margin: number;
  pnl: number;
  liquidationPrice: number;
  averagePrice: number;
  userId: string
  orderId: string
  isProfit: boolean
}

// LONG: {
  //  liquidationPice: userIds (string[])
// }
export type POSITIONS_MAPS = Record<postionType, Record<number, string[]>>

export type fillType = "MAKER" | "TAKER";

export type Fill = {
  id: string;
  makerOrderId: string;
  takerOrderId: string;
  makerId: string;
  takerId: string;
  filledQty: number,
  askedQty: number;
  price: number;
  asset: OrderBookKey;
  type: fillType;
  side: orderSide;
  createdAt: Date;
};

export type REDIS_QUEUE_TYPE = "http-to-orderbook-queue" | "orderbook-to-db-queue" | "orderbook-to-ws-queue"

export type MessageType = {
	name: string;
	putting_stream_message_id: string;
	messages: { id: string, message: {
    data: string // we have to parse it as engineResponse
    // data: EngineResponse | RedisQueueData | RedisDbQueueData
  } }[]
}

export type Candle = {
  timestamp: UTCTimestamp;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
};

export type ChartData = {
  time: string;
  open: number;
  high: number;
  low: number;
  close: number;
};

export const LIQUIDATION_PERCENTAGE = 0.2 // 20%
export const ORDER_BATCHER_LENGTH = 5;

// Requests from http to the engine. One consumer group; the consumer name is
// stable so a restarted engine finds its own pending messages.
export const ORDER_ENGINE_STREAM_CONFIGS = {
	stream: "order-engine-stream",
	group_name: "order-engine-group",
	consumer_grp: "engine-1",
}

// Engine events (order updates, fills, cancels, book snapshots).
// Readers: db-worker (consumer group below) and ws (plain XREAD, no group).
export const COMMON_STREAM_CONFIGS = {
	stream: "common-stream",
}

export const DB_WORKER_STREAM_CONFIGS = {
	stream: COMMON_STREAM_CONFIGS.stream,
	group_name: "db-worker-group",
	consumer_grp: "db-worker-1",
	// created at the end of the stream, so a first deploy does not replay
	// historic events into Postgres
	start_id: "$",
}

/**
 * The engine's write-ahead journal: every state-changing command it accepted,
 * in order, with the time it was applied. Snapshot + journal = engine state.
 */
export const ENGINE_JOURNAL_STREAM = "engine-journal";
/** Redis key the db-worker sets to the last journal seq it fully persisted. */
export const DB_CHECKPOINT_KEY = "engine:db-checkpoint";

/** Compare Redis stream ids ("ms-seq"): <0, 0, >0. */
export function compareStreamIds(a: string, b: string): number {
  const [am = 0, as = 0] = a.split("-").map(Number);
  const [bm = 0, bs = 0] = b.split("-").map(Number);
  return am !== bm ? am - bm : as - bs;
}

/** Engine requests time out after this long (http answers 504). */
export const ENGINE_REQUEST_TIMEOUT_MS = 5000

// ---------------------------------------------------------------------------
// Engine (paise) -> API (rupees) views
// ---------------------------------------------------------------------------
export function apiOrder(o: Order) {
  const { seq: _seq, ...rest } = o;
  return { ...rest, price: fromPaise(o.price) };
}

export function apiFill(f: Fill) {
  return { ...f, price: fromPaise(f.price) };
}

export function apiBalance(b: Balance[string]) {
  return {
    AXIS: { ...b.AXIS },
    INR: { locked: fromPaise(b.INR.locked), total: fromPaise(b.INR.total) },
  };
}

export function toClientOrderBook(book: UserBasedOrderBook["AXIS"]): ClientOrderBook {
  return {
    lastTradedPrice: fromPaise(book.lastTradedPrice),
    asks: Object.entries(book.asks).map(([price, level]) => ({ price: fromPaise(Number(price)), qty: level.totalQuantity })),
    bids: Object.entries(book.bids).map(([price, level]) => ({ price: fromPaise(Number(price)), qty: level.totalQuantity })),
  };
}
