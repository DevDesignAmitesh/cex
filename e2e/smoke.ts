// End-to-end scenario through the real HTTP API, ws server and Postgres.
// Run via e2e/run.sh. Writes a normalized JSON report to argv[2].
// Deliberately imports nothing from the monorepo: it only talks HTTP/WS/psql
// like a real client would.
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";

const HTTP = "http://localhost:4000";
const WS = "ws://localhost:8080";
const OUT = process.argv[2]!;
const COMPOSE_FILE = resolve(import.meta.dir, "docker-compose.yml");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const report: Record<string, unknown> = {};
const steps: unknown[] = [];

// ---------- ws listener ----------
let wsMessages = 0;
let lastBook: unknown = null;
const ws = new WebSocket(WS);
await new Promise<void>((res, rej) => {
  ws.onopen = () => res();
  ws.onerror = () => rej(new Error("ws connect failed"));
});
ws.onmessage = (ev) => {
  const m = JSON.parse(String(ev.data));
  if (m.type === "order_book") {
    wsMessages++;
    lastBook = m.data;
  }
};
ws.send(JSON.stringify({ type: "SUBSCRIBE", payload: { symbol: "INR-AXIS" } }));
await sleep(200);

// ---------- helpers ----------
async function api(method: string, path: string, body?: unknown, token?: string, timeoutMs = 10_000) {
  const res = await fetch(HTTP + path, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  }).catch((e) => ({ status: 0, text: async () => `FETCH_ERROR ${e.name}` }) as any);
  const text = await res.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, body: json };
}

const users: Record<string, { token: string; id: string }> = {};
const runId = Date.now();
for (const name of ["alice", "bob", "carol", "dave", "eve"]) {
  const email = `${name}.${runId}@e2e.test`;
  await api("POST", "/signup", { email, password: "password123" });
  const s = await api("POST", "/signin", { email, password: "password123" });
  const token = (s.body as any).token;
  const p = await api("GET", "/profile", undefined, token);
  users[name] = { token, id: (p.body as any).profile.id };
}

async function step(label: string, user: string, method: string, path: string, body?: unknown) {
  const r = await api(method, path, body, users[user]!.token);
  steps.push({ label, user, method, path, body, ...r });
  await sleep(150); // let db-worker / ws catch up a little between steps
  return r;
}
const order = (user: string, label: string, o: Record<string, unknown>) =>
  step(label, user, "POST", "/order", { symbol: "INR/AXIS", market: "SPOT", type: "LIMIT", ...o });

// ---------- scenario ----------
await order("bob", "1 bob sells 5@100 (maker 1)", { side: "SELL", price: 100, qty: 5 });
await order("carol", "2 carol sells 5@100 (maker 2)", { side: "SELL", price: 100, qty: 5 });
await order("alice", "3 alice buys 5@100 (should fill bob)", { side: "BUY", price: 100, qty: 5 });
await order("dave", "4 dave buys 5@100 (should fill carol)", { side: "BUY", price: 100, qty: 5 });
await order("alice", "5 alice rests buy 10@50 (locks 500)", { side: "BUY", price: 50, qty: 10 });
await order("bob", "6 bob rests sell 1@200", { side: "SELL", price: 200, qty: 1 });
await order("alice", "7 alice buys 1@200 (her 500 lock must survive)", { side: "BUY", price: 200, qty: 1 });
const aliceOrders = await step("8 alice lists orders", "alice", "GET", "/orders");
const resting = ((aliceOrders.body as any)?.data ?? []).find((o: any) => o.price === 50 && o.status === "OPEN");
await step("9 alice cancels her 50 bid", "alice", "DELETE", `/order/${resting?.id ?? "00000000-0000-4000-8000-000000000000"}`);
await order("eve", "10 eve sells NEGATIVE qty", { side: "SELL", price: 100, qty: -10 });
await order("eve", "11 eve buys NEGATIVE price", { side: "BUY", price: -100, qty: 10 });
await order("carol", "12 carol rests sell 50@10", { side: "SELL", price: 10, qty: 50 });
await order("dave", "13 dave MARKET buys qty 20", { side: "BUY", type: "MARKET", price: 0, qty: 20 });
await order("carol", "14 carol rests buy 10@9", { side: "BUY", price: 9, qty: 10 });
await order("dave", "15 dave MARKET sells qty 3", { side: "SELL", type: "MARKET", price: 0, qty: 3 });
await order("eve", "16 eve MARKET buys for 50 INR", { side: "BUY", type: "MARKET", price: 50, qty: 0 });
await step("17 alice deposits 25000", "alice", "POST", "/balance", { amount: 25000 });

