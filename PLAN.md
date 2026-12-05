# CEX v2: improvement plan and handoff

> **For any engineer or Claude session picking this up.** This file is self-contained: it says
> what was done, how the system works now, the rules to follow, and exactly what to do next.
> `claude-data/` (detailed reports and diagrams) is git-ignored and may not exist on your machine;
> you don't need it. The target architecture diagram is committed at
> [`docs/target-architecture.excalidraw`](docs/target-architecture.excalidraw) (open it at excalidraw.com).

Last updated: 2026-12-05 · branch **`dev`** · last commit before this file: `5903446` (Phase 3)

---

## 0. Working rules (read first)

1. **Work on `dev` only.** Pushing to `main` triggers the production deploy (`.github/workflows/deploy.yml`).
   Merge `dev` → `main` only when the owner asks, and only after the deploy checklist in §6.
2. **Verify before *and* after every change.** Run the same checks on the old code and the new
   code, and compare:
   - `bun run check-types` (5 packages, must be 0 errors)
   - `bun run test` (engine unit + golden + spec tests; currently **85 pass**)
   - `bun run e2e <out.json>` (Docker end-to-end; see §5). For a baseline on the old code:
     `git stash push -- apps packages bun.lock`, run, `git stash pop`.
3. **Golden snapshots** (`apps/engine/test/__snapshots__/golden.test.ts.snap`) record the engine's exact
   behaviour. Never update them blindly with `bun test -u`: review every diff first, and say in the
   commit/report why each change is intended. When a change is big by design, check it
   mechanically (e.g. "what Postgres would hold" is identical between old and new).
4. Money is **integer paise** inside the engine, Redis events and Postgres. The **API speaks rupees**.
   Convert only at the edges with the helpers in `packages/common` (`toPaise`, `apiOrder`,
   `apiFill`, `apiBalance`, `toClientOrderBook`).
5. The engine must stay **deterministic**: inside a command, never use `Date.now()`, `new Date()` or
   `randomUUID()`. Use the command context (`this.now()`, `deterministicId(...)`). Otherwise journal
   replay breaks. The test `test/durability.test.ts` catches this.
6. Commit messages end with `Co-Authored-By: ...` per the session's attribution settings. Keep local
   notes/reports in `claude-data/` (git-ignored).

---

## 1. Status

| Phase | Status | Commit | What it gave |
|---|---|---|---|
| 0 Safety net | ✅ done | `0fe1c9a` | golden + spec tests for the engine, CI `verify` job (types + tests) before any deploy |
| 1 Matching engine | ✅ done | `c9c3d46` | correct price-time matching, per-order locks, real cancel, IOC market orders, self-trade prevention, input validation, old-snapshot repair |
| 2 Reliable plumbing | ✅ done | `9904fe4` | 2 Redis connections (no shared BLOCK), MAXLEN, request/reply with 5 s timeout → 504 + deadlines, engine acks its input, db-worker consumer group + retries + DLQ, ws rooms + heartbeat (1 msg per tab), client hook/ws fixes |
| 3 Durability + ledger + paise | ✅ done | `5903446` | write-ahead journal, deterministic engine, atomic snapshots in a volume, recovery from snapshot / Postgres / legacy files, one event = one DB transaction, `Balance` + `LedgerEntry` + `EngineCheckpoint`, integer paise, `bun run reconcile` |
| **4 Read path + live per-user updates** | ⏭ **next** | | engine only handles commands; reads from Postgres; candles table; authenticated ws with private events; no polling |
| 5 Hardening, multi-market, ops | later | | security, health/metrics, migrations as a job, engine per market, cleanup |

Measured results of Phases 1-3 (Docker e2e, old vs new code):
- Engine killed right after a trading burst: balances reverted → **identical** (journal replay).
- Snapshot deleted: everyone reset → **rebuilt from Postgres, identical**.
- Engine down: request hung forever → **504 in ~5 s**; requests that expired meanwhile are skipped.
- ws: 5 copies of every update per tab → **1**.
- Postgres `Balance` == engine == sum(`LedgerEntry`) → **reconcile ok**.
- The public API (17-step trading story, 34 responses) is unchanged except GET status 201 → 200.

---

## 2. How the system works now

```
browser ─REST─► http ──XADD order-engine-stream {cmd, deadline}──► engine (single thread, memory)
   ▲             ▲                                                   │ 1. XADD engine-journal (MULTI, write-ahead)
   │             └──── http-replies-<host>-<pid>-<id> ◄── reply ─────┤ 2. apply (batch of ≤100) 3. reply 4. XACK
   │                                                                 │ snapshot.json every 5 s (ENGINE_DATA_DIR volume)
   │                                                                 ▼
   │                                    common-stream: ONE engine_command event per command
   │                                    (orders, fills, absolute balances, ledger lines, seq)
   │                        db-worker-group ▼                          ▼ plain XREAD
   │                     db-worker: ONE Postgres transaction       ws: order_book → room "AXIS"
   │                     (+ EngineCheckpoint.seq)                     │
   └───────────────────────── WebSocket order_book ◄──────────────────┘
```

