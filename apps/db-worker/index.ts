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

      await tx.order.upsert({
        where: { id, userId },
        update: {
          filledQty,
          price,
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

      for (const fls of fills) {
        const { askedQty, asset, filledQty, id, makerId, makerOrderId, price, side, takerId, takerOrderId, type } = fls;

        await tx.fill.create({
          data: {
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
          },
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

async function main() {
  for (;;) {
    let messageId: string | undefined;
    try {
      // consumer group read: every event on common-stream is delivered, in order
      const res = await redisManager.getFromStream(group_name, consumer_grp, stream);
      const message = res?.messages[0];
      if (!message) continue;
      messageId = message.id;

      const parsedResponse = JSON.parse(message.message.data ?? "{}") as RedisDbQueueData;
      await handle(parsedResponse);
    } catch (e) {
      // one bad message must not stop persistence (dead-letter queue: Phase 2)
      console.log("error in db worker", messageId, e);
    } finally {
      if (messageId) await redisManager.acknowledgeMent(stream, group_name, messageId).catch(() => {});
    }
  }
}

main();
