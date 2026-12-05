#!/bin/sh
# Fail fast if something goes wrong
set -e

echo "Running Prisma generate..."
bun run db:generate

# Apply pending migrations (prisma migrate deploy: never resets data, takes an
# advisory lock, does nothing when up to date). Phase 3 needs its tables
# (Balance, LedgerEntry, EngineCheckpoint) before the engine can recover.
echo "Applying database migrations..."
bun run db:deploy

echo "Starting db-worker backend..."
exec bun run db-worker:run
