import "dotenv/config";
import { Queue, Worker } from "bullmq";
import IORedis from "ioredis";
import pg from "pg";
import { mlScoringWorkerOptions, readMlScoringConfig } from "./ml-scoring-config.mjs";
import { createMlScoringProcessor } from "./ml-scoring-processor.mjs";
import { createQuotaStore } from "../server/quota-store.mjs";
import { initializeReportSchema } from "../server/report-store.mjs";
import { dispatchQuotaJobs } from "./quota-scheduler.mjs";

const config = readMlScoringConfig();

const connection = new IORedis(config.redisUrl, { maxRetriesPerRequest: null });
connection.on("error", (error) => console.error("ML queue Redis error:", error.message));
await connection.ping();
const databasePool = new pg.Pool({ connectionString: config.databaseUrl });
await initializeReportSchema(databasePool);
const quotaStore = createQuotaStore(databasePool);
const investigationQueue = new Queue("investigate", { connection });
const worker = new Worker("ml-score", createMlScoringProcessor({
  investigationQueue,
  quotaStore,
  apiUrl: config.apiUrl,
  apiKey: config.apiKey,
  timeoutMs: config.timeoutMs,
}), {
  connection,
  ...mlScoringWorkerOptions(config),
});

worker.on("completed", (job, result) => {
  console.info(JSON.stringify({
    message: "ml_suspect_scoring_completed",
    jobId: job.id,
    ...result,
  }));
});
worker.on("failed", (job, error) => {
  console.error(JSON.stringify({
    message: "ml_suspect_scoring_failed",
    jobId: job?.id,
    packetId: job?.data?.packet?.packet_id,
    error: error.message,
  }));
});
worker.on("error", (error) => console.error("ML scoring worker error:", error.message));
console.info(`ML scoring worker is listening; rate limit ${config.rateLimitMax}/${config.rateLimitDuration}ms.`);

let shuttingDown = false;
let schedulerTimer;
async function runQuotaScheduler() {
  try {
    const result = await dispatchQuotaJobs({ quotaStore, investigationQueue });
    if (result.promoted || result.dispatched) {
      console.info(JSON.stringify({ message: "investigation_quota_scheduler_completed", ...result }));
    }
  } catch (error) {
    console.error("Investigation quota scheduler failed:", error.message);
  }
  if (!shuttingDown) {
    schedulerTimer = setTimeout(runQuotaScheduler, config.quotaPollIntervalMs);
  }
}
void runQuotaScheduler();

async function shutdown() {
  shuttingDown = true;
  clearTimeout(schedulerTimer);
  await worker.close();
  await investigationQueue.close();
  await connection.quit();
  await databasePool.end();
}

process.once("SIGINT", () => { void shutdown(); });
process.once("SIGTERM", () => { void shutdown(); });
