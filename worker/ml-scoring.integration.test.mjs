import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";
import { Queue, Worker } from "bullmq";
import IORedis from "ioredis";
import { enqueueMlScore } from "../server/ml-queue.mjs";
import { mlScoringWorkerOptions } from "./ml-scoring-config.mjs";
import { createMlScoringProcessor } from "./ml-scoring-processor.mjs";

const redisUrl = process.env.REDIS_URL;

test("rate-limited BullMQ scoring sends predictions into the prioritized investigation queue", {
  skip: !redisUrl,
  timeout: 15_000,
}, async () => {
  const suffix = `${process.pid}-${crypto.randomUUID()}`;
  const scoringName = `reruno-ml-score-${suffix}`;
  const investigationName = `reruno-investigate-${suffix}`;
  const queueConnection = new IORedis(redisUrl, { maxRetriesPerRequest: null });
  const workerConnection = new IORedis(redisUrl, { maxRetriesPerRequest: null });
  const scoringQueue = new Queue(scoringName, { connection: queueConnection });
  const investigationQueue = new Queue(investigationName, { connection: queueConnection });
  const requestTimes = [];
  const worker = new Worker(scoringName, createMlScoringProcessor({
    investigationQueue,
    quotaStore: (() => {
      const jobs = [];
      return {
        async reserveOrWait({ packet, prediction }) {
          jobs.push({ packetId: packet.packet_id, packet, prediction });
          return { status: "queued", duplicate: false };
        },
        async promoteWaiting() { return 0; },
        async getUndispatched() { return jobs; },
        async markDispatched() {},
      };
    })(),
    apiKey: "test-api-key-".padEnd(40, "x"),
    fetchImpl: async (_url, options) => {
      const packet = JSON.parse(options.body);
      requestTimes.push(Date.now());
      return new Response(JSON.stringify({
        packet_id: packet.packet_id,
        probability: packet.features.near_timeout,
        model_version: "test-model",
      }));
    },
    logger: { info() {} },
  }), {
    connection: workerConnection,
    ...mlScoringWorkerOptions({
      concurrency: 2,
      rateLimitMax: 1,
      rateLimitDuration: 250,
    }),
  });

  const completed = [];
  let resolveCompleted;
  let rejectCompleted;
  const allCompleted = new Promise((resolve, reject) => {
    resolveCompleted = resolve;
    rejectCompleted = reject;
  });
  let completionTimeout;
  worker.on("completed", (_job, result) => {
    completed.push(result);
    if (completed.length === 2) resolveCompleted();
  });
  worker.on("failed", (_job, error) => rejectCompleted(error));
  worker.on("error", rejectCompleted);

  try {
    await queueConnection.ping();
    const packets = [
      {
        packet_id: crypto.randomUUID(),
        features: { near_timeout: 1 },
        installationId: 7,
      },
      {
        packet_id: crypto.randomUUID(),
        features: { near_timeout: 0 },
        installationId: 7,
      },
    ];
    await Promise.all(packets.map(({ installationId, ...packet }) =>
      enqueueMlScore(scoringQueue, packet, { installationId })));
    await Promise.race([
      allCompleted,
      new Promise((_resolve, reject) =>
        completionTimeout = setTimeout(
          () => reject(new Error("Timed out waiting for ML score jobs.")),
          10_000,
        ),
      ),
    ]);
    clearTimeout(completionTimeout);

    assert.equal(completed.length, 2);
    assert.equal(requestTimes.length, 2);
    assert.ok(requestTimes[1] - requestTimes[0] >= 200);

    const investigations = (await investigationQueue.getJobs(["prioritized"]))
      .sort((left, right) => left.opts.priority - right.opts.priority);
    assert.equal(investigations.length, 2);
    assert.deepEqual(
      investigations.map((job) => job.data.probability),
      [1, 0],
    );
    assert.ok(investigations[0].opts.priority < investigations[1].opts.priority);
    assert.equal(investigations[0].data.modelVersion, "test-model");
  } finally {
    clearTimeout(completionTimeout);
    await worker.close();
    await scoringQueue.obliterate({ force: true });
    await investigationQueue.obliterate({ force: true });
    await scoringQueue.close();
    await investigationQueue.close();
    await workerConnection.quit();
    await queueConnection.quit();
  }
});