// ---------- reads ----------
for (const u of Object.keys(users)) {
  await step(`read balance ${u}`, u, "GET", "/balance");
  await step(`read orders ${u}`, u, "GET", "/orders");
  await step(`read fills ${u}`, u, "GET", "/fills");
}
await step("read depth", "alice", "GET", "/depth/INR-AXIS");
await step("read trades", "alice", "GET", "/trades");

// ---------- database (after db-worker settles) ----------
await sleep(2500);
function psql(sql: string) {
  const r = Bun.spawnSync([
    "docker", "compose", "-f", COMPOSE_FILE, "exec", "-T", "postgres",
    "psql", "-U", "postgres", "-d", "cex_e2e", "-tAc", sql,
  ]);
  const out = r.stdout.toString().trim();
  return out ? JSON.parse(out) : null;
}
report.db = {
  orders: psql(
    `select coalesce(json_agg(t order by t."createdAt", t.id), '[]') from (select id, "userId", side, type, price, qty, "filledQty", status, "createdAt" from "Order") t`,
  ),
  fills: psql(
    `select coalesce(json_agg(t order by t."createdAt", t.id), '[]') from (select id, "makerId", "takerId", "makerOrderId", "takerOrderId", price, "filledQty", "askedQty", side, type, "createdAt" from "Fill") t`,
  ),
};
report.ws = { orderBookMessages: wsMessages, lastBook };
report.steps = steps;
ws.close();

// =====================================================================
// Resilience checks (Phase 2). Each records stable, comparable outcomes.
// =====================================================================
const ROOT = resolve(import.meta.dir, "..");
const spawned: { kill: () => void }[] = [];
const respawnCount: Record<string, number> = {};
let engineProc: { kill: (sig?: number) => void; exited: Promise<number> } | undefined;
const respawn = (name: string, cwd: string, entry: string) => {
  const n = (respawnCount[name] = (respawnCount[name] ?? 0) + 1);
  const p = Bun.spawn([process.execPath, "run", entry], {
    cwd,
    env: process.env,
    stdout: Bun.file(`${process.env.LOGDIR}/${name}-respawned-${n}.log`),
    stderr: Bun.file(`${process.env.LOGDIR}/${name}-respawned-${n}.err.log`),
  });
  spawned.push(p);
  return p;
};
// PIDs come from the bash that started the services (on Windows/Git Bash these
// are MSYS pids, not Windows pids), so kill through bash as well.
const killPid = (pid?: string) => {
  if (!pid) return false;
  Bun.spawnSync(["bash", "-c", `kill ${Number(pid)} 2>/dev/null || true`]);
  // verify it is really gone (kill -0 fails once the process has exited)
  for (let i = 0; i < 20; i++) {
    if (Bun.spawnSync(["bash", "-c", `kill -0 ${Number(pid)} 2>/dev/null`]).exitCode !== 0) return true;
    Bun.sleepSync(100);
  }
  return false;
};
const statusCounts = (rs: { status: number }[]) =>
  rs.reduce<Record<string, number>>((m, r) => ((m[String(r.status)] = (m[String(r.status)] ?? 0) + 1), m), {});

// --- 1. concurrency: every parallel request must get ITS OWN answer ---
{
  const names = Object.keys(users);
  const reqs: Promise<{ user: string; status: number; body: any }>[] = [];
  for (let i = 0; i < 50; i++) {
    const user = names[i % names.length]!;
    reqs.push(api("GET", "/orders", undefined, users[user]!.token).then((r) => ({ user, ...r })));
  }
  for (let i = 0; i < 10; i++) {
    reqs.push(
      api("POST", "/order", { symbol: "INR/AXIS", market: "SPOT", type: "LIMIT", side: "BUY", price: 1, qty: 1 }, users.bob!.token).then(
        (r) => ({ user: "bob", ...r }),
      ),
    );
  }
  const rs = await Promise.all(reqs);
  const crossWired = rs.filter(
    (r) => Array.isArray(r.body?.data) && r.body.data.some((o: any) => o.userId !== users[r.user]!.id),
  ).length;
  report.concurrency = { requests: rs.length, statuses: statusCounts(rs), answeredWithSomeoneElsesData: crossWired };
}

