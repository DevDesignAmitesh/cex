# CEX — Centralized Exchange

A centralized exchange built from scratch, with an in-memory order-matching engine decoupled from the database via Redis — the same core pattern real exchanges use to keep the matching path fast while persistence happens asynchronously.

**[Live Demo →](https://exchange.amitesh.work/)**

## Why This Project

Order matching can't wait on database writes. So instead of one monolithic API doing everything, the system is split into independent services connected by Redis: the HTTP API only enqueues requests, a dedicated in-memory engine matches orders and updates the order book, and a separate worker persists the results to Postgres afterward. A WebSocket service listens on the same Redis pub/sub channel to push live price and order-book updates to connected clients. This means the matching engine never blocks on I/O, and every piece can be scaled or restarted independently.

## Features

- User authentication (bcrypt-hashed passwords)
- Place, match, and cancel orders in real time
- Live order book and trade execution via an in-memory matching engine
- Real-time price updates and candlestick charts over WebSockets
- Asynchronous trade/order persistence — writes never block matching
- Interactive trading UI with live charts (lightweight-charts)

## Tech Stack

- **Next.js 16** + **React 19** + **Tailwind CSS** — client
- **Express** — HTTP API
- **Bun** — runtime for the engine, WebSocket, and worker services
- **Redis** — message queue + pub/sub between services
- **PostgreSQL** + **Prisma** — persistence layer
- **Turborepo** — monorepo structure
- **Docker** + **Nginx** — containerized deployment and reverse proxy
- **GitHub Actions** — CI/CD

## Architecture

![Architecture](./architecture.png)

## Project Structure

```
cex/
├── apps/
│   ├── client/         # Next.js trading UI
│   ├── http/           # Express API — auth, enqueues orders
│   ├── engine/         # In-memory order-matching engine
│   ├── ws/             # WebSocket server — live updates via Redis pub/sub
│   └── db-worker/      # Consumes Redis events, persists to Postgres
├── packages/
│   ├── db/             # Prisma schema + client
│   ├── redis/          # Shared Redis pub/sub + queue client
│   └── common/         # Shared types/constants
├── ops/                # Deployment/infra configs
```

## Run it locally

You need **[Bun](https://bun.sh) 1.3.11** and **Docker** (for Postgres and Redis). On Windows, run the
commands in Git Bash.

### 1. Install

```bash
git clone https://github.com/DevDesignAmitesh/cex.git
cd cex
bun install
```

### 2. Start Postgres and Redis

```bash
docker compose -f ops/dev.docker-compose.yml up -d postgres redis
```

Postgres listens on `localhost:5432` (user `postgres`, password `password`, database `cex_v3`) and
Redis on `localhost:6379`.

### 3. Create the env files

Bun loads the `.env` in each app's own folder (Turborepo runs every app from its folder), so each
service gets its own file. This writes all of them with local values:

```bash
DB="postgresql://postgres:password@localhost:5432/cex_v3"
R="redis://localhost:6379"
printf 'DATABASE_URL="%s"\n' "$DB"                                                > packages/db/.env
printf 'DATABASE_URL="%s"\nJWT_SECRET="dev-secret"\nREDIS_URL="%s"\n' "$DB" "$R"    > apps/http/.env
printf 'DATABASE_URL="%s"\nREDIS_URL="%s"\nENGINE_DATA_DIR="./data"\n' "$DB" "$R"   > apps/engine/.env
printf 'DATABASE_URL="%s"\nREDIS_URL="%s"\n' "$DB" "$R"                             > apps/db-worker/.env
printf 'REDIS_URL="%s"\n' "$R"                                                     > apps/ws/.env
printf 'NEXT_PUBLIC_NODE_ENV=development\n'                                        > apps/client/.env
```

| Variable | Used by | Meaning |
|---|---|---|
| `DATABASE_URL` | http, engine, db-worker, prisma | Postgres connection |
| `REDIS_URL` | http, engine, db-worker, ws | Redis connection |
| `JWT_SECRET` | http | signs login tokens |
| `ENGINE_DATA_DIR` | engine | folder for the engine snapshot (here `apps/engine/data`, git-ignored) |
| `NEXT_PUBLIC_NODE_ENV` | client | `development` → talks to `localhost:4000` / `localhost:8080` |

### 4. Set up the database

```bash
bun run db:generate     # Prisma client
bun run db:deploy       # apply all migrations
```

### 5. Start everything

```bash
bun run dev
```

| Service | Address |
|---|---|
| client (Next.js) | http://localhost:3000 |
| http API | http://localhost:4000 |
| WebSocket | ws://localhost:8080 |
| engine, db-worker | background workers (no port) |

If port 3000 is already taken, Next.js picks the next free one (it prints the URL); the API
(4000) and WebSocket (8080) ports are fixed and must be free.

Open http://localhost:3000, sign up, then trade at http://localhost:3000/trade/INR-AXIS. Every new
user starts with 10 000 INR and 1 000 AXIS.

To run one service at a time instead: `bun run http:run`, `bun run engine:run`, `bun run ws:run`,
`bun run db-worker:run`, `cd apps/client && bun run dev`.

### Tests

```bash
bun run check-types     # type check every package
bun run test            # engine unit, golden and spec tests
bun run e2e /tmp/e2e-report.json   # full stack in throwaway Docker containers (ports 55432 / 56379)
```

The e2e run doesn't touch your dev database.

### Start over with a clean state

The engine's state lives in three places that must be reset **together**: its snapshot, its journal
in Redis, and Postgres.

```bash
# stop `bun run dev` first
rm -rf apps/engine/data
docker compose -f ops/dev.docker-compose.yml down -v
docker compose -f ops/dev.docker-compose.yml up -d postgres redis
bun run db:deploy
```

## Run everything in Docker

```bash
docker compose -f ./ops/dev.docker-compose.yml up --build
```

The db-worker container applies the migrations at start-up; the engine keeps its snapshot in the
`engine_data` volume.

## Project status and roadmap

The improvement work (engine correctness, reliable messaging, durable state with a Postgres ledger)
and what comes next are tracked in **[PLAN.md](./PLAN.md)**. The target architecture diagram is
[`docs/target-architecture.excalidraw`](./docs/target-architecture.excalidraw) (open it at excalidraw.com).

## License

MIT