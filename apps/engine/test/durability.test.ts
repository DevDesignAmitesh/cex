// Phase 3: snapshot + journal replay must rebuild EXACTLY the same engine,
// and the ledger events must explain every balance change.
import { beforeEach, describe, expect, test } from "bun:test";
import type { EngineCommandEvent, RedisQueueData } from "@repo/common/common";
import { engineStore, type EngineState } from "../engine-store";
import { engineRequestHandler } from "../lib";
import { published, resetEngine, rng, state } from "./helpers";

beforeEach(resetEngine);

/** A journal of mutating commands, like the engine's Redis journal. */
function makeJournal(seed: number, n: number) {
  const r = rng(seed);
  const users = ["u1", "u2", "u3", "u4"];
  const journal: { seq: string; ts: number; cmd: RedisQueueData }[] = [];
  const placed: string[] = [];
  for (let i = 0; i < n; i++) {
    const userId = users[Math.floor(r() * users.length)]!;
    const seq = `${1_700_000_000_000 + i * 7}-${i % 3}`;
    const ts = 1_700_000_000_000 + i * 7;
    const roll = r();
    let cmd: RedisQueueData;
    if (roll < 0.08) {
      cmd = { type: "add_user_balance", data: { userId, amount: 1 + Math.floor(r() * 5000) }, clientId: `c${i}`, responseStream: "x" };
    } else if (roll < 0.2 && placed.length > 0) {
      const orderId = placed[Math.floor(r() * placed.length)]!;
      cmd = { type: "cancel_order", data: { orderId, userId }, clientId: `c${i}`, responseStream: "x" };
    } else {
      const market = r() < 0.15;
      const orderId = `o${i}`;
      placed.push(orderId);
      cmd = {
        type: "create_order",
        data: {
          userId,
          orderId,
          symbol: "INR/AXIS",
          side: r() < 0.5 ? "BUY" : "SELL",
          type: market ? "MARKET" : "LIMIT",
          price: market ? 0 : 95 + Math.floor(r() * 11),
          qty: 1 + Math.floor(r() * 5),
          market: "SPOT",
          way: "MANUAL",
        },
        clientId: `c${i}`,
        responseStream: "x",
      };
    }
    journal.push({ seq, ts, cmd });
  }
  return journal;
}

const apply = (j: { seq: string; ts: number; cmd: RedisQueueData }) =>
  engineStore.runCommand(j.seq, j.ts, () => engineRequestHandler(j.cmd));

const snapshot = (): EngineState => JSON.parse(JSON.stringify(engineStore.exportState()));
const ledgerEvents = () =>
  published()
    .map((p: any) => p.data.data)
    .filter((e: any) => e.type === "engine_command")
    .map((e: any) => e.data as EngineCommandEvent);

describe("snapshot + replay", () => {
  for (const seed of [1, 2, 3]) {
    test(`seed ${seed}: snapshot at the middle + replay == straight run`, () => {
      const journal = makeJournal(seed, 400);

      // straight run
      const responses = journal.map(apply);
      const finalStraight = snapshot();
      const bookStraight = JSON.parse(JSON.stringify(state().USERORDERBOOK));

      // crash halfway: restore the snapshot taken there, replay the rest
      resetEngine();
      journal.slice(0, 200).forEach(apply);
      const mid = snapshot(); // what is on disk (JSON round trip)
      resetEngine();
      engineStore.importState(mid);
      engineStore.replaying = true;
      const replayed = journal.slice(200).map(apply);
      engineStore.replaying = false;

      expect(snapshot()).toEqual(finalStraight);
      expect(JSON.parse(JSON.stringify(state().USERORDERBOOK))).toEqual(bookStraight);
      expect(replayed).toEqual(responses.slice(200)); // same answers too
      expect(engineStore.lastSeq).toBe(journal.at(-1)!.seq);
    });
  }

  test("replay does not broadcast a book per command", () => {
    const journal = makeJournal(9, 50);
    engineStore.replaying = true;
    journal.forEach(apply);
    engineStore.replaying = false;
    expect(published().filter((p: any) => p.data.data.type === "order_book")).toEqual([]);
  });
});

