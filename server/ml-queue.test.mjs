import assert from "node:assert/strict";
import { test } from "node:test";
import { enqueueInvestigation, enqueueMlScore } from "./ml-queue.mjs";

const packet = {
  packet_id: "d9428888-122b-5aa9-8c28-9a9e3b03b6d2",
  feature_version: 1,
};

test("ML score queue deduplicates packet IDs and retries transient failures", async () => {
  const calls = [];
  const queue = {
    async add(...args) {
      calls.push(args);
      return { id: args[2].jobId };
    },
  };

  const job = await enqueueMlScore(queue, packet);

  assert.equal(job.id, packet.packet_id);
  assert.deepEqual(calls[0], [
    "score.suspect",
    { packet },
    {
      jobId: packet.packet_id,
      attempts: 5,
      backoff: { type: "exponential", delay: 2000 },
      removeOnComplete: { age: 24 * 60 * 60, count: 50_000 },
      removeOnFail: false,
    },
  ]);
});

test("investigation jobs receive monotonic priorities from prediction probability", async () => {
  const calls = [];
  const queue = {
    async add(...args) {
      calls.push(args);
      return { id: args[2].jobId, opts: args[2] };
    },
  };

  await enqueueInvestigation(queue, {
    packet,
    prediction: { packet_id: packet.packet_id, probability: 0.9, model_version: "v1" },
  });
  await enqueueInvestigation(queue, {
    packet: { ...packet, packet_id: "d9428888-122b-5aa9-8c28-9a9e3b03b6d3" },
    prediction: { packet_id: "d9428888-122b-5aa9-8c28-9a9e3b03b6d3", probability: 0.2, model_version: "v1" },
  });

  assert.equal(calls[0][2].priority, 101);
  assert.equal(calls[1][2].priority, 800);
  assert.ok(calls[0][2].priority < calls[1][2].priority);
  assert.equal(calls[0][1].probability, 0.9);
  assert.equal(calls[0][1].modelVersion, "v1");
});

test("investigation queue rejects mismatched or invalid predictions", async () => {
  const queue = { add: async () => { throw new Error("should not add"); } };
  await assert.rejects(enqueueInvestigation(queue, {
    packet,
    prediction: { packet_id: "another-packet", probability: 0.5, model_version: "v1" },
  }), /valid model prediction/);
});
