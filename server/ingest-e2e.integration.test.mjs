import assert from "node:assert/strict";
import crypto from "node:crypto";
import pg from "pg";
import { test } from "node:test";
import { Queue, Worker } from "bullmq";
import IORedis from "ioredis";
import { createClient } from "redis";
import supertest from "supertest";
import Yazl from "yazl";
import { createApp } from "./app.mjs";
import { enqueueWorkflowRun } from "./ingest-queue.mjs";
import { createReportStore, initializeReportSchema } from "./report-store.mjs";
import { createIngestProcessor } from "../worker/ingest-processor.mjs";

const redisUrl = process.env.REDIS_URL;
const databaseUrl = process.env.DATABASE_URL;

async function makeJUnitArchive(xmlContent) {
  const zip = new Yazl.ZipFile();
  zip.addBuffer(Buffer.from(xmlContent), "reports/junit.xml");
  zip.addBuffer(Buffer.from("<coverage/>"), "coverage/coverage.xml");
  zip.end();
  const chunks = [];
  for await (const chunk of zip.outputStream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function waitForWorkerResult(worker) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timeout);
      worker.off("completed", onCompleted);
      worker.off("failed", onFailed);
      worker.off("error", onError);
    };
    const onCompleted = (job, result) => {
      cleanup();
      resolve({ job, result });
    };
    const onFailed = (_job, error) => {
      cleanup();
      reject(error);
    };
    const onError = (error) => {
      cleanup();
      reject(error);
    };
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error("Timed out waiting for the ingest worker."));
    }, 20_000);
    worker.once("completed", onCompleted);
    worker.once("failed", onFailed);
    worker.once("error", onError);
  });
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("completed workflow attempts are screened for suspects and persisted with downloadable JUnit XML", {
  skip: !redisUrl || !databaseUrl,
  timeout: 45_000,
}, async () => {
  const uniqueId = crypto.randomUUID();
  const idBase = Number(BigInt(`0x${crypto.randomBytes(6).toString("hex")}`)) + 100_000;
  const installationId = idBase;
  const repositoryId = idBase + 1;
  const runId = idBase + 2;
  const appId = "987654321";
  const repositoryFullName = `reruno-e2e-${uniqueId}/fixture`;
  const webhookSecret = "test-webhook-secret";
  const installationToken = `test-installation-token-${uniqueId}`;
  const queueName = `reruno-ingest-e2e-${process.pid}-${uniqueId}`;
  const apiBase = "https://api.github.test";
  const { privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const failedXml = `<testsuite name="integration">
    <testcase classname="sample.Suite" name="intermittent test" time="0.1">
      <failure type="AssertionError" message="expected value">stack trace</failure>
    </testcase>
  </testsuite>`;
  const passedXml = `<testsuite name="integration">
    <testcase classname="sample.Suite" name="intermittent test" time="0.1"/>
  </testsuite>`;
  const archives = new Map([
    [1, await makeJUnitArchive(failedXml)],
    [2, await makeJUnitArchive(passedXml)],
  ]);
  let activeAttempt = 1;
  const apiRequests = [];
  const fetchImpl = async (input, options = {}) => {
    const url = new URL(input);
    apiRequests.push({ url, options });

    if (url.pathname === `/app/installations/${installationId}/access_tokens`) {
      assert.equal(options.method, "POST");
      assert.match(options.headers.Authorization, /^Bearer [A-Za-z0-9._-]+$/);
      return jsonResponse({
        token: installationToken,
        expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      }, 201);
    }

    assert.equal(options.headers.Authorization, `Bearer ${installationToken}`);
    if (url.pathname === `/repos/${repositoryFullName.split("/")[0]}/fixture/actions/runs/${runId}/artifacts`) {
      return jsonResponse({
        artifacts: [{
          id: idBase + 3 + activeAttempt,
          name: "junit-report",
          size_in_bytes: archives.get(activeAttempt).length,
          expired: false,
        }],
      });
    }
    if (url.pathname === `/repos/${repositoryFullName.split("/")[0]}/fixture/actions/artifacts/${idBase + 3 + activeAttempt}/zip`) {
      return new Response(archives.get(activeAttempt), {
        status: 200,
        headers: { "Content-Type": "application/zip" },
      });
    }
    throw new Error(`Unexpected mocked GitHub request: ${url}`);
  };

  const databasePool = new pg.Pool({
    connectionString: databaseUrl,
    connectionTimeoutMillis: 5_000,
  });
  const reportStore = createReportStore(databasePool);
  const queueConnection = new IORedis(redisUrl, {
    maxRetriesPerRequest: null,
    connectTimeout: 5_000,
  });
  const workerConnection = new IORedis(redisUrl, {
    maxRetriesPerRequest: null,
    connectTimeout: 5_000,
  });
  const tokenCache = createClient({ url: redisUrl, socket: { connectTimeout: 5_000 } });
  const queue = new Queue(queueName, { connection: queueConnection });
  let worker;
  let schemaReady = false;

  try {
    await Promise.all([
      queueConnection.ping(),
      workerConnection.ping(),
      tokenCache.connect(),
    ]);
    await initializeReportSchema(databasePool);
    schemaReady = true;

    const app = createApp({
      config: {
        clientId: "test-client",
        clientSecret: "test-client-secret",
        webhookSecret,
        sessionSecret: "test-session-secret-that-is-long-enough",
        publicUrl: "http://localhost:5173",
        callbackUrl: "http://localhost:5173/api/auth/github/callback",
        apiBase,
        oauthBase: "https://github.test",
        nodeEnv: "test",
      },
      fetchImpl,
      reportStore,
      onWorkflowRun: (metadata) => enqueueWorkflowRun(queue, metadata),
    });

    worker = new Worker(queueName, createIngestProcessor({
      appId,
      privateKey,
      redisClient: tokenCache,
      reportStore,
      fetchImpl,
      apiBase,
      logger: { info() {}, warn() {} },
    }), {
      connection: workerConnection,
      concurrency: 1,
    });

    await worker.waitUntilReady();

    async function sendAttempt(attempt, conclusion) {
      activeAttempt = attempt;
      const deliveryId = `ingest-e2e-${uniqueId}-${attempt}`;
      const startedAt = new Date(Date.now() - 60_000).toISOString();
      const completedAt = new Date(Date.now() + attempt * 1_000).toISOString();
      const payload = {
        action: "completed",
        installation: { id: installationId },
        repository: {
          id: repositoryId,
          name: "fixture",
          full_name: repositoryFullName,
          private: true,
          owner: { login: repositoryFullName.split("/")[0] },
        },
        workflow_run: {
          id: runId,
          workflow_id: runId + 1,
          name: "CI integration",
          run_number: 1,
          run_attempt: attempt,
          event: "push",
          status: "completed",
          conclusion,
          head_branch: "e2e-test",
          head_sha: "b".repeat(40),
          html_url: `https://github.com/${repositoryFullName}/actions/runs/${runId}`,
          created_at: startedAt,
          updated_at: completedAt,
        },
      };
      const rawBody = JSON.stringify(payload);
      const signature = `sha256=${crypto.createHmac("sha256", webhookSecret).update(rawBody).digest("hex")}`;
      const completed = waitForWorkerResult(worker);
      const response = await supertest(app)
        .post("/api/github/webhook")
        .set("Content-Type", "application/json")
        .set("X-GitHub-Event", "workflow_run")
        .set("X-GitHub-Delivery", deliveryId)
        .set("X-Hub-Signature-256", signature)
        .send(rawBody)
        .expect(200);
      assert.deepEqual(response.body, { accepted: true, deliveryId });
      const workerCompletion = await completed;
      assert.equal(workerCompletion.job.id, deliveryId);
      assert.equal(workerCompletion.result.reportStatus, "available");
      assert.equal(workerCompletion.result.junitReports, 1);
      return workerCompletion.result;
    }

    const firstResult = await sendAttempt(1, "failure");
    const secondResult = await sendAttempt(2, "success");
    assert.equal(firstResult.suspectedTests, 0);
    assert.equal(secondResult.suspectedTests, 1);
    assert.equal(apiRequests.length, 5);

    const runs = await reportStore.listWorkflowReports({
      repositoryFullName,
      installationIds: [installationId],
    });
    assert.equal(runs.length, 2);
    assert.equal(runs[0].runId, String(runId));
    assert.equal(runs[0].workflowName, "CI integration");
    assert.equal(runs[0].branch, "e2e-test");
    assert.equal(runs[0].runAttempt, 2);
    assert.equal(runs[0].conclusion, "success");
    assert.equal(runs[0].testsTotal, 1);
    assert.equal(runs[0].testsPassed, 1);
    assert.equal(runs[0].testsFailed, 0);
    assert.equal(runs[0].suspectedTests.length, 1);
    assert.equal(runs[0].suspectedTests[0].testName, "intermittent test");
    assert.equal(runs[0].suspectedTests[0].score, 100);
    assert.deepEqual(
      runs[0].suspectedTests[0].evidence.signals.map((signal) => signal.code),
      ["same_commit_pass_fail", "failed_then_passed_rerun"],
    );

    const downloaded = await reportStore.getXmlReport({
      repositoryFullName,
      installationIds: [installationId],
      runId: String(runId),
      reportId: runs[1].reports[0].id,
    });
    assert.equal(downloaded.fileName, "reports/junit.xml");
    assert.equal(downloaded.xmlContent, failedXml);
  } finally {
    if (worker) await worker.close();
    await queue.obliterate({ force: true });
    await queue.close();
    if (tokenCache.isOpen) await tokenCache.quit();
    await queueConnection.quit();
    await workerConnection.quit();
    if (schemaReady) {
      await databasePool.query(
        "DELETE FROM workflow_runs WHERE repository_full_name = $1 AND github_run_id = $2",
        [repositoryFullName, String(runId)],
      );
    }
    await databasePool.end();
  }
});
