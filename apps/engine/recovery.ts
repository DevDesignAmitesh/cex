import { compareStreamIds, type Balance, type BalanceKey, type Fill, type Order, type OrderBookKey } from "@repo/common/common";
import type { EngineState } from "./engine-store";

/**
 * Rebuild the engine from Postgres (used when the snapshot is missing or
 * corrupt). The db-worker writes every engine command in ONE transaction
 * together with the checkpoint, so one consistent read gives the exact state
 * "as of" checkpoint.seq; the journal is replayed from there.
 * Returns null if the db-worker never persisted a Phase 3 command.
 */
export async function stateFromPostgres(): Promise<EngineState | null> {
  if (!process.env.DATABASE_URL) return null;
  const { prisma } = await import("@repo/db/db");

  return prisma.$transaction(
    async (tx) => {
      const checkpoint = await tx.engineCheckpoint.findUnique({ where: { id: 1 } });
      if (!checkpoint) return null;

      const balances: Balance = {};
      for (const row of await tx.balance.findMany()) {
        balances[row.userId] ??= { INR: { total: 0, locked: 0 }, AXIS: { total: 0, locked: 0 } };
        balances[row.userId]![row.asset as BalanceKey] = { total: Number(row.total), locked: Number(row.locked) };
      }

      const orders: Order[] = (await tx.order.findMany()).map((o) => ({
        id: o.id,
        userId: o.userId,
        market: o.market as OrderBookKey,
        price: Number(o.price),
        qty: o.qty,
        filledQty: o.filledQty,
        side: o.side,
        type: o.type,
        status: o.status,
        createdAt: o.createdAt,
        updatedAt: o.updatedAt,
        ...(o.seq ? { seq: o.seq } : {}),
      }));
      // creation order = FIFO order in the book: by journal seq (older rows without one first)
      orders.sort((a, b) => {
        if (a.seq && b.seq) return compareStreamIds(a.seq, b.seq);
        if (a.seq || b.seq) return a.seq ? 1 : -1;
        return a.createdAt.getTime() - b.createdAt.getTime();
      });

      const fills: Fill[] = (await tx.fill.findMany({ orderBy: [{ createdAt: "asc" }, { id: "asc" }] })).map((f) => ({
        id: f.id,
        makerOrderId: f.makerOrderId,
        takerOrderId: f.takerOrderId,
        makerId: f.makerId,
        takerId: f.takerId,
        filledQty: f.filledQty,
        askedQty: f.askedQty,
        price: Number(f.price),
        asset: f.asset as OrderBookKey,
        type: f.type,
        side: f.side,
        createdAt: f.createdAt,
      }));

      const ltp = (checkpoint.lastTradedPrice ?? {}) as Partial<Record<OrderBookKey, number>>;
      return {
        version: 2 as const,
        unit: "paise" as const,
        lastSeq: checkpoint.seq,
        orders,
        fills,
        balances,
        lastTradedPrice: { AXIS: ltp.AXIS ?? 0, TATA: ltp.TATA ?? 0 },
        positions: [],
        positionsMaps: { LONG: {}, SHORT: {} },
      };
    },
    { isolationLevel: "RepeatableRead" },
  );
}
