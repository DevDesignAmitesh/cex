/**
 * Reconciliation: engine memory vs Postgres.
 *
 *   bun run reconcile            (env: REDIS_URL, DATABASE_URL)
 *
 * 1. asks the running engine for every balance + the journal seq they are at
 * 2. waits until the db-worker has persisted that seq (EngineCheckpoint)
 * 3. checks engine == Balance table, and Balance.total == sum(LedgerEntry.delta)
 * Exit code 0 = all equal, 1 = differences (printed), 2 = could not check.
 * Safe to run any time, e.g. from cron; it changes nothing.
 */
import { compareStreamIds, ORDER_ENGINE_STREAM_CONFIGS, type Balance, type EngineResponse } from "@repo/common/common";
import { prisma } from "@repo/db/db";
import { redisManager } from "@repo/redis/redis";

async function askEngine(): Promise<{ lastSeq: string; balances: Balance }> {
  const clientId = crypto.randomUUID();
  const replyStream = `reconcile-${clientId}`;
  await redisManager.addToStream(
    ORDER_ENGINE_STREAM_CONFIGS.stream,
    { type: "http-to-engine", data: { type: "get_all_balances", data: null, clientId, responseStream: replyStream } },
    { fields: { deadline: String(Date.now() + 10_000) } },
  );
  try {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      for (const m of await redisManager.readStream(replyStream, "0", { blockMs: 2000 })) {
        const reply = JSON.parse(m.data) as EngineResponse;
        if (reply.clientId === clientId && reply.ok) return reply.data!.data as { lastSeq: string; balances: Balance };
      }
    }
    throw new Error("engine did not answer within 10 s");
  } finally {
    await redisManager.deleteKey(replyStream);
  }
}

async function main() {
  const engine = await askEngine();

  // wait for Postgres to reach the same point of the journal
  const deadline = Date.now() + 30_000;
  for (;;) {
    const cp = await prisma.engineCheckpoint.findUnique({ where: { id: 1 } });
    if (engine.lastSeq === "0-0" || (cp && compareStreamIds(cp.seq, engine.lastSeq) >= 0)) break;
    if (Date.now() > deadline) throw new Error(`db-worker is behind: checkpoint ${cp?.seq ?? "none"} < engine ${engine.lastSeq}`);
    await Bun.sleep(500);
  }

  const problems: string[] = [];
  const rows = await prisma.balance.findMany();
  const db = new Map(rows.map((r) => [`${r.userId}/${r.asset}`, r]));
  const sums = new Map(
    (await prisma.ledgerEntry.groupBy({ by: ["userId", "asset"], _sum: { delta: true } })).map((g) => [
      `${g.userId}/${g.asset}`,
      g._sum.delta ?? 0n,
    ]),
  );

  for (const [userId, b] of Object.entries(engine.balances)) {
    for (const asset of ["INR", "AXIS"] as const) {
      const key = `${userId}/${asset}`;
      const row = db.get(key);
      if (!row) {
        problems.push(`${key}: in engine, missing in Postgres`);
        continue;
      }
      if (BigInt(b[asset].total) !== row.total || BigInt(b[asset].locked) !== row.locked) {
        problems.push(`${key}: engine ${b[asset].total}/${b[asset].locked} != postgres ${row.total}/${row.locked} (total/locked)`);
      }
      db.delete(key);
    }
  }
  for (const key of db.keys()) problems.push(`${key}: in Postgres, missing in engine`);
  for (const r of rows) {
    const key = `${r.userId}/${r.asset}`;
    if ((sums.get(key) ?? 0n) !== r.total) problems.push(`${key}: Balance.total ${r.total} != ledger sum ${sums.get(key) ?? 0n}`);
  }

  console.log(
    JSON.stringify({
      ok: problems.length === 0,
      engineSeq: engine.lastSeq,
      users: Object.keys(engine.balances).length,
      ledgerLines: await prisma.ledgerEntry.count(),
      problems,
    }),
  );
  process.exit(problems.length === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(JSON.stringify({ ok: false, error: String(e) }));
  process.exit(2);
});