// --- 1b. load: 200 concurrent POST /order (plan's "done when") ---
{
  const t0 = Date.now();
  const rs = await Promise.all(
    Array.from({ length: 200 }, (_, i) =>
      api(
        "POST",
        "/order",
        { symbol: "INR/AXIS", market: "SPOT", type: "LIMIT", side: "BUY", price: 1, qty: 1 },
        users[["alice", "bob", "carol", "dave"][i % 4]!]!.token,
        30_000,
      ),
    ),
  );
  report.load200 = {
    statuses: statusCounts(rs),
    hung: rs.filter((r) => r.status === 0).length,
    allDoneWithin30s: Date.now() - t0 < 30_000,
  };
}

// --- 2. ws: 3 tabs (one subscribes twice) must each get 1 message per update ---
{
  const open = () =>
    new Promise<WebSocket>((res, rej) => {
      const s = new WebSocket(WS);
      s.onopen = () => res(s);
      s.onerror = () => rej(new Error("ws"));
    });
  const tabs = await Promise.all([open(), open(), open()]);
  const counts = [0, 0, 0];
  tabs.forEach((s, i) => (s.onmessage = (ev) => JSON.parse(String(ev.data)).type === "order_book" && counts[i]!++));
  const sub = JSON.stringify({ type: "SUBSCRIBE", payload: { symbol: "INR-AXIS" } });
  tabs[0]!.send(sub);
  tabs[0]!.send(sub); // same tab subscribing twice (e.g. a React re-render)
  tabs[1]!.send(sub);
  tabs[2]!.send(sub);
  await sleep(500);
  counts.fill(0); // ignore any snapshot sent on subscribe
  await api("POST", "/order", { symbol: "INR/AXIS", market: "SPOT", type: "LIMIT", side: "BUY", price: 2, qty: 1 }, users.alice!.token);
  await sleep(1000);
  report.wsFanout = { messagesPerTabForOneUpdate: [...counts] };
  tabs.forEach((s) => s.close());
}

// --- 3. db-worker restart: events produced while it is down must not be lost ---
{
  const killed = killPid(process.env.DBWORKER_PID);
  await sleep(500);
  const placed: string[] = [];
  for (const price of [3, 4, 5]) {
    const r = await api("POST", "/order", { symbol: "INR/AXIS", market: "SPOT", type: "LIMIT", side: "BUY", price, qty: 1 }, users.carol!.token);
    placed.push(String(r.status));
  }
  await sleep(1000);
  const rowsWhileDown = psql(
    `select coalesce(json_agg(price order by price), '[]') from "Order" where "userId" = '${users.carol!.id}' and price in (3,4,5,300,400,500)`,
  );
  respawn("db-worker", resolve(ROOT, "apps/db-worker"), "index.ts");
  await sleep(4000);
  const rows = psql(
    `select coalesce(json_agg(price order by price), '[]') from "Order" where "userId" = '${users.carol!.id}' and price in (3,4,5,300,400,500)`,
  );
  // while it was down, the orders must NOT be in the DB yet (proves it was really down)
  const rupees = (xs: number[]) => xs.map((p) => (p >= 300 ? p / 100 : p));
  report.dbWorkerRestart = { workerKilled: killed, rowsWhileDown: rupees(rowsWhileDown), placedStatuses: placed, rowsInDbAfterRestart: rupees(rows) };
}

// --- 4. engine down: API must fail fast (not hang) and recover afterwards ---
{
  const engineKilled = killPid(process.env.ENGINE_PID);
  await sleep(500);
  const t0 = Date.now();
  const down = await api("GET", "/balance", undefined, users.alice!.token, 15_000);
  const secs = (Date.now() - t0) / 1000;
  engineProc = respawn("engine", process.env.ENGINE_CWD!, resolve(ROOT, "apps/engine/index.ts"));
  await sleep(2500);
  const after = await api("GET", "/balance", undefined, users.alice!.token, 15_000);
  report.engineDown = {
    engineKilled,
    whileDown: { status: down.status, answeredWithin7s: secs < 7 },
    afterRestart: { status: after.status },
  };
}

// --- 5. durability (Phase 3): a crash right after a trading burst must not lose money ---
const ENGINE_ENTRY = resolve(ROOT, "apps/engine/index.ts");
const traders = ["alice", "bob", "carol", "dave"] as const;
const readBalances = async () => {
  const out: Record<string, unknown> = {};
  for (const u of traders) out[u] = (await api("GET", "/balance", undefined, users[u]!.token, 15_000)).body?.data ?? null;
  return out;
};
// key-order independent comparison
const canon = (v: unknown): string =>
  v && typeof v === "object"
    ? Array.isArray(v)
      ? `[${v.map(canon).join(",")}]`
      : `{${Object.keys(v as object).sort().map((k) => `${k}:${canon((v as any)[k])}`).join(",")}}`
    : JSON.stringify(v);
