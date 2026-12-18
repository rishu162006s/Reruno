function positiveInteger(value, name, fallback, { minimum = 1, maximum = Number.MAX_SAFE_INTEGER } = {}) {
  const parsed = value === undefined || value === "" ? fallback : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}.`);
  }
  return parsed;
}

export function readRerunConfig(env = process.env) {
  const redisUrl = env.REDIS_URL;
  const databaseUrl = env.DATABASE_URL;
  const appId = env.GITHUB_APP_ID;
  const privateKeyPath = env.GITHUB_PRIVATE_KEY_PATH;
  if (!redisUrl) throw new Error("REDIS_URL is required for the rerun queue.");
  if (!databaseUrl) throw new Error("DATABASE_URL is required for rerun state.");
  if (!appId || !/^\d+$/.test(appId)) {
    throw new Error("GITHUB_APP_ID must be set to the numeric GitHub App ID.");
  }
  if (!privateKeyPath) {
    throw new Error("GITHUB_PRIVATE_KEY_PATH must point to the GitHub App PEM private key.");
  }
  const cpuLimit = env.RERUN_CPU_LIMIT === undefined ? "2" : env.RERUN_CPU_LIMIT;
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(cpuLimit) || Number(cpuLimit) <= 0) {
    throw new Error("RERUN_CPU_LIMIT must be a positive number.");
  }
  const memoryLimit = env.RERUN_MEMORY_LIMIT || "2g";
  if (!/^\d+[mg]$/i.test(memoryLimit)) {
    throw new Error("RERUN_MEMORY_LIMIT must be a Docker memory quantity such as 2048m or 2g.");
  }
  const pidsLimit = positiveInteger(env.RERUN_PIDS_LIMIT, "RERUN_PIDS_LIMIT", 256, {
    minimum: 16,
    maximum: 100_000,
  });
  return {
    redisUrl,
    databaseUrl,
    appId,
    privateKeyPath,
    apiBase: env.GITHUB_API_URL || "https://api.github.com",
    dockerCommand: env.DOCKER_COMMAND || "docker",
    nodeImage: env.RERUN_NODE_IMAGE || "node:22-bookworm",
    platform: env.RERUN_PLATFORM || "linux/amd64",
    workerId: env.RERUN_WORKER_ID || null,
    concurrency: positiveInteger(env.RERUN_CONCURRENCY, "RERUN_CONCURRENCY", 1, {
      maximum: 32,
    }),
    leaseDurationMs: positiveInteger(
      env.RERUN_LEASE_DURATION_MS,
      "RERUN_LEASE_DURATION_MS",
      60_000,
      { minimum: 10_000, maximum: 30 * 60_000 },
    ),
    schedulerIntervalMs: positiveInteger(
      env.RERUN_SCHEDULER_INTERVAL_MS,
      "RERUN_SCHEDULER_INTERVAL_MS",
      5_000,
      { minimum: 500, maximum: 5 * 60_000 },
    ),
    buildTimeoutMs: positiveInteger(
      env.RERUN_BUILD_TIMEOUT_MS,
      "RERUN_BUILD_TIMEOUT_MS",
      10 * 60_000,
      { minimum: 10_000, maximum: 60 * 60_000 },
    ),
    testTimeoutMs: positiveInteger(
      env.RERUN_TEST_TIMEOUT_MS,
      "RERUN_TEST_TIMEOUT_MS",
      10 * 60_000,
      { minimum: 1_000, maximum: 60 * 60_000 },
    ),
    memoryLimit,
    cpuLimit,
    pidsLimit,
  };
}
