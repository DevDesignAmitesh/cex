import { createClient, type RedisClientType } from "redis";
import type { EngineResponse, RedisDbQueueData, RedisQueueData } from "@repo/common/common";

const REDIS_URL = process.env.REDIS_URL ?? undefined;

/** Approximate caps (XADD MAXLEN ~) so streams cannot grow forever. */
export const STREAM_MAXLEN = {
  requests: 100_000,
  events: 100_000,
  replies: 1_000,
} as const;

/** Reply streams of crashed http processes disappear after this long. */
const REPLY_STREAM_TTL_MS = 60 * 60 * 1000;

export type StreamPayload =
  | { type: "http-to-engine"; data: RedisQueueData }
  | { type: "engine-to-http"; data: EngineResponse }
  | { type: "engine-to-common"; data: RedisDbQueueData };

/** `data` is the JSON payload; `fields` holds every field of the entry (e.g. deadline). */
export type StreamMessage = { id: string; data: string; fields: Record<string, string> };

type ReadOptions = { count?: number; blockMs?: number };

/**
 * Two connections, each with one job:
 *  - cmd:        every normal command (XADD, XACK, PUBLISH, ...). Never blocks.
 *  - blocking:   used ONLY by the single reader loop of a process (XREAD/XREADGROUP
 *                with BLOCK). A blocked read can therefore never stall other commands.
 */
class RedisManager {
  private cmd: RedisClientType;
  private blocking: RedisClientType;

  private constructor() {
    this.cmd = createClient({ url: REDIS_URL });
    this.blocking = createClient({ url: REDIS_URL });
    this.cmd.on("error", (e) => console.error("[redis cmd]", e));
    this.blocking.on("error", (e) => console.error("[redis blocking]", e));
  }

  static create = async (): Promise<RedisManager> => {
    const manager = new RedisManager();
    await Promise.all([manager.cmd.connect(), manager.blocking.connect()]);
    return manager;
  };

  /** Create a consumer group (and the stream) if it does not exist yet. */
  ensureGroup = async (stream: string, group: string, startId = "0") => {
    try {
      await this.cmd.xGroupCreate(stream, group, startId, { MKSTREAM: true });
      console.log(`[redis] group ${group} created on ${stream}`);
    } catch (e) {
      if (!String(e).includes("BUSYGROUP")) throw e;
    }
  };

  addToStream = async (
    stream: string,
    payload: StreamPayload,
    { maxLen = STREAM_MAXLEN.events, fields = {} }: { maxLen?: number; fields?: Record<string, string> } = {},
  ) => {
    return await this.cmd.xAdd(
      stream,
      "*",
      { ...fields, data: JSON.stringify(payload.data) },
      { TRIM: { strategy: "MAXLEN", strategyModifier: "~", threshold: maxLen } },
    );
  };

  /** Engine -> http reply. The stream expires if its http process is gone. */
  reply = async (stream: string, response: EngineResponse) => {
    await this.addToStream(stream, { type: "engine-to-http", data: response }, { maxLen: STREAM_MAXLEN.replies });
    await this.cmd.pExpire(stream, REPLY_STREAM_TTL_MS);
  };

  deadLetter = async (stream: string, originalId: string, data: string, error: string) => {
    await this.cmd.xAdd(
      `${stream}-dlq`,
      "*",
      { originalId, data, error },
      { TRIM: { strategy: "MAXLEN", strategyModifier: "~", threshold: STREAM_MAXLEN.events } },
    );
  };

  /**
   * XREADGROUP on the blocking connection.
   * id ">" = new messages; id "0" = this consumer's own pending (unacked) messages.
   */
  readGroup = async (
    group: string,
    consumer: string,
    stream: string,
    { id = ">", count = 1, blockMs = 5000 }: ReadOptions & { id?: string } = {},
  ): Promise<StreamMessage[]> => {
    const res = await this.blocking.xReadGroup(group, consumer, [{ key: stream, id }], {
      COUNT: count,
      BLOCK: blockMs,
    });
    return toMessages(res);
  };

  /** Plain XREAD (no group) from lastId, on the blocking connection. */
  readStream = async (
    stream: string,
    lastId: string,
    { count = 100, blockMs = 5000 }: ReadOptions = {},
  ): Promise<StreamMessage[]> => {
    const res = await this.blocking.xRead({ key: stream, id: lastId }, { COUNT: count, BLOCK: blockMs });
    return toMessages(res);
  };

  ack = async (stream: string, group: string, id: string) => {
    await this.cmd.xAck(stream, group, id);
  };

  deleteKey = async (key: string) => {
    await this.cmd.del(key);
  };

  quit = async () => {
    await Promise.allSettled([this.cmd.quit(), this.blocking.quit()]);
  };
}

function toMessages(res: unknown): StreamMessage[] {
  if (!Array.isArray(res) || res.length === 0) return [];
  const out: StreamMessage[] = [];
  for (const streamRes of res as { messages: { id: string; message: Record<string, string> }[] }[]) {
    for (const m of streamRes.messages ?? []) {
      // a message trimmed away while pending comes back as null
      if (!m?.message) continue;
      out.push({ id: m.id, data: m.message.data ?? "", fields: { ...m.message } });
    }
  }
  return out;
}

export const redisManager = await RedisManager.create();
