// Preloaded by bunfig.toml before any test file is imported.
//
// 1. Replace the Redis package so tests never connect to Redis. Everything the
//    engine publishes is captured in globalThis.__published for assertions.
// 2. Move the working directory to a fresh temp dir so the engine's JSON
//    snapshot read/write (engine-store.ts readBackupData / backupData) never
//    touches the real files in apps/engine.
import { mock } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Published = { stream: string; data: unknown };

declare global {
  // eslint-disable-next-line no-var
  var __published: Published[];
}

globalThis.__published = [];

mock.module("@repo/redis/redis", () => ({
  redisManager: {
    addToStream: async (stream: string, data: unknown) => {
      globalThis.__published.push({ stream, data: structuredClone(data) });
      return "0-0";
    },
  },
}));

process.chdir(mkdtempSync(join(tmpdir(), "cex-engine-test-")));
