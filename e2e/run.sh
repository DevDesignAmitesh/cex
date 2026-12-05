#!/usr/bin/env bash
# End-to-end smoke test against the REAL services:
#   Postgres + Redis (docker) + engine + http + db-worker + ws (bun, local)
#
#   bash e2e/run.sh <output.json>
#
# Writes a normalized JSON report (HTTP responses, balances, DB rows, ws
# message counts) that can be diffed between two versions of the code:
#   git switch <before> && bash e2e/run.sh before.json
#   git switch <after>  && bash e2e/run.sh after.json
#   diff before.json after.json
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${1:?usage: e2e/run.sh <output.json>}"
COMPOSE=(docker compose -f "$ROOT/e2e/docker-compose.yml")
LOGDIR="$(mktemp -d)"
ENGINE_CWD="$(mktemp -d)"   # engine writes its JSON snapshots here, never into apps/engine

export DATABASE_URL="postgresql://postgres:password@localhost:55432/cex_e2e"
export REDIS_URL="redis://localhost:56379"
export JWT_SECRET="e2e-secret"
export NODE_ENV="development"
export ENGINE_DATA_DIR="$ENGINE_CWD/data"   # Phase 3 engine snapshot dir (older engines ignore it)

# Run the real bun binary (not an npm/shell shim) so $! is the process we
# later kill, on Windows as well as Linux.
BUN_BIN="$(bun -e 'console.log(process.execPath)')"
export BUN_BIN

PIDS=()
cleanup() {
  for p in "${PIDS[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null || true; done
  "${COMPOSE[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
  echo "logs: $LOGDIR"
}
trap cleanup EXIT

echo "[e2e] starting postgres + redis"
"${COMPOSE[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
"${COMPOSE[@]}" up -d --wait >/dev/null

echo "[e2e] migrating"
(cd "$ROOT/packages/db" && bunx prisma migrate deploy >"$LOGDIR/migrate.log" 2>&1)

start() { # name, cwd, entry
  (cd "$2" && exec "$BUN_BIN" run "$3") >"$LOGDIR/$1.log" 2>&1 &
  PIDS+=("$!")
}
start engine    "$ENGINE_CWD"            "$ROOT/apps/engine/index.ts"
start db-worker "$ROOT/apps/db-worker"   "index.ts"
start ws        "$ROOT/apps/ws"          "index.ts"
start http      "$ROOT/apps/http"        "bin.ts"

echo "[e2e] waiting for http"
for _ in $(seq 1 60); do
  curl -fs http://localhost:4000/ >/dev/null 2>&1 && break
  sleep 0.5
done
curl -fs http://localhost:4000/ >/dev/null

echo "[e2e] running scenario"
# The smoke script kills/restarts engine and db-worker for the resilience checks.
export ENGINE_PID="${PIDS[0]}" DBWORKER_PID="${PIDS[1]}" ENGINE_CWD LOGDIR
(cd "$ROOT/apps/http" && bun run "$ROOT/e2e/smoke.ts" "$OUT")
echo "[e2e] report written to $OUT"
