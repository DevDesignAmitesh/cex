// GOLDEN / CHARACTERISATION TESTS
//
// These record what the engine does *today* (bugs included), for every
// scenario in scenarios.ts, into __snapshots__/golden.test.ts.snap.
//
// Purpose: prove behaviour is unchanged before vs after a refactor.
//  - A refactor that should not change behaviour  -> must stay green.
//  - A deliberate fix (e.g. Phase 1)             -> snapshot diff appears; review
//    it, then accept with `bun test --update-snapshots` in the same commit.
import { beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { normalized, resetEngine, state } from "./helpers";
import { randomSequence, scenarios } from "./scenarios";

describe("golden engine behaviour", () => {
  beforeEach(resetEngine);

  for (const s of scenarios) {
    test(s.name, () => {
      const responses = s.run();
      expect(normalized({ responses })).toMatchSnapshot();
    });
  }

  // Long random workloads: the full state is too big to review, so snapshot a
  // readable summary plus a SHA-256 of the complete normalized state. Any
  // change anywhere flips the hash; the summary shows roughly where.
  for (const seed of [42, 7, 2026]) {
    test(`seeded random sequence (seed ${seed}, 300 ops)`, () => {
      const ops = randomSequence(seed, 300) as any[];
      const full = normalized({ ops });
      const s = state();
      const levels = (side: Record<string, any>) =>
        Object.fromEntries(
          Object.entries(side).map(([p, l]) => [p, { qty: l.totalQuantity, users: l.users.length }]),
        );
      expect({
        sha256: createHash("sha256").update(JSON.stringify(full)).digest("hex"),
        results: ops.map((o) => {
          const r = o.res ?? {};
          const tag = r.thrown
            ? `THROW ${r.thrown}`
            : r.ok
              ? `ok ${r.data?.data?.status ?? r.data?.message ?? ""}`
              : `err ${r.error ?? ""}`;
          return `${o.op} ${o.userId} ${o.orderId} p=${o.price ?? ""} q=${o.qty ?? ""} -> ${tag}`;
        }),
        balances: s.BALANCES,
        book: { asks: levels(s.USERORDERBOOK.AXIS.asks), bids: levels(s.USERORDERBOOK.AXIS.bids), ltp: s.USERORDERBOOK.AXIS.lastTradedPrice },
        counts: {
          orders: s.ORDERS.length,
          uniqueOrderIds: new Set(s.ORDERS.map((o: any) => o.id)).size,
          fills: s.FILLS.length,
          published: globalThis.__published.length,
        },
      }).toMatchSnapshot();
    });
  }
});
