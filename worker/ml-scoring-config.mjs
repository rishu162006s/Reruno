function positiveInteger(value, name) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`${name} must be a positive integer.`);
  }
  return parsed;
}

export function readMlScoringConfig(env = process.env) {
  const redisUrl = env.REDIS_URL;
  const databaseUrl = env.DATABASE_URL;
  const apiKey = env.MODEL_API_KEY;
  if (!redisUrl) throw new Error("REDIS_URL is required for ML scoring and investigation queues.");
  if (!apiKey || apiKey.length < 32) {
    throw new Error("MODEL_API_KEY must be set to the Render model API secret.");
  }
  if (!databaseUrl) throw new Error("DATABASE_URL is required for durable investigation quotas.");

  return {
    redisUrl,
    databaseUrl,
    apiKey,
    apiUrl: env.ML_MODEL_API_URL ?? "https://flaky-test-api.onrender.com",
    concurrency: positiveInteger(env.ML_SCORING_CONCURRENCY ?? 2, "ML_SCORING_CONCURRENCY"),
    rateLimitMax: positiveInteger(env.ML_API_RATE_LIMIT_MAX ?? 30, "ML_API_RATE_LIMIT_MAX"),
    rateLimitDuration: positiveInteger(
      env.ML_API_RATE_LIMIT_DURATION_MS ?? 60_000,
      "ML_API_RATE_LIMIT_DURATION_MS",
    ),
    timeoutMs: positiveInteger(env.ML_API_TIMEOUT_MS ?? 30_000, "ML_API_TIMEOUT_MS"),
    quotaPollIntervalMs: positiveInteger(
      env.INVESTIGATION_QUOTA_POLL_INTERVAL_MS ?? 15_000,
      "INVESTIGATION_QUOTA_POLL_INTERVAL_MS",
    ),
  };
}

export function mlScoringWorkerOptions({
  concurrency = 2,
  rateLimitMax = 30,
  rateLimitDuration = 60_000,
} = {}) {
  return {
    concurrency,
    limiter: {
      max: rateLimitMax,
      duration: rateLimitDuration,
    },
  };
}
