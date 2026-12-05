import { ORDER_ENGINE_STREAM_CONFIGS, type EngineResponse, type RedisQueueData } from "@repo/common/common";
import { redisManager, type StreamMessage } from "@repo/redis/redis";
import { engineRequestHandler } from "./lib";

const { stream, group_name, consumer_grp } = ORDER_ENGINE_STREAM_CONFIGS;

/**
 * Handle one request. Never throws: every outcome ends with the request acked,
 * so a bad message can neither stop the loop nor be retried forever.
 */
async function handle(message: StreamMessage) {
  let request: RedisQueueData | undefined;
  try {
    request = JSON.parse(message.data) as RedisQueueData;
  } catch {
    console.error("[engine] dropping unparsable request", message.id);
    await redisManager.ack(stream, group_name, message.id);
    return;
  }

  // The caller gave up at `deadline` (http answered 504). Running it now would
  // change balances behind the user's back, so skip it. Requests without a
  // deadline come from the old http code: skip them too.
  const deadline = Number(message.fields.deadline);
  if (!Number.isFinite(deadline) || Date.now() > deadline) {
    console.error("[engine] dropping expired request", message.id, request?.type);
    await redisManager.ack(stream, group_name, message.id);
    return;
  }

  let response: EngineResponse;
  try {
    response = engineRequestHandler(request);
  } catch (e) {
    console.error("[engine] request failed", message.id, request.type, e);
    response = { clientId: request.clientId, ok: false, error: "Something went wrong" };
  }

  try {
    if (request.responseStream) await redisManager.reply(request.responseStream, response);
  } catch (e) {
    console.error("[engine] could not send reply", message.id, e);
  }
  await redisManager.ack(stream, group_name, message.id);
}

async function main() {
  await redisManager.ensureGroup(stream, group_name, "0");

  // Messages this consumer read but never acked (it crashed mid-way). Their
  // deadline has almost certainly passed, so handle() just acks them.
  for (;;) {
    const pending = await redisManager.readGroup(group_name, consumer_grp, stream, { id: "0", count: 100, blockMs: 1 });
    if (pending.length === 0) break;
    for (const m of pending) await handle(m);
  }

  for (;;) {
    try {
      const messages = await redisManager.readGroup(group_name, consumer_grp, stream, { count: 1, blockMs: 5000 });
      for (const m of messages) await handle(m);
    } catch (e) {
      // e.g. redis restarted: wait a moment and keep going
      console.error("[engine] read failed", e);
      await Bun.sleep(1000);
    }
  }
}

main();
// setInterval(checkLiquidation, 3 * 1000);
