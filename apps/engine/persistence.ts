import fs from "node:fs";
import path from "node:path";
import type { Balance, Fill, Order, OrderBookKey } from "@repo/common/common";
import type { EngineState } from "./engine-store";

/**
 * Where the engine keeps its snapshot. In Docker this is a named volume
 * (ENGINE_DATA_DIR=/data), never the image, so a redeploy keeps it.
 */
export const DATA_DIR = path.resolve(process.env.ENGINE_DATA_DIR ?? "./data");
const SNAPSHOT = path.join(DATA_DIR, "snapshot.json");

/**
 * Write atomically: temp file -> fsync -> rename. A crash mid-write leaves the
 * previous snapshot intact; a reader never sees half a file.
 */
export function writeSnapshot(state: EngineState) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${SNAPSHOT}.tmp`;
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeSync(fd, JSON.stringify({ ...state, savedAt: new Date().toISOString() }));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, SNAPSHOT);
}

/** The snapshot, or null if there is none. A corrupt one is set aside, not trusted. */
export function readSnapshot(): EngineState | null {
  if (!fs.existsSync(SNAPSHOT)) return null;
  try {
    const state = JSON.parse(fs.readFileSync(SNAPSHOT, "utf8")) as EngineState;
    if (state.version !== 2 || state.unit !== "paise" || typeof state.lastSeq !== "string") {
      throw new Error(`unknown snapshot format (version ${state.version})`);
    }
    return state;
  } catch (e) {
    const aside = `${SNAPSHOT}.corrupt-${Date.now()}`;
    fs.renameSync(SNAPSHOT, aside);
    console.error(`[engine] snapshot unreadable, moved to ${aside}:`, e);
    return null;
  }
}

const LEGACY_FILES = ["orders.json", "balances.json", "fills.json", "orderbook.json", "positions.json", "positions-maps.json"];

/**
 * One-time migration: the JSON files the Phase 0-2 engine wrote (prices and
 * INR in whole RUPEES). Put them in DATA_DIR before the first Phase 3 boot to
 * keep that state. Returns null if there are none.
 */
export function readLegacyFiles(dir: string = DATA_DIR): EngineState | null {
  const file = (f: string) => path.join(dir, f);
  if (!fs.existsSync(file("orders.json")) || !fs.existsSync(file("balances.json"))) return null;
  const read = <T>(f: string, fallback: T): T => (fs.existsSync(file(f)) ? JSON.parse(fs.readFileSync(file(f), "utf8")) : fallback);
  const paise = (rupees: number) => Math.round(rupees * 100);

  const orders = read<Order[]>("orders.json", []).map((o) => ({ ...o, price: paise(o.price) }));
  const fills = read<Fill[]>("fills.json", []).map((f) => ({ ...f, price: paise(f.price) }));
  const balances = read<Balance>("balances.json", {});
  for (const b of Object.values(balances)) {
    b.INR.total = paise(b.INR.total);
    b.INR.locked = paise(b.INR.locked); // recomputed from open orders anyway
  }
  const book = read<Record<OrderBookKey, { lastTradedPrice?: number }>>("orderbook.json", {} as never);
  return {
    version: 2,
    unit: "paise",
    lastSeq: "0-0",
    orders,
    fills,
    balances,
    lastTradedPrice: { AXIS: paise(book.AXIS?.lastTradedPrice ?? 0), TATA: paise(book.TATA?.lastTradedPrice ?? 0) },
    positions: read("positions.json", []),
    positionsMaps: read("positions-maps.json", { LONG: {}, SHORT: {} }),
  };
}

/** After a successful import + first snapshot, keep the old files but out of the way. */
export function retireLegacyFiles() {
  for (const f of LEGACY_FILES) {
    const p = path.join(DATA_DIR, f);
    if (fs.existsSync(p)) fs.renameSync(p, `${p}.imported`);
  }
}
