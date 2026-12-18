import assert from "node:assert/strict";
import test from "node:test";
import { readRerunConfig } from "./rerun-config.mjs";

const required = {
  REDIS_URL: "redis://localhost:6379",
  DATABASE_URL: "postgres://localhost/reruno",
  GITHUB_APP_ID: "123",
  GITHUB_PRIVATE_KEY_PATH: ".secrets/app.pem",
};

test("reads safe local rerun defaults", () => {
  const config = readRerunConfig(required);
  assert.equal(config.nodeImage, "node:22-bookworm");
  assert.equal(config.concurrency, 1);
  assert.equal(config.leaseDurationMs, 60_000);
  assert.equal(config.memoryLimit, "2g");
});

test("validates worker resource and lease settings", () => {
  assert.equal(readRerunConfig({
    ...required,
    RERUN_CONCURRENCY: "4",
    RERUN_CPU_LIMIT: "1.5",
    RERUN_MEMORY_LIMIT: "1024m",
    RERUN_PIDS_LIMIT: "512",
  }).concurrency, 4);
  assert.throws(() => readRerunConfig({ ...required, RERUN_CONCURRENCY: "0" }), /RERUN_CONCURRENCY/);
  assert.throws(() => readRerunConfig({ ...required, RERUN_MEMORY_LIMIT: "unlimited" }), /RERUN_MEMORY_LIMIT/);
  assert.throws(() => readRerunConfig({ ...required, RERUN_LEASE_DURATION_MS: "1000" }), /RERUN_LEASE_DURATION_MS/);
});
