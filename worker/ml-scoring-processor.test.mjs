import assert from "node:assert/strict";
import { test } from "node:test";
import { createMlScoringProcessor } from "./ml-scoring-processor.mjs";

function makeQuotaStore() {
  const jobs = [];
  return {
    jobs,
    async reserveOrWait({ packet, prediction }) {
      jobs.push({
        packetId: packet.packet_id,
        packet,
        prediction,
      });
      return { status: "queued", duplicate: false };
    },
    async promoteWaiting() { return 0; },
    async getUndispatched() { return jobs; },
    async markDispatched() {},
  };
}

test("scoring worker calls the model and forwards prediction to ranked investigation queue", async () => {
  const packet = {
    packet_id: "d9428888-122b-5aa9-8c28-9a9e3b03b6d2",
    feature_version: 1,
  };
  const calls = [];
  const logs = [];
  const quotaStore = makeQuotaStore();
  const processor = createMlScoringProcessor({
    quotaStore,
    investigationQueue: {
      async add(...args) {
        calls.push(args);
        return { id: args[2].jobId, opts: args[2] };
      },
    },
    apiKey: "a".repeat(40),
    fetchImpl: async (_url, options) => {
      assert.equal(JSON.parse(options.body).packet_id, packet.packet_id);
      return new Response(JSON.stringify({
        packet_id: packet.packet_id,
        probability: 0.8,
        model_version: "xgb-v1",
      }));
    },
    logger: { info: (message) => logs.push(message) },
  });

  const result = await processor({ data: { packet, installationId: 7 } });

  assert.equal(result.probability, 0.8);
  assert.equal(result.modelVersion, "xgb-v1");
  assert.equal(calls[0][0], "investigate.suspect");
  assert.equal(calls[0][1].probability, 0.8);
  assert.equal(calls[0][2].priority, 201);
  assert.equal(JSON.stringify(logs).includes("a".repeat(40)), false);
});

test("model failures fail scoring jobs for BullMQ retry without adding an investigation", async () => {
  let investigations = 0;
  const processor = createMlScoringProcessor({
    investigationQueue: {
      async add() {
        investigations += 1;
      },
    },
    quotaStore: makeQuotaStore(),
    apiKey: "a".repeat(40),
    fetchImpl: async () => new Response("unavailable", { status: 503 }),
    logger: { info() {} },
  });

  await assert.rejects(processor({
    data: {
      packet: { packet_id: "d9428888-122b-5aa9-8c28-9a9e3b03b6d2" },
      installationId: 7,
    },
  }), /HTTP 503/);
  assert.equal(investigations, 0);
});
