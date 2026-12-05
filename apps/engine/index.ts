import {
  compareStreamIds,
  DB_CHECKPOINT_KEY,
  ENGINE_JOURNAL_STREAM,
  ORDER_ENGINE_STREAM_CONFIGS,
  type EngineResponse,
  type RedisQueueData,
} from "@repo/common/common";
import { redisManager, type StreamMessage } from "@repo/redis/redis";
import { engineStore } from "./engine-store";
import { engineRequestHandler } from "./lib";
import { DATA_DIR, readLegacyFiles, readSnapshot, retireLegacyFiles, writeSnapshot } from "./persistence";
import { stateFromPostgres } from "./recovery";

const { stream, group_name, consumer_grp } = ORDER_ENGINE_STREAM_CONFIGS;

/** Commands that change state go through the journal; reads do not. */
const MUTATING = new Set<RedisQueueData["type"]>(["create_order", "cancel_order", "add_user_balance"]);
const SNAPSHOT_EVERY_MS = 5000;

/** Re-apply every journal entry after the restored state (no replies are sent). */
async function replayJournal() {
  let replayed = 0;
  engineStore.replaying = true;
  try {
    for (;;) {
      const batch = await redisManager.rangeAfter(ENGINE_JOURNAL_STREAM, engineStore.lastSeq, 500);
      if (batch.length === 0) break;
      for (const entry of batch) {
        const request = JSON.parse(entry.data) as RedisQueueData;
        try {
          engineStore.runCommand(entry.id, Number(entry.fields.ts), () => engineRequestHandler(request));
        } catch (e) {
          // it failed the same way live (deterministic); runCommand still advanced lastSeq
          console.error("[engine] replayed command threw", entry.id, e);
        }
        replayed++;
      }
    }
  } finally {
    engineStore.replaying = false;
  }
  return replayed;
}

async function restore() {
  let source = "empty";
  const snapshot = readSnapshot();
  if (snapshot) {
    engineStore.importState(snapshot);
    source = "snapshot";
  } else {
    const fromDb = await stateFromPostgres().catch((e) => {
      console.error("[engine] could not read Postgres for recovery", e);
      throw e; // never start from nothing when the database might hold the truth
    });
    if (fromDb) {
      engineStore.importState(fromDb);
      source = "postgres";
    } else {
      const legacy = readLegacyFiles();
      if (legacy) {
        engineStore.importState(legacy);
        source = "legacy json files";
      }
    }
  }

  const journalStart = engineStore.lastSeq;
  const replayed = await replayJournal();
  console.log(`[engine] restored from ${source} (${DATA_DIR}) at ${journalStart}, replayed ${replayed} journal entries -> ${engineStore.lastSeq}`);

  writeSnapshot(engineStore.exportState());
  if (source === "legacy json files") retireLegacyFiles();
  engineStore.sendOrderbook(); // one fresh book for the ws server
}

let lastSnapshotSeq = "";
async function snapshotAndTrim() {
  const state = engineStore.exportState();
  if (state.lastSeq === lastSnapshotSeq) return;
  writeSnapshot(state);
  lastSnapshotSeq = state.lastSeq;

  // The journal may only lose entries that are BOTH in the snapshot and in
  // Postgres (recovery can start from either).
  const dbSeq = (await redisManager.get(DB_CHECKPOINT_KEY)) ?? "0-0";
  const safe = compareStreamIds(dbSeq, state.lastSeq) < 0 ? dbSeq : state.lastSeq;
  if (safe !== "0-0") await redisManager.trimBefore(ENGINE_JOURNAL_STREAM, safe);
}

type Work = { id: string; request: RedisQueueData; seq?: string };

/**
 * Handle a batch of requests (up to 100) in four round trips instead of four
 * per request:
 *   1. journal: every state-changing request, atomically, BEFORE applying any
 *   2. apply in arrival order (pure memory, no I/O)
 *   3. replies
 *   4. one XACK for the whole batch
 * Never throws: bad, expired or failing requests are answered/acked too.
 */
