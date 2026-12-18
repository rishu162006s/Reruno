import "dotenv/config";
import { Queue } from "bullmq";
import { MongoClient } from "mongodb";
import IORedis from "ioredis";
import pg from "pg";
import { createApp, createSessionMiddleware, validateConfig } from "./app.mjs";
import { createExplanationEvidenceStore } from "./explanation-evidence.ts";
import { createGitHubIssueService } from "./github-issue.mjs";
import { createIssueSocketServer } from "./issue-socket.mjs";
import { createLocalExplanationClient } from "./local-explanation.mjs";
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
const mongoUri = process.env.MONGODB_URI;
if (!mongoUri) {
  throw new Error("MONGODB_URI is required to store local rerun explanation evidence.");
}

const databasePool = new pg.Pool({ connectionString: databaseUrl });
await initializeReportSchema(databasePool);
const reportStore = createReportStore(databasePool);
const quotaStore = createQuotaStore(databasePool);
const rerunStore = createRerunStore(databasePool);
const mongoClient = new MongoClient(mongoUri, { serverSelectionTimeoutMS: 10_000 });
await mongoClient.connect();
const explanationStore = createExplanationEvidenceStore(
  mongoClient.db(process.env.MONGODB_DATABASE ?? "reruno"),
);
await explanationStore.ensureIndexes();
const queueConnection = new IORedis(redisUrl, {
  maxRetriesPerRequest: null,
  connectTimeout: 10_000,
  retryStrategy: (attempt) => attempt > 5 ? null : Math.min(attempt * 500, 3000),
});
queueConnection.on("error", (error) => console.error("Ingest queue Redis error:", error.message));
await queueConnection.ping();
const ingestQueue = new Queue("ingest", { connection: queueConnection });

const [{ createClient }, { RedisStore }] = await Promise.all([
  import("redis"),
  import("connect-redis"),
]);
const issueRedisPublisher = createClient({ url: redisUrl });
const issueRedisSubscriber = issueRedisPublisher.duplicate();
issueRedisPublisher.on("error", (error) => console.error("Issue event Redis publisher error:", error.message));
issueRedisSubscriber.on("error", (error) => console.error("Issue event Redis subscriber error:", error.message));
await Promise.all([issueRedisPublisher.connect(), issueRedisSubscriber.connect()]);

let sessionRedisClient;
let sessionStore;
if (config.nodeEnv === "production") {
  sessionRedisClient = createClient({ url: redisUrl });
  sessionRedisClient.on("error", (error) => console.error("OAuth session Redis error:", error.message));
  await sessionRedisClient.connect();
  sessionStore = new RedisStore({ client: sessionRedisClient, prefix: "reruno:sessions:" });
}

const sessionMiddleware = createSessionMiddleware({ config, sessionStore });
const createInvestigationIssue = createGitHubIssueService({
  redisClient: issueRedisPublisher,
  apiBase: config.apiBase,
});
const app = createApp({
  config,
  sessionStore,
  sessionMiddleware,
  reportStore,
  quotaStore,
  rerunStore,
  explanationStore,
  createInvestigationIssue,
  explain: createLocalExplanationClient({
    endpointUrl: process.env.LOCAL_EXPLANATION_URL ?? "http://127.0.0.1:8001/explain",
  }),
  onWorkflowRun: (metadata) => enqueueWorkflowRun(ingestQueue, metadata),
});
const port = Number(process.env.API_PORT ?? 3001);

const server = app.listen(port, () => {
  console.log(`Reruno API listening on http://localhost:${port}`);
});
const issueSockets = createIssueSocketServer({
  httpServer: server,
  sessionMiddleware,
  redisSubscriber: issueRedisSubscriber,
});
await issueSockets.ready;

async function shutdown() {
  await new Promise((resolve) => issueSockets.io.close(resolve));
  await ingestQueue.close();
  await queueConnection.quit();
  await issueRedisSubscriber.quit();
  await issueRedisPublisher.quit();
  await mongoClient.close();
  if (sessionRedisClient?.isOpen) await sessionRedisClient.quit();
  await databasePool.end();
}

process.once("SIGINT", () => { void shutdown(); });
process.once("SIGTERM", () => { void shutdown(); });
