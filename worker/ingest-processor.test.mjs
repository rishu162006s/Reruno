import assert from "node:assert/strict";
import crypto from "node:crypto";
import Yazl from "yazl";
import { test } from "node:test";
import { createIngestProcessor } from "./ingest-processor.mjs";

async function makeJUnitArchive() {
  const zip = new Yazl.ZipFile();
  zip.addBuffer(Buffer.from(`<testsuite name="unit">
    <testcase classname="sample.Suite" name="passes" time="0.02"/>
    <testcase classname="sample.Suite" name="fails" time="0.1">
      <failure type="AssertionError" message="expected value">stack trace</failure>
    </testcase>
  </testsuite>`), "reports/junit.xml");
  zip.end();
  const chunks = [];
  for await (const chunk of zip.outputStream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

test("ingest worker downloads, parses, and persists JUnit XML without exposing the token", async () => {
  const { privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const logs = [];
  const cached = new Map();
  const savedRuns = [];
  const archive = await makeJUnitArchive();
  const processor = createIngestProcessor({
    appId: "123456",
    privateKey,
    redisClient: {
      async get(key) {
        return cached.get(key) ?? null;
      },
      async set(key, value) {
        cached.set(key, value);
        return "OK";
      },
    },
    reportStore: {
      async saveWorkflowRun(workflowRun) {
        savedRuns.push(workflowRun);
        return { workflowRunId: 1 };
      },
      async getTestHistoryForRun() { return []; },
      async saveSuspectDetections() { return 0; },
    },
    fetchImpl: async (input) => {
      const url = new URL(input);
      if (url.pathname === "/app/installations/456/access_tokens") {
        return new Response(JSON.stringify({
          token: "sensitive-installation-token",
          expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        }), { status: 201, headers: { "Content-Type": "application/json" } });
      }
      if (url.pathname === "/repos/owner/repo/actions/runs/789/artifacts") {
        return new Response(JSON.stringify({
          artifacts: [{ id: 56, name: "test-results", size_in_bytes: archive.length, expired: false }],
        }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.pathname === "/repos/owner/repo/actions/artifacts/56/zip") {
        return new Response(archive, {
          status: 200,
          headers: { "Content-Type": "application/zip" },
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    },
    logger: { info: (message) => logs.push(message), warn: (message) => logs.push(message) },
  });
  const metadata = {
    deliveryId: "delivery-123",
    installationId: 456,
    repository: { fullName: "owner/repo" },
    run: { id: 789 },
  };

  const result = await processor({ data: metadata });

  assert.equal(result.deliveryId, metadata.deliveryId);
  assert.equal(result.installationId, metadata.installationId);
  assert.equal(result.tokenCached, false);
  assert.equal(result.reportStatus, "available");
  assert.equal(result.junitReports, 1);
  assert.equal(result.suspectedTests, 0);
  assert.equal(JSON.stringify(result).includes("sensitive-installation-token"), false);
  assert.equal(JSON.stringify(logs).includes("sensitive-installation-token"), false);
  assert.equal(savedRuns.length, 1);
  assert.equal(savedRuns[0].reportStatus, "available");
  assert.equal(savedRuns[0].reports.length, 1);
  assert.deepEqual(savedRuns[0].reports[0].summary, {
    total: 2,
    passed: 1,
    failed: 1,
    skipped: 0,
    errors: 0,
    durationMs: 120,
  });
  assert.equal(JSON.stringify(logs).includes("owner/repo"), true);
});

test("ingest queues only cheap-detector suspects as ML packets with strictly prior history", async () => {
  const { privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const cached = new Map();
  const archive = await makeJUnitArchive();
  const currentStartedAt = new Date("2026-12-17T04:30:00.000Z");
  const historyRows = [
    {
      workflowRunRowId: 55,
      runId: "789",
      runAttempt: 1,
      commitSha: "a".repeat(40),
      branch: "main",
      startedAt: currentStartedAt,
      suiteName: "unit",
      className: "sample.Suite",
      testName: "fails",
      status: "failed",
      hasFailed: true,
      hasPassed: false,
      hasSkipped: false,
      durationMs: 100,
      failureSamples: [{ type: "AssertionError", message: "expected value", details: "" }],
    },
    {
      workflowRunRowId: 55,
      runId: "789",
      runAttempt: 1,
      commitSha: "a".repeat(40),
      branch: "main",
      startedAt: currentStartedAt,
      suiteName: "unit",
      className: "sample.Suite",
      testName: "passes",
      status: "passed",
      hasFailed: false,
      hasPassed: true,
      hasSkipped: false,
      durationMs: 20,
      failureSamples: [],
    },
    {
      workflowRunRowId: 54,
      runId: "788",
      runAttempt: 1,
      commitSha: "a".repeat(40),
      branch: "main",
      startedAt: new Date("2026-12-16T04:30:00.000Z"),
      suiteName: "unit",
      className: "sample.Suite",
      testName: "fails",
      status: "passed",
      hasFailed: false,
      hasPassed: true,
      hasSkipped: false,
      durationMs: 90,
      failureSamples: [],
    },
  ];
  const packets = [];
  const mlJobs = [];
  const processor = createIngestProcessor({
    appId: "123456",
    privateKey,
    redisClient: {
      async get(key) { return cached.get(key) ?? null; },
      async set(key, value) { cached.set(key, value); return "OK"; },
    },
    reportStore: {
      async saveWorkflowRun() { return { workflowRunId: 55 }; },
      async getTestHistoryForRun(runId, limit) {
        assert.equal(runId, 55);
        assert.equal(limit, 50);
        return historyRows;
      },
      async saveSuspectDetections() { return 1; },
    },
    mlScoreQueue: {
      async add(...args) { mlJobs.push(args); return { id: args[2].jobId }; },
    },
    packetBuilder: (...args) => {
      packets.push(args);
      return { packet_id: "d9428888-122b-5aa9-8c28-9a9e3b03b6d2" };
    },
    fetchImpl: async (input) => {
      const url = new URL(input);
      if (url.pathname === "/app/installations/456/access_tokens") {
        return new Response(JSON.stringify({
          token: "installation-token",
          expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        }), { status: 201 });
      }
      if (url.pathname.endsWith("/actions/runs/789/artifacts")) {
        return new Response(JSON.stringify({
          artifacts: [{ id: 56, name: "test-results", size_in_bytes: archive.length, expired: false }],
        }));
      }
      if (url.pathname.endsWith("/actions/artifacts/56/zip")) {
        return new Response(archive);
      }
      throw new Error(`Unexpected request: ${url}`);
    },
    logger: { info() {}, warn() {} },
  });

  const result = await processor({
    data: {
      deliveryId: "delivery-456",
      installationId: 456,
      repository: {
        id: 9001,
        fullName: "owner/repo",
        defaultBranch: "main",
      },
      run: {
        id: 789,
        attempt: 1,
        commitSha: "a".repeat(40),
        branch: "main",
      },
    },
  });

  assert.equal(result.suspectedTests, 1);
  assert.equal(result.packetsQueued, 1);
  assert.equal(packets.length, 1);
  assert.equal(packets[0][0].status, "failed");
  assert.equal(packets[0][0].started_at, currentStartedAt.toISOString());
  assert.equal(packets[0][1].length, 2);
  assert.equal(packets[0][2].length, 1);
  assert.ok(Date.parse(packets[0][2][0].started_at) < Date.parse(packets[0][0].started_at));
  assert.equal(packets[0][3].ci_retry_passed, null);
  assert.equal(packets[0][3].default_branch, "main");
  assert.equal(mlJobs[0][0], "score.suspect");
  assert.equal(mlJobs[0][1].packet.packet_id, "d9428888-122b-5aa9-8c28-9a9e3b03b6d2");
  assert.equal(mlJobs[0][1].installationId, 456);
});
