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
async function api(method: string, path: string, body?: unknown, token?: string) {
  const res = await fetch(HTTP + path, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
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
