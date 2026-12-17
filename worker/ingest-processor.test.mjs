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
