import "dotenv/config";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { Queue, Worker } from "bullmq";
import IORedis from "ioredis";
import pg from "pg";
import { createClient } from "redis";
import { buildPacket } from "../server/ml-packet.ts";
import { createIngestProcessor } from "./ingest-processor.mjs";
import { createReportStore, initializeReportSchema } from "../server/report-store.mjs";

const redisUrl = process.env.REDIS_URL;
const cacheUrl = process.env.REDIS_CACHE_URL || redisUrl;
const databaseUrl = process.env.DATABASE_URL;
const appId = process.env.GITHUB_APP_ID;
const privateKeyPath = process.env.GITHUB_PRIVATE_KEY_PATH;

if (!redisUrl) throw new Error("REDIS_URL is required to run the ingest worker.");
if (!cacheUrl) throw new Error("REDIS_CACHE_URL or REDIS_URL is required to cache GitHub installation tokens.");
if (!databaseUrl) throw new Error("DATABASE_URL is required to persist workflow and JUnit reports.");
if (!appId || !/^\d+$/.test(appId)) throw new Error("GITHUB_APP_ID must be set to the numeric GitHub App ID.");
if (!privateKeyPath) throw new Error("GITHUB_PRIVATE_KEY_PATH must point to the GitHub App PEM private key.");
const concurrency = Number(process.env.INGEST_CONCURRENCY ?? 5);
if (!Number.isInteger(concurrency) || concurrency < 1) {
  throw new Error("INGEST_CONCURRENCY must be a positive integer.");
}

const privateKey = await readFile(path.resolve(privateKeyPath), "utf8");
const databasePool = new pg.Pool({ connectionString: databaseUrl });
await initializeReportSchema(databasePool);
const reportStore = createReportStore(databasePool);
const queueConnection = new IORedis(redisUrl, { maxRetriesPerRequest: null });
queueConnection.on("error", (error) => console.error("Ingest queue Redis error:", error.message));
await queueConnection.ping();

const tokenCache = createClient({ url: cacheUrl });
tokenCache.on("error", (error) => console.error("Installation token Redis error:", error.message));
await tokenCache.connect();

const mlScoreQueue = new Queue("ml-score", { connection: queueConnection });
const worker = new Worker("ingest", createIngestProcessor({
  appId,
  privateKey,
  redisClient: tokenCache,
  reportStore,
  mlScoreQueue,
  packetBuilder: buildPacket,
  apiBase: process.env.GITHUB_API_URL,
}), {
  connection: queueConnection,
  concurrency,
});

worker.on("completed", (job, result) => {
  console.info(JSON.stringify({
    message: "workflow_run_ingest_ready",
    jobId: job.id,
    deliveryId: result.deliveryId,
    installationId: result.installationId,
    tokenCached: result.tokenCached,
    reportStatus: result.reportStatus,
    junitReports: result.junitReports,
  }));
});
worker.on("failed", (job, error) => {
  console.error(JSON.stringify({
    message: "workflow_run_ingest_failed",
    jobId: job?.id,
    deliveryId: job?.data?.deliveryId,
    error: error.message,
  }));
});
worker.on("error", (error) => console.error("Ingest worker error:", error.message));

console.info("Reruno ingest worker is listening on the ingest queue.");

async function shutdown() {
  await worker.close();
  await mlScoreQueue.close();
  await queueConnection.quit();
  if (tokenCache.isOpen) await tokenCache.quit();
  await databasePool.end();
}

process.once("SIGINT", () => { void shutdown(); });
process.once("SIGTERM", () => { void shutdown(); });
