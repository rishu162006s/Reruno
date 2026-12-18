import "dotenv/config";
import { Queue } from "bullmq";
import IORedis from "ioredis";
import pg from "pg";
import { createApp, validateConfig } from "./app.mjs";
import { enqueueWorkflowRun } from "./ingest-queue.mjs";
import { createReportStore, initializeReportSchema } from "./report-store.mjs";
import { createQuotaStore } from "./quota-store.mjs";
import { createRerunStore } from "./rerun-store.mjs";

const config = {
  clientId: process.env.GITHUB_CLIENT_ID,
  clientSecret: process.env.GITHUB_CLIENT_SECRET,
  webhookSecret: process.env.GITHUB_WEBHOOK_SECRET,
  appSlug: process.env.GITHUB_APP_SLUG ?? "reruno",
  sessionSecret: process.env.SESSION_SECRET,
  publicUrl: process.env.PUBLIC_APP_URL ?? "http://localhost:5173",
  callbackUrl: process.env.GITHUB_CALLBACK_URL ?? `${process.env.PUBLIC_APP_URL ?? "http://localhost:5173"}/api/auth/github/callback`,
  apiBase: process.env.GITHUB_API_URL,
  oauthBase: process.env.GITHUB_OAUTH_URL,
  nodeEnv: process.env.NODE_ENV ?? "development",
};

validateConfig(config);
const redisUrl = process.env.REDIS_URL;
const databaseUrl = process.env.DATABASE_URL;
if (!redisUrl) {
  throw new Error("REDIS_URL is required for the BullMQ ingest queue. Start Redis and set REDIS_URL in .env.");
}
if (!databaseUrl) {
  throw new Error("DATABASE_URL is required to persist workflow and JUnit reports.");
}

const databasePool = new pg.Pool({ connectionString: databaseUrl });
await initializeReportSchema(databasePool);
const reportStore = createReportStore(databasePool);
const quotaStore = createQuotaStore(databasePool);
const rerunStore = createRerunStore(databasePool);
const queueConnection = new IORedis(redisUrl, {
  maxRetriesPerRequest: null,
  connectTimeout: 10_000,
  retryStrategy: (attempt) => attempt > 5 ? null : Math.min(attempt * 500, 3000),
});
queueConnection.on("error", (error) => console.error("Ingest queue Redis error:", error.message));
await queueConnection.ping();
const ingestQueue = new Queue("ingest", { connection: queueConnection });

let sessionRedisClient;
let sessionStore;
if (config.nodeEnv === "production") {
  const [{ createClient }, { RedisStore }] = await Promise.all([
    import("redis"),
    import("connect-redis"),
  ]);
  sessionRedisClient = createClient({ url: redisUrl });
  sessionRedisClient.on("error", (error) => console.error("OAuth session Redis error:", error.message));
  await sessionRedisClient.connect();
  sessionStore = new RedisStore({ client: sessionRedisClient, prefix: "reruno:sessions:" });
}

const app = createApp({
  config,
  sessionStore,
  reportStore,
  quotaStore,
  rerunStore,
  onWorkflowRun: (metadata) => enqueueWorkflowRun(ingestQueue, metadata),
});
const port = Number(process.env.API_PORT ?? 3001);

const server = app.listen(port, () => {
  console.log(`Reruno API listening on http://localhost:${port}`);
});

async function shutdown() {
  await new Promise((resolve) => server.close(resolve));
  await ingestQueue.close();
  await queueConnection.quit();
  if (sessionRedisClient?.isOpen) await sessionRedisClient.quit();
  await databasePool.end();
}

process.once("SIGINT", () => { void shutdown(); });
process.once("SIGTERM", () => { void shutdown(); });
