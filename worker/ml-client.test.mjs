import assert from "node:assert/strict";
import { test } from "node:test";
import { requestFlakyPrediction } from "./ml-client.mjs";

const packet = {
  packet_id: "d9428888-122b-5aa9-8c28-9a9e3b03b6d2",
  feature_version: 1,
  features: {},
};

test("ML client posts the packet with API key and validates prediction response", async () => {
  let request;
  const prediction = {
    packet_id: packet.packet_id,
    probability: 0.72,
    model_version: "xgb-v1",
  };
  const result = await requestFlakyPrediction({
    packet,
    apiKey: "a".repeat(40),
    fetchImpl: async (url, options) => {
      request = { url: String(url), options };
      return new Response(JSON.stringify(prediction), { status: 200 });
    },
  });

  assert.deepEqual(result, prediction);
  assert.equal(request.url, "https://flaky-test-api.onrender.com/predict");
  assert.equal(request.options.method, "POST");
  assert.equal(request.options.headers["X-API-Key"], "a".repeat(40));
  assert.deepEqual(JSON.parse(request.options.body), packet);
  assert.equal(request.options.signal.aborted, false);
});

test("ML client rejects non-HTTPS production URLs before making a request", async () => {
  let called = false;
  await assert.rejects(requestFlakyPrediction({
    packet,
    apiUrl: "http://example.com",
    apiKey: "a".repeat(40),
    fetchImpl: async () => {
      called = true;
      return new Response();
    },
  }), /must use HTTPS/);
  assert.equal(called, false);
});

test("ML client reports API errors without exposing response bodies", async () => {
  await assert.rejects(requestFlakyPrediction({
    packet,
    apiKey: "a".repeat(40),
    fetchImpl: async () => new Response("sensitive upstream details", { status: 503 }),
  }), /HTTP 503/);
});

test("ML client rejects mismatched packet IDs and malformed probabilities", async () => {
  await assert.rejects(requestFlakyPrediction({
    packet,
    apiKey: "a".repeat(40),
    fetchImpl: async () => new Response(JSON.stringify({
      packet_id: "d9428888-122b-5aa9-8c28-9a9e3b03b6d3",
      probability: 0.5,
      model_version: "v1",
    })),
  }), /does not match/);
  await assert.rejects(requestFlakyPrediction({
    packet,
    apiKey: "a".repeat(40),
    fetchImpl: async () => new Response(JSON.stringify({
      packet_id: packet.packet_id,
      probability: 2,
      model_version: "v1",
    })),
  }));
});
