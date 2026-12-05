import os from "os";
import type { Response } from "express";
import {
  ENGINE_REQUEST_TIMEOUT_MS,
  ORDER_ENGINE_STREAM_CONFIGS,
  type EngineResponse,
  type RedisQueueData,
} from "@repo/common/common";
import { redisManager, STREAM_MAXLEN } from "@repo/redis/redis";

/**
 * Request/reply between this http process and the engine.
 *
 * Every process owns ONE reply stream and ONE background loop reading it.
 * Each request registers its clientId in `pending`; the loop hands every reply
 * to the request it belongs to. So concurrent requests never steal each
 * other's replies, and nothing waits forever: after ENGINE_REQUEST_TIMEOUT_MS
 * the request fails with EngineTimeout (the route answers 504) and the engine
 * skips the request if it only sees it later (it carries a deadline).
 */

// unique per process, also across container restarts (pid is often 1 there)
const REPLY_STREAM = `http-replies-${os.hostname()}-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;

export class EngineTimeout extends Error {
  constructor() {
    super("engine did not answer in time");
  }
}

type Waiter = { resolve: (r: EngineResponse) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> };
const pending = new Map<string, Waiter>();

let started = false;
function startReplyLoop() {
  if (started) return;
  started = true;
  (async () => {
    let lastId = "0"; // the stream is new and only ours, so read it from the start
    for (;;) {
      try {
        const messages = await redisManager.readStream(REPLY_STREAM, lastId, { count: 100, blockMs: 5000 });
        for (const m of messages) {
          lastId = m.id;
          let reply: EngineResponse;
          try {
            reply = JSON.parse(m.data) as EngineResponse;
          } catch {
            continue;
          }
          const waiter = pending.get(reply.clientId);
          if (!waiter) continue; // its request already timed out
          pending.delete(reply.clientId);
          clearTimeout(waiter.timer);
          waiter.resolve(reply);
        }
      } catch (e) {
        console.error("[http] reply loop error", e);
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  })();
}

type EngineRequest = RedisQueueData extends infer T
  ? T extends RedisQueueData
    ? Omit<T, "clientId" | "responseStream">
    : never
  : never;

export async function sendToEngine(
  request: EngineRequest,
  timeoutMs = ENGINE_REQUEST_TIMEOUT_MS,
): Promise<EngineResponse> {
  startReplyLoop();
  const clientId = crypto.randomUUID();
  const message = { ...request, clientId, responseStream: REPLY_STREAM } as RedisQueueData;

  const reply = new Promise<EngineResponse>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(clientId);
      reject(new EngineTimeout());
    }, timeoutMs);
    pending.set(clientId, { resolve, reject, timer });
  });

  try {
    await redisManager.addToStream(
      ORDER_ENGINE_STREAM_CONFIGS.stream,
      { type: "http-to-engine", data: message },
      { maxLen: STREAM_MAXLEN.requests, fields: { deadline: String(Date.now() + timeoutMs) } },
    );
  } catch (e) {
    const waiter = pending.get(clientId);
    if (waiter) {
      clearTimeout(waiter.timer);
      pending.delete(clientId);
    }
    throw e;
  }
  return reply;
}

/**
 * Send a request and write the HTTP answer.
 *  - engine ok      -> okStatus with the engine's data (or `map(data)`)
 *  - engine error   -> 400 with the error message
 *  - engine timeout -> 504
 *  - redis down     -> 503
 */
export async function respondFromEngine(
  res: Response,
  request: EngineRequest,
  okStatus: 200 | 201,
  map: (data: NonNullable<EngineResponse["data"]>) => unknown = (d) => d,
) {
  try {
    const reply = await sendToEngine(request);
    if (reply.ok && reply.data) return res.status(okStatus).json(map(reply.data));
    return res.status(400).json(reply.error ?? "Something went wrong");
  } catch (e) {
    if (e instanceof EngineTimeout) return res.status(504).json("Engine did not respond, please try again");
    console.error("[http] engine request failed", e);
    return res.status(503).json("Service unavailable, please try again");
  }
}

// Graceful shutdown: remove our reply stream (it would expire anyway).
let closing = false;
for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, async () => {
    if (closing) return;
    closing = true;
    await redisManager.deleteKey(REPLY_STREAM).catch(() => {});
    process.exit(0);
  });
}
