import assert from "node:assert/strict";
import { test } from "node:test";
import { enqueueWorkflowRun } from "./ingest-queue.mjs";

test("completed workflow deliveries use their delivery ID for BullMQ deduplication", async () => {
  const calls = [];
  const queue = {
    async add(...args) {
      calls.push(args);
      return { id: args[2].jobId };
    },
  };
  const metadata = { deliveryId: "delivery-123", installationId: 456 };

  const job = await enqueueWorkflowRun(queue, metadata);

  assert.equal(job.id, metadata.deliveryId);
  assert.deepEqual(calls, [[
    "workflow_run.completed",
    metadata,
    {
      jobId: metadata.deliveryId,
      attempts: 5,
      backoff: { type: "exponential", delay: 1000 },
      removeOnComplete: { age: 30 * 24 * 60 * 60, count: 100_000 },
      removeOnFail: false,
    },
  ]]);
});

test("queue errors are surfaced to the webhook caller", async () => {
  const queue = { add: async () => { throw new Error("Redis unavailable"); } };
  await assert.rejects(enqueueWorkflowRun(queue, { deliveryId: "delivery-123" }), /Redis unavailable/);
});