Key files:
| Area | File |
|---|---|
| matching, ledger, state export/import | `apps/engine/engine-store.ts` (`runCommand`, `plan`, `execute`, `cancelOrder`, `importState`) |
| engine loop, journal, boot/recovery order, snapshot+trim | `apps/engine/index.ts` |
| snapshot file, legacy JSON import | `apps/engine/persistence.ts` |
| rebuild from Postgres | `apps/engine/recovery.ts` |
| reconciliation | `apps/engine/scripts/reconcile.ts` (`bun run reconcile` in apps/engine) |
| http ↔ engine client (timeout, 504) | `apps/http/engine.ts` (`respondFromEngine`) |
| persistence | `apps/db-worker/index.ts` (`applyCommand`) |
| ws rooms | `apps/ws/index.ts`, `apps/ws/wsUserManager.ts` |
| Redis wrapper | `packages/redis/index.ts` |
| shared types, schemas, money helpers, stream names | `packages/common/index.ts` |
| DB schema + migrations | `packages/db/prisma/` |
| tests | `apps/engine/test/` (`golden`, `spec`, `durability`) and `e2e/` |

Boot order of the engine: `snapshot.json` → else Postgres (as of `EngineCheckpoint.seq`) → else
old JSON files in `ENGINE_DATA_DIR` (one-time import, rupees → paise) → else empty. Then it replays
`engine-journal` after `lastSeq`, writes a snapshot, and only then consumes requests. The journal is
trimmed only below `min(snapshot.lastSeq, engine:db-checkpoint)`.

