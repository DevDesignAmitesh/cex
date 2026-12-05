import { WebSocketServer, WebSocket } from "ws";
import { redisManager } from "@repo/redis/redis";
import { COMMON_STREAM_CONFIGS, type RedisDbQueueData } from "@repo/common/common";
import { roomFor, wsUserManager } from "./wsUserManager";

/**
 * One loop per ws process reads the engine's events (plain XREAD, no consumer
 * group: every ws instance must see every book update) and broadcasts book
 * snapshots to the sockets in that market's room.
 */
async function readEvents() {
  let lastId = "$"; // only new events; after the first read we continue from the last id seen
  for (;;) {
    try {
      const messages = await redisManager.readStream(COMMON_STREAM_CONFIGS.stream, lastId, {
        count: 100,
        blockMs: 5000,
      });
      for (const m of messages) {
        lastId = m.id;
        let event: RedisDbQueueData;
        try {
          event = JSON.parse(m.data) as RedisDbQueueData;
        } catch {
          continue;
        }
        if (event.type === "order_book") {
          for (const [market, book] of Object.entries(event.data.orderBook)) {
            wsUserManager.broadcastOrderBook(market, book);
          }
        }
      }
    } catch (e) {
      console.error("[ws] read failed", e);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

const wss = new WebSocketServer({ port: 8080 });
const alive = new WeakMap<WebSocket, boolean>();

wss.on("connection", (ws: WebSocket) => {
  alive.set(ws, true);
  ws.on("pong", () => alive.set(ws, true));
  ws.on("close", () => wsUserManager.remove(ws));
  ws.on("error", () => wsUserManager.remove(ws));

  ws.on("message", (raw) => {
    let msg: { type?: string; payload?: { symbol?: unknown } };
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return; // ignore garbage instead of crashing the server
    }
    const room = roomFor(msg.payload?.symbol);
    if (!room) return;
    if (msg.type === "SUBSCRIBE") wsUserManager.subscribe(room, ws);
    if (msg.type === "UNSUBSCRIBE") wsUserManager.unsubscribe(room, ws);
  });
});

// Heartbeat: a socket that did not answer the last ping is dead; drop it.
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (alive.get(ws) === false) {
      wsUserManager.remove(ws);
      ws.terminate();
      continue;
    }
    alive.set(ws, false);
    ws.ping();
  }
}, 30_000);
wss.on("close", () => clearInterval(heartbeat));

readEvents();
