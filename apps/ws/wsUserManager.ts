import { type ClientOrderBook, type UserBasedOrderBook } from "@repo/common/common";
import { WebSocket } from "ws";

/** "INR-AXIS", "INR/AXIS", "axis" -> "AXIS" (the only market for now). */
export function roomFor(symbol: unknown): string | null {
  if (typeof symbol !== "string" || symbol.length === 0) return null;
  return symbol.split(/[-/]/).at(-1)!.toUpperCase();
}

export function toClientOrderBook(book: UserBasedOrderBook["AXIS"]): ClientOrderBook {
  return {
    lastTradedPrice: book.lastTradedPrice,
    asks: Object.entries(book.asks).map(([price, level]) => ({ price: Number(price), qty: level.totalQuantity })),
    bids: Object.entries(book.bids).map(([price, level]) => ({ price: Number(price), qty: level.totalQuantity })),
  };
}

/**
 * Sockets grouped by room. A Set means subscribing twice is harmless, and a
 * closed socket is removed from every room.
 */
class WsUserManager {
  private rooms = new Map<string, Set<WebSocket>>();
  private lastMessage = new Map<string, string>();

  subscribe(room: string, ws: WebSocket) {
    let set = this.rooms.get(room);
    if (!set) this.rooms.set(room, (set = new Set()));
    const isNew = !set.has(ws);
    set.add(ws);
    // a new subscriber gets the current book right away
    const last = this.lastMessage.get(room);
    if (isNew && last && ws.readyState === WebSocket.OPEN) ws.send(last);
  }

  unsubscribe(room: string, ws: WebSocket) {
    this.rooms.get(room)?.delete(ws);
  }

  remove(ws: WebSocket) {
    for (const set of this.rooms.values()) set.delete(ws);
  }

  broadcastOrderBook(room: string, book: UserBasedOrderBook["AXIS"]) {
    const message = JSON.stringify({ type: "order_book", data: toClientOrderBook(book) });
    this.lastMessage.set(room, message);
    for (const ws of this.rooms.get(room) ?? []) {
      if (ws.readyState === WebSocket.OPEN) ws.send(message);
    }
  }

  get size() {
    let n = 0;
    for (const set of this.rooms.values()) n += set.size;
    return n;
  }
}

export const wsUserManager = new WsUserManager();