Invariants (keep them true, they're tested):
- per user and asset: `Balance.total == Σ LedgerEntry.delta`
- `locked` == what open orders reserve (BUY: price × remaining, SELL: remaining)
- trading never creates or destroys INR or AXIS (only `deposit` / `signup_grant` ledger lines do)
- snapshot + journal replay == the live state (same replies, same ids)

---

## 3. Next: Phase 4, read path + live per-user updates

**Goal:** the engine only handles commands (create, cancel, deposit, depth). Reads come from
Postgres. The UI updates by push, with no polling.

### 4.1 Reads from Postgres (http)
- `GET /orders`, `/order/:id`, `/fills`, `/trades`, `/balance` → Prisma queries in
  `apps/http/routes/*`, converted with `apiOrder` / `apiFill` / `apiBalance`. Note: Prisma returns
  `BigInt` for prices/balances: convert with `Number(...)` before `fromPaise`.
- `/balance` for a user without a `Balance` row must return the starting grant (same as the engine's
  `getUserBalance`: 10 000 INR / 1 000 AXIS). Keep the shape `{ AXIS:{locked,total}, INR:{locked,total} }`.
- `/trades` today returns *orders* with status FILLED/PARTIAL_FILLED (the client depends on that
  shape: `apps/client/src/views/tradepage.tsx` uses `trades.at(-1).side`). Either keep the shape from
  Postgres, or switch to fills **and** update the client in the same change.
- Then remove `get_orders`, `get_order`, `get_fills`, `get_trades`, `get_user_balance` from the engine
  (`apps/engine/lib.ts`, `utils.ts`) and drop `FILLS` reads (keep `FILLS` only if needed for snapshots;
  otherwise remove it from `EngineState`, with a snapshot version bump and migration path).
- **Read-your-writes:** after `POST /order` returns, the db-worker may be a few ms behind. Options:
  the engine reply already contains the order + fills (client can use it), or http waits until
  `EngineCheckpoint.seq >= seq` (return `seq` in the reply). Pick one and test it in e2e.
- Verification: the e2e "story" bodies must stay identical (except intended changes), and add a
  check that `GET /orders` right after `POST /order` contains the new order.

### 4.2 Depth cache
- On every book change the engine `SET book:AXIS <json>` (skip while `replaying`); `GET /depth/:symbol`
  reads it (fallback: ask the engine). Keep the response shape `{ message, orderbookToSend }`.

### 4.3 Candles
- New `Candle` table (`market, interval, bucket, open, high, low, close, volume`, unique on
  `market+interval+bucket`). The db-worker upserts the buckets for each fill inside `applyCommand`'s
  transaction. `GET /klines` reads it, accepts `from`/`to`/`limit`, and returns rupees.
- A one-off backfill from existing `Fill` rows (migration or script).

### 4.4 Live per-user events
- The engine publishes (Redis Pub/Sub, not streams; skip while `replaying`): `trades:AXIS` (each fill)
  and `user:<id>` (order changed, fill, balance changed). Publish book updates as deltas or keep full
  snapshots (keep full snapshots first, which is simpler).
- ws: authenticate the socket (JWT in the query string or a first `AUTH` message, verified with
  `JWT_SECRET`), join the room `user:<id>`, forward only that user's events. Keep public rooms per market.
- ws reads public events with **one** subscription per channel per process (no per-socket subscriptions).

### 4.5 Client
- Initial load over REST, then apply pushes: book, trades, my orders, my fills, my balance.
- Remove the debounced refresh on book updates (`useEffect` on `orderBook` in `tradepage.tsx`).
- After a 504 on `POST /order`, rely on the `user:<id>` events (the order may still have been placed).

**Done when:** placing an order causes **zero** extra REST calls from other open tabs; the engine's
request stream only carries create / cancel / deposit / depth; the e2e story still passes.

---

## 4. Later: Phase 5, hardening, multi-market, ops

- **Security:** JWT `expiresIn`; refuse to boot if `JWT_SECRET` is missing or `"secret"`; bcrypt cost 10-12;
  rate limits on auth and order routes (Redis store); cap deposits (amount, per day); consider
  httpOnly cookies instead of `localStorage`.
- **Multi-market:** symbol `INR-AXIS` → `{ base, quote }` end to end; list of allowed markets in
  `common`; remove hard-coded `"AXIS"` in the engine and ws; one engine per market
  (`order-engine-stream:<market>`, `engine-journal:<market>`, own snapshot dir).
- **Ops:** delete stale `ops/prod.docker-compose.yml` and `nginx.conf` (prod = `deploy/docker-compose.yml`);
  multi-stage Dockerfiles (`bun install --filter`, `prisma generate` at build time); migrations as a
  one-shot compose service instead of in the db-worker entry; per-service env (engine and ws don't need
  `JWT_SECRET`); `/health` on http (Redis + DB + engine round trip) and healthchecks in compose; CI
  post-deploy check calls `/health`; structured logs (pino) with `clientId`/`orderId`; metrics for stream
  lag (`XINFO GROUPS`), pending, DLQ size; run `reconcile` on a schedule and alert on exit ≠ 0;
  consider Redis `--appendfsync always` (journal durability on a full VM crash).
- **Cleanup:** remove dead code (commented liquidation code, unused queue helpers, PERPS/positions until
  redesigned), fix typos (`Balalnce`, `Posistion`), one naming style. The legacy db-worker handlers
  for `cancel_order` / `create_order_fills_position` can go once no old events remain in `common-stream`.

---

## 5. How to verify (commands)

```bash
bun install
bun run check-types                 # all packages, 0 errors
bun run test                        # engine tests (85 pass)
bun run e2e /tmp/report.json        # needs Docker; ~3-4 min
```
`e2e/run.sh` starts throwaway Postgres (port 55432) and Redis (56379) as compose project `cex-e2e`,
runs migrations, starts engine/db-worker/ws/http locally with Bun, runs `e2e/smoke.ts` and writes a
normalized JSON report. It doesn't touch your dev database. The report contains:
- `steps`: a 17-step trading story with 5 users (responses, balances, orders, fills, depth, trades)
- `db`: orders and fills as stored in Postgres; `ws`: order_book message count
- `concurrency`, `load200`, `wsFanout`, `dbWorkerRestart`, `engineDown`: resilience checks
- `durability`: kill -9 after a burst, Postgres vs engine, snapshot loss
- `reconcile`: engine == Postgres == ledger

Compare two reports from old and new code; differences must be explained.

---

## 6. Deploy checklist (before merging `dev` → `main`)

`main` has none of Phases 1-3 yet. Deploying them is a one-way step for the database (prices
become paise), so:

1. All gates in §5 green on `dev`.
2. **Update `~/cex/docker-compose.yml` on the VM** from `deploy/docker-compose.yml` (CI doesn't copy
   it). It adds the `engine_data` volume and `ENGINE_DATA_DIR=/data` for the engine. Without the
   volume, the snapshot is lost on each deploy (recovery still works via Postgres + journal, more slowly).
3. Deploy all four backend services together (the merge does this). The db-worker runs
   `prisma migrate deploy` at start-up (converts `price` to paise). Old code must not write to the DB
   afterwards.
4. Optional, to keep current production balances: right before merging, copy the old engine's JSON
   files into the new volume:
   ```bash
   cd ~/cex && mkdir -p engine-legacy
   for f in orders balances fills orderbook; do docker compose cp engine:/usr/src/app/apps/engine/$f.json engine-legacy/; done
   docker compose run --rm --no-deps -v "$PWD/engine-legacy:/legacy" --entrypoint sh engine \
     -c 'cp /legacy/*.json /data/'
   ```
   The new engine imports them on first boot (rupees → paise) and renames them `*.imported`.
5. After the deploy: `docker compose exec engine bun run reconcile` → `"ok":true`.
6. Once: delete old reply streams `http-backend-stream-*`, and optionally the unused consumer groups
   `common-group` / `http-backend-group`. Check the DLQ now and then: `XLEN common-stream-dlq`.

---

## 7. Known limits (accepted for now)

- Redis AOF `everysec`: a full VM crash can lose up to ~1 s of journal.
- A command journaled but not applied when the engine dies is applied on restart, even though its
  caller got a 504. Phase 4's user events make this visible to the user.
- An event moved to the DLQ breaks "Postgres = state as of the checkpoint" until fixed; `reconcile` detects it.
- After recovery from Postgres, fills created in the same millisecond may come back in a different
  order in `/fills` (balances and the book are exact).
- PERPS / `Position` tables are disabled and not converted to paise.
