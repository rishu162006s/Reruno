import "dotenv/config";
import { Queue, Worker } from "bullmq";
import IORedis from "ioredis";
import { mlScoringWorkerOptions, readMlScoringConfig } from "./ml-scoring-config.mjs";
import { createMlScoringProcessor } from "./ml-scoring-processor.mjs";

const config = readMlScoringConfig();

const connection = new IORedis(config.redisUrl, { maxRetriesPerRequest: null });
connection.on("error", (error) => console.error("ML queue Redis error:", error.message));
await connection.ping();
const investigationQueue = new Queue("investigate", { connection });
const worker = new Worker("ml-score", createMlScoringProcessor({
  investigationQueue,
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

async function shutdown() {
  await worker.close();
  await investigationQueue.close();
  await connection.quit();
}

process.once("SIGINT", () => { void shutdown(); });
process.once("SIGTERM", () => { void shutdown(); });
