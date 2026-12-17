import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";
import { Queue } from "bullmq";
import IORedis from "ioredis";
import supertest from "supertest";
import { createApp } from "./app.mjs";
import { enqueueWorkflowRun } from "./ingest-queue.mjs";

const redisUrl = process.env.REDIS_URL;
const config = {
  clientId: "test-client",
  clientSecret: "test-secret",
  webhookSecret: "test-webhook-secret",
  sessionSecret: "test-session-secret-that-is-long-enough",
  publicUrl: "http://localhost:5173",
  callbackUrl: "http://localhost:5173/api/auth/github/callback",
  nodeEnv: "test",
};

test("verified workflow webhooks are acknowledged only after BullMQ enqueue and delivery IDs deduplicate", {
  skip: !redisUrl,
}, async () => {
  const queueName = `reruno-webhook-test-${process.pid}-${crypto.randomUUID()}`;
  const connection = new IORedis(redisUrl, { maxRetriesPerRequest: null });
  const queue = new Queue(queueName, { connection });

  try {
    await connection.ping();
    const app = createApp({
      config,
      reportStore: {
        async listWorkflowReports() { return []; },
        async getXmlReport() { return null; },
      },
      onWorkflowRun: (metadata) => enqueueWorkflowRun(queue, metadata),
    });
    const payload = {
      action: "completed",
      installation: { id: 7001 },
      repository: {
        id: 9001,
        name: "Reruno",
        full_name: "rishu162006s/Reruno",
        owner: { login: "rishu162006s" },
      },
      workflow_run: {
        id: 8001,
        status: "completed",
        conclusion: "success",
        head_sha: "a".repeat(40),
      },
    };
    const rawBody = JSON.stringify(payload);
    const signature = `sha256=${crypto.createHmac("sha256", config.webhookSecret).update(rawBody).digest("hex")}`;
    const deliveryId = "integration-delivery-8001";

    async function sendWebhook() {
      return supertest(app)
        .post("/api/github/webhook")
        .set("Content-Type", "application/json")
        .set("X-GitHub-Event", "workflow_run")
        .set("X-GitHub-Delivery", deliveryId)
        .set("X-Hub-Signature-256", signature)
        .send(rawBody)
        .expect(200);
    }

    const firstResponse = await sendWebhook();
    assert.deepEqual(firstResponse.body, { accepted: true, deliveryId });
    const secondResponse = await sendWebhook();
    assert.deepEqual(secondResponse.body, { accepted: true, deliveryId });

    const waitingJobs = await queue.getWaiting();
    assert.equal(waitingJobs.length, 1);
    assert.equal(waitingJobs[0].id, deliveryId);
    assert.equal(waitingJobs[0].data.installationId, 7001);
    assert.equal(waitingJobs[0].data.run.commitSha, payload.workflow_run.head_sha);
  } finally {
    await queue.obliterate({ force: true });
    await queue.close();
    await connection.quit();
  }
});
