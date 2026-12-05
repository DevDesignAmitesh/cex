import { prisma } from "@repo/db/db";
import { redisManager } from "@repo/redis/redis";
import {
  compareStreamIds,
  DB_CHECKPOINT_KEY,
  DB_WORKER_STREAM_CONFIGS,
  type BalanceKey,
  type EngineCommandEvent,
  type RedisDbQueueData,
} from "@repo/common/common";

const { stream, group_name, consumer_grp } = DB_WORKER_STREAM_CONFIGS;

async function handle(parsedResponse: RedisDbQueueData) {
  // "cancel_order" / "create_order_fills_position": events of the Phase 1-2
  // engine. Still understood so a deploy can drain what is left in the stream.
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
      const { filledQty, id, market, qty, side, status, type, userId, seq } = order;
      // legacy event from the old engine: prices are whole RUPEES -> paise
      const price = BigInt(Math.round(order.price * 100));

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
          seq,
          createdAt: new Date(order.createdAt),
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
          data: fills.map(({ askedQty, asset, filledQty, id, makerId, makerOrderId, price, side, takerId, takerOrderId, type, createdAt }) => ({
            id,
            createdAt: new Date(createdAt),
            askedQty,
            makerId,
            takerId,
            makerOrderId,
            takerOrderId,
            price: BigInt(Math.round(price * 100)),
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
  if (parsedResponse.type === "engine_command") {
    await applyCommand(parsedResponse.data);
  }
  // "order_book" events are for the ws server only
}

/**
 * One engine command = one transaction: its orders, fills, balances, ledger
 * lines and the checkpoint. So Postgres always holds a state "as of" some
 * journal seq, which is what the engine rebuilds from if its snapshot is lost.
 * Replays (engine crash) are skipped by the checkpoint check, and every write
 * is idempotent anyway (upserts, deterministic ids, skipDuplicates).
 */
async function applyCommand(event: EngineCommandEvent) {
  const applied = await prisma.$transaction(async (tx) => {
    const current = await tx.engineCheckpoint.findUnique({ where: { id: 1 } });
    if (current && compareStreamIds(current.seq, event.seq) >= 0) return false; // already in

    // orders before fills (foreign keys)
    for (const order of event.orders) {
      const { filledQty, id, market, qty, side, status, type, userId, seq } = order;
      const price = BigInt(order.price);
      await tx.order.upsert({
        where: { id },
        update: { filledQty, price, qty, status },
        create: { id, userId, seq, market, price, qty, filledQty, side, status, type, createdAt: new Date(order.createdAt) },
      });
    }

    if (event.fills.length > 0) {
      await tx.fill.createMany({
        data: event.fills.map((f) => ({
          id: f.id,
          askedQty: f.askedQty,
          filledQty: f.filledQty,
          makerId: f.makerId,
          takerId: f.takerId,
          makerOrderId: f.makerOrderId,
          takerOrderId: f.takerOrderId,
          price: BigInt(f.price),
          asset: f.asset,
          side: f.side,
          type: f.type,
          createdAt: new Date(f.createdAt),
        })),
        skipDuplicates: true,
      });
    }

    for (const [userId, balance] of Object.entries(event.balances)) {
      for (const asset of ["INR", "AXIS"] as BalanceKey[]) {
        const values = { total: BigInt(balance[asset].total), locked: BigInt(balance[asset].locked), seq: event.seq };
        await tx.balance.upsert({
          where: { userId_asset: { userId, asset } },
          update: values,
          create: { userId, asset, ...values },
        });
      }
    }

    if (event.lines.length > 0) {
      await tx.ledgerEntry.createMany({
        data: event.lines.map((l) => ({
          id: l.id,
          userId: l.userId,
          asset: l.asset,
          delta: BigInt(l.delta),
          reason: l.reason,
          refId: l.refId,
          seq: event.seq,
          createdAt: new Date(event.ts),
        })),
        skipDuplicates: true,
      });
    }

    await tx.engineCheckpoint.upsert({
      where: { id: 1 },
      update: { seq: event.seq, lastTradedPrice: event.lastTradedPrice },
      create: { id: 1, seq: event.seq, lastTradedPrice: event.lastTradedPrice },
    });
    return true;
  });
  // tells the engine how far it may trim its journal
  if (applied) await redisManager.set(DB_CHECKPOINT_KEY, event.seq);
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
