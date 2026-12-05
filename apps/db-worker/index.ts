import { prisma } from "@repo/db/db";
import { redisManager } from "@repo/redis/redis";
import {
  DB_WORKER_STREAM_CONFIGS,
  type RedisDbQueueData,
} from "@repo/common/common";

const { stream, group_name, consumer_grp } = DB_WORKER_STREAM_CONFIGS;

async function handle(parsedResponse: RedisDbQueueData) {
  if (parsedResponse.type === "cancel_order") {
    const { userId, orderId } = parsedResponse.data;

    // updateMany: no throw if the order row is not there
    await prisma.order.updateMany({
      where: { id: orderId, userId },
      data: { status: "CANCELLED" },
    });
    return;
  }

  if (parsedResponse.type === "create_order_fills_position") {
    const { order, fills, positions } = parsedResponse.data;

    // TODO: find a way to optimize it (as its doing one by one)
    await prisma.$transaction(async (tx) => {
      const { filledQty, id, market, price, qty, side, status, type, userId } = order;

      // upsert: replaying the same event is harmless
      await tx.order.upsert({
        where: { id, userId },
        update: {
          filledQty,
          price,
          qty,
          status,
        },
        create: {
          id,
          userId,
          filledQty,
          price,
          market,
          qty,
          side,
          status,
          type,
        },
      });

      // skipDuplicates: a fill that is already stored (replay) is ignored
      if (fills.length > 0) {
        await tx.fill.createMany({
          data: fills.map(({ askedQty, asset, filledQty, id, makerId, makerOrderId, price, side, takerId, takerOrderId, type }) => ({
            id,
            askedQty,
            makerId,
            takerId,
            makerOrderId,
            takerOrderId,
            price,
            filledQty,
            asset,
            side,
            type,
          })),
          skipDuplicates: true,
        });
      }

      for (const pos of positions) {
        const { averagePrice, isProfit, liquidationPrice, margin, market, orderId, pnl, qty, type, userId } = pos;

        await tx.position.create({
          data: {
            averagePrice,
            isProfit,
            liquidationPrice,
            margin,
            market,
            orderId,
            pnl,
            qty,
            type,
            userId,
          },
        });
      }
    });
  }
  // "order_book" events are for the ws server only
}

const MAX_ATTEMPTS = 3;

/** Write one event. Retries a few times, then parks it in common-stream-dlq. Never throws. */
async function persist(id: string, data: string) {
  let parsed: RedisDbQueueData;
  try {
    parsed = JSON.parse(data) as RedisDbQueueData;
  } catch (e) {
    await redisManager.deadLetter(stream, id, data, `unparsable: ${String(e)}`).catch(() => {});
    return;
  }

  for (let attempt = 1; ; attempt++) {
    try {
      await handle(parsed);
      return;
    } catch (e) {
      if (attempt >= MAX_ATTEMPTS) {
        console.error("[db-worker] giving up, sent to DLQ", id, parsed.type, e);
        await redisManager.deadLetter(stream, id, data, String(e)).catch((err) =>
          console.error("[db-worker] could not write DLQ", id, err),
        );
        return;
      }
      await Bun.sleep(200 * attempt);
    }
  }
}

async function main() {
  await redisManager.ensureGroup(stream, group_name, DB_WORKER_STREAM_CONFIGS.start_id);

  // First the events this consumer read but never acked (it crashed or was
  // killed mid-way), then new ones. Writes are idempotent, so redoing is safe.
  let id: "0" | ">" = "0";
  for (;;) {
    try {
      const messages = await redisManager.readGroup(group_name, consumer_grp, stream, {
        id,
        count: 50,
        blockMs: 5000,
      });
      if (id === "0" && messages.length === 0) {
        id = ">";
        continue;
      }
      for (const m of messages) {
        await persist(m.id, m.data);
        // ack only after the write committed (or the event was parked in the DLQ)
        await redisManager.ack(stream, group_name, m.id);
      }
    } catch (e) {
      console.error("[db-worker] read failed", e);
      await Bun.sleep(1000);
    }
  }
}

main();
