import "dotenv/config";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Queue, Worker } from "bullmq";
import { MongoClient } from "mongodb";
import IORedis from "ioredis";
import pg from "pg";
import { createClient } from "redis";
import { createExplanationEvidenceStore } from "../server/explanation-evidence.ts";
import { createQuotaStore } from "../server/quota-store.mjs";
import { initializeReportSchema } from "../server/report-store.mjs";
import { createRerunStore } from "../server/rerun-store.mjs";
import { createDockerRerunExecutor } from "./rerun-docker.mjs";
import { readRerunConfig } from "./rerun-config.mjs";
import { createRerunProcessor } from "./rerun-processor.mjs";

const config = readRerunConfig();
const mongoUri = process.env.MONGODB_URI;
if (!mongoUri) {
  throw new Error("MONGODB_URI is required to store local rerun explanation evidence.");
}
const privateKey = await readFile(path.resolve(config.privateKeyPath), "utf8");
const workerId = config.workerId || `${os.hostname()}:${process.pid}:${randomUUID()}`;
const databasePool = new pg.Pool({ connectionString: config.databaseUrl });
await initializeReportSchema(databasePool);
const mongoClient = new MongoClient(mongoUri, { serverSelectionTimeoutMS: 10_000 });
await mongoClient.connect();
const explanationStore = createExplanationEvidenceStore(
  mongoClient.db(process.env.MONGODB_DATABASE ?? "reruno"),
);
await explanationStore.ensureIndexes();

const queueConnection = new IORedis(config.redisUrl, { maxRetriesPerRequest: null });
queueConnection.on("error", (error) => console.error("Rerun queue Redis error:", error.message));
await queueConnection.ping();
const tokenCache = createClient({ url: config.redisUrl });
tokenCache.on("error", (error) => console.error("Rerun token-cache Redis error:", error.message));
await tokenCache.connect();

const investigationQueue = new Queue("investigate", { connection: queueConnection });
const rerunStore = createRerunStore(databasePool);
const quotaStore = createQuotaStore(databasePool);
const executor = await createDockerRerunExecutor({
  appId: config.appId,
  privateKey,
  redisClient: tokenCache,
  apiBase: config.apiBase,
  dockerCommand: config.dockerCommand,
  defaultNodeImage: config.nodeImage,
  platform: config.platform,
  buildTimeoutMs: config.buildTimeoutMs,
  testTimeoutMs: config.testTimeoutMs,
  memoryLimit: config.memoryLimit,
  cpuLimit: config.cpuLimit,
  pidsLimit: config.pidsLimit,
});
const processor = createRerunProcessor({
  rerunStore,
  explanationStore,
  executor,
  workerId,
  leaseDurationMs: config.leaseDurationMs,
});
const worker = new Worker("investigate", processor, {
  connection: queueConnection,
  concurrency: config.concurrency,
  lockDuration: config.leaseDurationMs,
  maxStalledCount: 2,
});

worker.on("completed", (job, result) => {
  console.info(JSON.stringify({
    message: "rerun_job_completed",
    bullJobId: job.id,
    ...result,
  }));
});
worker.on("failed", (job, error) => {
  console.error(JSON.stringify({
    message: "rerun_job_failed",
    bullJobId: job?.id,
    packetId: job?.data?.packet?.packet_id,
    error: error.message,
  }));
});
worker.on("error", (error) => console.error("Rerun worker error:", error.message));

let stopping = false;
let schedulerTimer;
async function dispatchReadyJobs() {
  const reclaimed = await rerunStore.reclaimExpiredLeases();
  const jobs = await quotaStore.getUndispatched(100);
  for (const job of jobs) {
    await investigationQueue.add("investigate.suspect", {
      packet: job.packet,
      probability: job.prediction.probability,
      modelVersion: job.prediction.model_version,
    }, {
      jobId: `${job.packetId}-attempt-${job.nextAttemptNumber}`,
      priority: job.priority,
      attempts: 5,
      backoff: { type: "exponential", delay: 1000 },
      removeOnComplete: { age: 30 * 24 * 60 * 60, count: 100_000 },
      removeOnFail: false,
    });
    await quotaStore.markDispatched(job.packetId);
  }
  if (reclaimed || jobs.length) {
    console.info(JSON.stringify({
      message: "rerun_scheduler_completed",
      reclaimed,
      dispatched: jobs.length,
    }));
  }
}

async function runScheduler() {
  try {
    await dispatchReadyJobs();
  } catch (error) {
    console.error("Rerun scheduler failed:", error.message);
  }
  if (!stopping) {
    schedulerTimer = setTimeout(runScheduler, config.schedulerIntervalMs);
  }
}

console.info(JSON.stringify({
  message: "rerun_worker_started",
  workerId,
  concurrency: config.concurrency,
  localDocker: config.dockerCommand,
}));
void runScheduler();

async function shutdown() {
  if (stopping) return;
  stopping = true;
  clearTimeout(schedulerTimer);
  await worker.close();
  await investigationQueue.close();
  await queueConnection.quit();
  await mongoClient.close();
  if (tokenCache.isOpen) await tokenCache.quit();
  await databasePool.end();
}

process.once("SIGINT", () => { void shutdown(); });
process.once("SIGTERM", () => { void shutdown(); });