async function handleBatch(messages: StreamMessage[]) {
  const acks: string[] = [];
  const work: Work[] = [];
  const now = Date.now();

  for (const m of messages) {
    let request: RedisQueueData;
    try {
      request = JSON.parse(m.data) as RedisQueueData;
    } catch {
      console.error("[engine] dropping unparsable request", m.id);
      acks.push(m.id);
      continue;
    }
    // The caller gave up at `deadline` (http answered 504). Running it now would
    // change balances behind the user's back, so skip it. Requests without a
    // deadline come from the old http code: skip them too.
    const deadline = Number(m.fields.deadline);
    if (!Number.isFinite(deadline) || now > deadline) {
      console.error("[engine] dropping expired request", m.id, request?.type);
      acks.push(m.id);
      continue;
    }
    work.push({ id: m.id, request });
  }

  // 1. write-ahead journal
  const mutating = work.filter((w) => MUTATING.has(w.request.type));
  const ts = Date.now();
  let journalOk = true;
  try {
    const seqs = await redisManager.appendManyNoTrim(
      ENGINE_JOURNAL_STREAM,
      mutating.map((w) => ({ ts: String(ts), data: JSON.stringify(w.request) })),
    );
    mutating.forEach((w, i) => (w.seq = seqs[i]));
  } catch (e) {
    journalOk = false; // nothing was journaled (MULTI), so nothing may be applied
    console.error("[engine] journal write failed", e);
  }

  // 2. apply, in order
  const replies: [string, EngineResponse][] = [];
  for (const w of work) {
    let response: EngineResponse;
    try {
      if (!MUTATING.has(w.request.type)) response = engineRequestHandler(w.request);
      else if (!journalOk || !w.seq) response = { clientId: w.request.clientId, ok: false, error: "Something went wrong" };
      else response = engineStore.runCommand(w.seq, ts, () => engineRequestHandler(w.request));
    } catch (e) {
      console.error("[engine] request failed", w.id, w.request.type, e);
      response = { clientId: w.request.clientId, ok: false, error: "Something went wrong" };
    }
    if (w.request.responseStream) replies.push([w.request.responseStream, response]);
    acks.push(w.id);
  }

  // 3. replies (pipelined), 4. ack
  await Promise.all(
    replies.map(([streamName, response]) =>
      redisManager.reply(streamName, response).catch((e) => console.error("[engine] could not send reply", e)),
    ),
  );
  await redisManager.ack(stream, group_name, acks);
}

async function main() {
  await redisManager.ensureGroup(stream, group_name, "0");

  // Nothing is consumed before the state is fully rebuilt.
  await restore();

  setInterval(() => {
    snapshotAndTrim().catch((e) => console.error("[engine] snapshot failed", e));
  }, SNAPSHOT_EVERY_MS);
  let stopping = false;
  for (const sig of ["SIGTERM", "SIGINT"] as const) {
    process.on(sig, () => {
      if (stopping) return;
      stopping = true;
      try {
        writeSnapshot(engineStore.exportState()); // not required for correctness, just a faster next boot
      } finally {
        process.exit(0);
      }
    });
  }

  // Messages this consumer read but never acked (it crashed mid-way). Their
  // deadline has almost certainly passed, so handleBatch() just acks them.
  for (;;) {
    const pending = await redisManager.readGroup(group_name, consumer_grp, stream, { id: "0", count: 100, blockMs: 1 });
    if (pending.length === 0) break;
    await handleBatch(pending);
  }

  for (;;) {
    try {
      const messages = await redisManager.readGroup(group_name, consumer_grp, stream, { count: 100, blockMs: 5000 });
      if (messages.length > 0) await handleBatch(messages);
    } catch (e) {
      // e.g. redis restarted: wait a moment and keep going
      console.error("[engine] read failed", e);
      await Bun.sleep(1000);
    }
  }
}

main();
// setInterval(checkLiquidation, 3 * 1000);
