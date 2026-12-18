import assert from "node:assert/strict";
import { test } from "node:test";
import { mlScoringWorkerOptions, readMlScoringConfig } from "./ml-scoring-config.mjs";

test("ML scoring config defaults to a shared 30-per-minute limiter", () => {
  const config = readMlScoringConfig({
    REDIS_URL: "redis://localhost:6379",
    DATABASE_URL: "postgres://localhost/reruno",
    MODEL_API_KEY: "x".repeat(32),
  });
  assert.equal(config.apiUrl, "https://flaky-test-api.onrender.com");
  assert.equal(config.concurrency, 2);
  assert.equal(config.rateLimitMax, 30);
  assert.equal(config.rateLimitDuration, 60_000);
  assert.equal(config.quotaPollIntervalMs, 15_000);
  assert.deepEqual(mlScoringWorkerOptions(config), {
    concurrency: 2,
    limiter: { max: 30, duration: 60_000 },
  });
});

test("ML scoring config allows a lower explicit model API limit", () => {
  const config = readMlScoringConfig({
    REDIS_URL: "redis://localhost:6379",
    DATABASE_URL: "postgres://localhost/reruno",
    MODEL_API_KEY: "x".repeat(32),
    ML_SCORING_CONCURRENCY: "1",
    ML_API_RATE_LIMIT_MAX: "4",
    ML_API_RATE_LIMIT_DURATION_MS: "10000",
    ML_API_TIMEOUT_MS: "5000",
  });
  assert.deepEqual(mlScoringWorkerOptions(config), {
    concurrency: 1,
    limiter: { max: 4, duration: 10_000 },
  });
});

test("ML scoring config rejects missing API keys and invalid rate limits", () => {
  assert.throws(() => readMlScoringConfig({ REDIS_URL: "redis://localhost" }), /MODEL_API_KEY/);
  assert.throws(() => readMlScoringConfig({
    REDIS_URL: "redis://localhost",
    DATABASE_URL: "postgres://localhost/reruno",
    MODEL_API_KEY: "x".repeat(32),
    ML_API_RATE_LIMIT_MAX: "0",
  }), /ML_API_RATE_LIMIT_MAX/);
  assert.throws(() => readMlScoringConfig({
    REDIS_URL: "redis://localhost",
    MODEL_API_KEY: "x".repeat(32),
  }), /DATABASE_URL/);
});
