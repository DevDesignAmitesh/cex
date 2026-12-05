#!/bin/sh
# Fail fast if something goes wrong
set -e

# echo "Running Prisma migrate..."
# bun run db:migrate

echo "Running Prisma generate..."
bun run db:generate

echo "Starting engine backend..."
# exec + run index.ts directly: the engine itself receives SIGTERM and writes a
# final snapshot (not needed for correctness, the journal is, but faster boots)
cd apps/engine
exec bun run index.ts