const crashEngine = async () => {
  engineProc?.kill(9); // SIGKILL: no chance to save anything on the way out
  await engineProc?.exited;
};
const startEngine = async () => {
  engineProc = respawn("engine", process.env.ENGINE_CWD!, ENGINE_ENTRY);
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    if ((await api("GET", "/balance", undefined, users.alice!.token, 2_000)).status === 200 || i === 59) break;
  }
};
const dbBalances = () => {
  const out: Record<string, unknown> = {};
  for (const name of traders) {
    const rows = psql(
      `select coalesce(json_object_agg(asset, json_build_object('total', total, 'locked', locked)), '{}') from "Balance" where "userId" = '${users[name]!.id}'`,
    ) as Record<string, { total: number; locked: number }> | null;
    if (!rows || !rows.INR) return null;
    out[name] = {
      INR: { total: rows.INR.total / 100, locked: rows.INR.locked / 100 }, // paise -> rupees
      AXIS: rows.AXIS,
    };
  }
  return out;
};
{
  // crossing orders so trades happen: sellers at 20, buyers at 20, all in parallel
  await Promise.all(
    Array.from({ length: 40 }, (_, i) =>
      api(
        "POST",
        "/order",
        { symbol: "INR/AXIS", market: "SPOT", type: "LIMIT", side: i % 2 ? "SELL" : "BUY", price: 20, qty: 1 + (i % 3) },
        users[traders[i % 4]]!.token,
        15_000,
      ),
    ),
  );
  const beforeCrash = await readBalances();
  await crashEngine(); // immediately: well inside the old engine's 5 s backup window
  await startEngine();
  const afterRestart = await readBalances();

  await sleep(3000); // let the db-worker catch up
  let postgres: unknown = "n/a (no Balance table)";
  try {
    postgres = dbBalances();
  } catch {}

  // lose the local state entirely: the engine must rebuild from Postgres + journal
  await crashEngine();
  const { readdirSync, rmSync } = await import("node:fs");
  for (const f of readdirSync(process.env.ENGINE_CWD!)) rmSync(`${process.env.ENGINE_CWD}/${f}`, { recursive: true, force: true });
  await startEngine();
  const afterSnapshotLoss = await readBalances();

  report.durability = {
    restartKeepsBalances: canon(afterRestart) === canon(beforeCrash),
    postgresMatchesEngine: canon(postgres) === canon(beforeCrash),
    snapshotLossRecovers: canon(afterSnapshotLoss) === canon(beforeCrash),
    beforeCrash,
    afterRestart,
    postgres,
    afterSnapshotLoss,
  };
}

// --- 6. reconciliation (Phase 3): engine == Postgres Balance == sum(ledger) ---
{
  const script = resolve(ROOT, "apps/engine/scripts/reconcile.ts");
  const { existsSync } = await import("node:fs");
  if (existsSync(script)) {
    await sleep(2000);
    const r = Bun.spawnSync([process.execPath, "run", script], { cwd: resolve(ROOT, "apps/engine"), env: process.env });
    const line = r.stdout.toString().trim().split(String.fromCharCode(10)).at(-1) || r.stderr.toString().trim().split(String.fromCharCode(10)).at(-1) || "{}";
    let parsed: any = {};
    try {
      parsed = JSON.parse(line);
    } catch {
      parsed = { raw: line };
    }
    report.reconcile = { exitCode: r.exitCode, ok: parsed.ok, problems: parsed.problems ?? parsed.error ?? parsed.raw, ledgerLines: parsed.ledgerLines };
  } else {
    report.reconcile = "n/a (no reconcile script)";
  }
}
for (const p of spawned) p.kill();

// ---------- normalize ----------
const idLabel = new Map<string, string>();
for (const [name, u] of Object.entries(users)) idLabel.set(u.id, `<user:${name}>`);
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
let n = 0;
const json = JSON.stringify(report, null, 1)
  .replace(UUID, (m) => {
    if (!idLabel.has(m)) idLabel.set(m, `<id-${++n}>`);
    return idLabel.get(m)!;
  })
  .replace(/"\d{4}-\d{2}-\d{2}T[0-9:.]+Z?"/g, '"<ts>"')
  .replace(/("createdAt": )\d{12,}/g, '$1"<ts>"');
writeFileSync(OUT, json);
process.exit(0);