describe("ledger", () => {
  test("every balance equals the sum of its ledger lines; event balances are the live ones", () => {
    const journal = makeJournal(4, 400);
    for (const j of journal) apply(j);

    const sums: Record<string, number> = {};
    const lineIds = new Set<string>();
    let lastBalances: Record<string, any> = {};
    for (const e of ledgerEvents()) {
      for (const l of e.lines) {
        expect(lineIds.has(l.id)).toBe(false); // ids are unique
        lineIds.add(l.id);
        sums[`${l.userId}/${l.asset}`] = (sums[`${l.userId}/${l.asset}`] ?? 0) + l.delta;
      }
      lastBalances = { ...lastBalances, ...e.balances };
    }
    const balances = state().BALANCES;
    for (const [userId, b] of Object.entries(balances)) {
      expect(sums[`${userId}/INR`] ?? 0).toBe(b.INR.total);
      expect(sums[`${userId}/AXIS`] ?? 0).toBe(b.AXIS.total);
    }
    // the db-worker stores the absolute balances from the events: they end equal
    expect(lastBalances).toEqual(JSON.parse(JSON.stringify(balances)));
  });

  test("exactly one DB event per command, carrying its journal seq and its changes", () => {
    const journal = makeJournal(5, 60);
    for (const j of journal) {
      const before = published().length;
      const res = apply(j) as any;
      const dbEvents = published().slice(before).map((p: any) => p.data.data).filter((e: any) => e.type !== "order_book");
      expect(dbEvents.length).toBe(1);
      expect(dbEvents[0].type).toBe("engine_command");
      const ev = dbEvents[0].data as EngineCommandEvent;
      expect(ev.seq).toBe(j.seq);
      if (j.cmd.type === "create_order" && res.ok) {
        // the new order is in the event in its final state
        const o = ev.orders.find((x) => x.id === (j.cmd.data as any).orderId)!;
        expect(o).toBeDefined();
        expect(o.filledQty).toBe(res.data.data.filledQty);
        expect(ev.fills.length).toBe(res.data.data.fills.length);
      }
    }
  });

  test("event orders equal the engine's orders (what Postgres will hold)", () => {
    makeJournal(8, 300).forEach(apply);
    // events travel as JSON
    const events = JSON.parse(JSON.stringify(ledgerEvents())) as EngineCommandEvent[];
    const latest = new Map<string, any>();
    for (const e of events) for (const o of e.orders) latest.set(o.id, o);
    const engineOrders = JSON.parse(JSON.stringify(state().ORDERS));
    expect([...latest.values()].sort((a, b) => a.id.localeCompare(b.id))).toEqual(
      [...engineOrders].sort((a: any, b: any) => a.id.localeCompare(b.id)),
    );
    const eventFills = events.flatMap((e) => e.fills);
    expect(eventFills).toEqual(JSON.parse(JSON.stringify(state().FILLS)));
  });

  test("reads never create a balance (no ledger-less money)", () => {
    engineRequestHandler({ type: "get_user_balance", data: { userId: "ghost" }, clientId: "c", responseStream: "x" });
    expect(state().BALANCES).toEqual({});
  });

  test("ids are deterministic: same journal -> same fill and ledger ids", () => {
    const journal = makeJournal(6, 100);
    journal.forEach(apply);
    const first = ledgerEvents().flatMap((e) => e.lines.map((l: any) => l.id));
    const fills1 = state().FILLS.map((f: any) => f.id);
    resetEngine();
    journal.forEach(apply);
    expect(ledgerEvents().flatMap((e) => e.lines.map((l: any) => l.id))).toEqual(first);
    expect(state().FILLS.map((f: any) => f.id)).toEqual(fills1);
  });

  test("deposit must be positive whole paise", () => {
    const dep = (amount: number) =>
      engineStore.runCommand("1-0", 1, () =>
        engineRequestHandler({ type: "add_user_balance", data: { userId: "u", amount }, clientId: "c", responseStream: "x" }),
      );
    expect(dep(10.5).ok).toBe(false);
    expect(dep(-5).ok).toBe(false);
    expect(dep(500).ok).toBe(true);
  });
});
