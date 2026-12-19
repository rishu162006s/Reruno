import "dotenv/config";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { MongoClient } from "mongodb";
import express from "express";
import { createClient } from "redis";
import { io as createSocketClient, type Socket } from "socket.io-client";
import supertest from "supertest";
import { test } from "node:test";
import { createExplanationEvidenceStore } from "./explanation-evidence.ts";
import { createSessionMiddleware } from "./app.mjs";
import { createGitHubIssueService } from "./github-issue.mjs";
import { createIssueSocketServer } from "./issue-socket.mjs";

const redisUrl = process.env.REDIS_URL;
const mongoUrl = process.env.MONGODB_URI;

const config = {
  clientId: "e2e-client",
  clientSecret: "e2e-client-secret",
  webhookSecret: "e2e-webhook-secret",
  sessionSecret: "e2e-session-secret-is-long-enough-for-express-sessions",
  publicUrl: "http://127.0.0.1:5173",
  callbackUrl: "http://127.0.0.1:5173/api/auth/github/callback",
  apiBase: "http://127.0.0.1",
  oauthBase: "https://github.test",
  appSlug: "reruno-e2e",
  nodeEnv: "test",
};

function responseJson(response: import("node:http").ServerResponse, status: number, value: unknown) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
}

function waitForIssueEvent(socket: Socket, status: string) {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const timeout = setTimeout(() => {
      socket.off("investigation:issue-status", onEvent);
      reject(new Error(`Timed out waiting for issue status '${status}'.`));
    }, 5000);
    const onEvent = (event: Record<string, unknown>) => {
      if (event.status !== status) return;
      clearTimeout(timeout);
      socket.off("investigation:issue-status", onEvent);
      resolve(event);
    };
    socket.on("investigation:issue-status", onEvent);
  });
}

test("full authenticated investigation flow creates one GitHub issue and streams status to its dashboard", {
  skip: !redisUrl || !mongoUrl,
}, async () => {
  const runId = randomUUID();
  const packetId = randomUUID();
  const testName = `timer callback ${runId}`;
  const repositoryFullName = "acme/e2e-service";
  const apiRequests: Array<{ method: string; path: string; authorization?: string; body?: Record<string, unknown> }> = [];
  const githubIssues: Array<{ number: number; html_url: string; title: string; body: string }> = [];

  const githubApi = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const text = Buffer.concat(chunks).toString("utf8");
    const body = text ? JSON.parse(text) as Record<string, unknown> : undefined;
    const path = new URL(request.url ?? "/", "http://localhost");
    apiRequests.push({
      method: request.method ?? "GET",
      path: path.pathname,
      authorization: request.headers.authorization,
      body,
    });

    if (request.method === "GET" && path.pathname === "/user") {
      return responseJson(response, 200, {
        id: 90210,
        login: "e2e-user",
        name: "E2E User",
        avatar_url: "https://avatars.example.test/90210",
        html_url: "https://github.test/e2e-user",
      });
    }
    if (request.method === "GET" && path.pathname === "/user/installations") {
      return responseJson(response, 200, {
        installations: [{ id: 711, account: { login: "acme", type: "Organization" } }],
      });
    }
    if (request.method === "GET" && path.pathname === "/user/installations/711/repositories") {
      return responseJson(response, 200, {
        repositories: [{ id: 812, full_name: repositoryFullName }],
      });
    }
    if (request.method === "GET" && path.pathname === "/repos/acme/e2e-service/issues") {
      return responseJson(response, 200, githubIssues);
    }
    if (request.method === "POST" && path.pathname === "/repos/acme/e2e-service/issues") {
      const issue = {
        number: githubIssues.length + 1,
        html_url: `https://github.test/${repositoryFullName}/issues/${githubIssues.length + 1}`,
        title: String(body?.title ?? ""),
        body: String(body?.body ?? ""),
      };
      githubIssues.push(issue);
      return responseJson(response, 201, issue);
    }
    return responseJson(response, 404, { message: "Not Found" });
  });

  const mongo = new MongoClient(mongoUrl!, { serverSelectionTimeoutMS: 5000 });
  const publisher = createClient({ url: redisUrl! });
  const subscriber = publisher.duplicate();
  let sockets: ReturnType<typeof createIssueSocketServer> | undefined;
  let dashboard: Socket | undefined;
  let appServer: ReturnType<typeof createServer> | undefined;
  let githubListening = false;
  const databaseName = `reruno_issue_e2e_${runId.replaceAll("-", "")}`;

  try {
    await mongo.connect();
    await Promise.all([publisher.connect(), subscriber.connect()]);
    await new Promise<void>((resolve) => githubApi.listen(0, "127.0.0.1", resolve));
    githubListening = true;
    const githubAddress = githubApi.address();
    assert.ok(githubAddress && typeof githubAddress !== "string");
    const apiBase = `http://127.0.0.1:${githubAddress.port}`;
    config.apiBase = apiBase;

    const evidenceStore = createExplanationEvidenceStore(mongo.db(databaseName));
    await evidenceStore.ensureIndexes();
    const context = {
      evidenceId: "source-e2e",
      filePath: "tests/retry.test.js",
      line: 14,
      column: 3,
      startLine: 4,
      endLine: 24,
      source: "await waitFor(callback);\nexpect(callback).toHaveBeenCalled();",
    };
    await evidenceStore.recordExecution({
      packetId,
      executionId: `${runId}-1`,
      attemptNumber: 1,
      repositoryFullName,
      commitSha: "a".repeat(40),
      testName,
      stage: "perturbation",
      status: "failed",
      durationMs: 25,
      killedByLimit: false,
      reproducedOriginalFailure: true,
      perturbationArm: "timer_delay",
      testCommand: "npm test -- --runInBand",
      outputExcerpt: "AssertionError: callback was not called before timeout",
      failureEvidence: {
        signatureHash: "callback-timeout-signature",
        type: "AssertionError",
        message: "callback was not called before timeout",
        stackTrace: `at retry (${context.filePath}:${context.line}:3)`,
      },
      sourceContexts: [context],
      environment: { nodeVersion: "v20.0.0", TZ: "UTC" },
    });
    await evidenceStore.recordExecution({
      packetId,
      executionId: `${runId}-2`,
      attemptNumber: 2,
      repositoryFullName,
      commitSha: "a".repeat(40),
      testName,
      stage: "baseline",
      status: "passed",
      durationMs: 22,
      killedByLimit: false,
      reproducedOriginalFailure: false,
      perturbationArm: null,
      testCommand: "npm test -- --runInBand",
      outputExcerpt: "1 test passed",
      failureEvidence: null,
      sourceContexts: [context],
      environment: { nodeVersion: "v20.0.0", TZ: "UTC" },
    });

    const campaign = {
      packetId,
      testName,
      outcome: "flaky",
      outcomeReason: "mixed_matching_failures_and_passes",
      confidence: "confirmed",
      suspectedCause: null,
      confirmedCause: "timer_delay",
      validRuns: 2,
      passedRuns: 1,
      reproducedRuns: 1,
      runId: "445566",
      runUrl: "https://github.test/acme/e2e-service/actions/runs/445566",
      commitSha: "a".repeat(40),
      failureClusters: [{
        signatureHash: "callback-timeout-signature",
        type: "AssertionError",
        message: "callback was not called before timeout",
        stackTrace: `at retry (${context.filePath}:${context.line}:3)`,
        occurrences: 1,
      }],
    };
    const sessionMiddleware = createSessionMiddleware({ config });
    const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.origin === config.oauthBase && url.pathname === "/login/oauth/access_token") {
        return new Response(JSON.stringify({
          access_token: "e2e-user-token",
          token_type: "bearer",
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return fetch(input, init);
    };
    const app = (await import("./app.mjs")).createApp({
      config,
      fetchImpl,
      sessionMiddleware,
      reportStore: {
        async listWorkflowReports() { return []; },
        async getXmlReport() { return null; },
      },
      onWorkflowRun: async () => {},
      rerunStore: {
        async listCampaignReports({ repositoryFullName: requestedRepo, installationIds }: {
          repositoryFullName: string;
          installationIds: number[];
        }) {
          return requestedRepo === repositoryFullName && installationIds.includes(711) ? [campaign] : [];
        },
      },
      explanationStore: evidenceStore,
      explain: async ({ evidence, evidenceIds, confidence }: {
        evidence: { failureClusters?: Array<{ message: string }> };
        evidenceIds: string[];
        confidence: "confirmed" | "suspected";
      }) => {
        assert.match(evidence.failureClusters?.[0]?.message ?? "", /callback was not called/);
        assert.ok(evidenceIds.includes("stack-1"));
        return {
          causeCategory: "timing",
          explanation: "The timer perturbation reproduces the callback timeout while the baseline passes.",
          evidenceCited: ["stack-1", "run-1", "run-2"],
          suggestedFix: "Wait for the callback condition instead of relying on a fixed timeout.",
          confidence,
        };
      },
      createInvestigationIssue: createGitHubIssueService({ redisClient: publisher, apiBase }),
    });

    appServer = createServer(app);
    await new Promise<void>((resolve) => appServer!.listen(0, "127.0.0.1", resolve));
    const appAddress = appServer.address();
    assert.ok(appAddress && typeof appAddress !== "string");
    const appUrl = `http://127.0.0.1:${appAddress.port}`;
    sockets = createIssueSocketServer({ httpServer: appServer, sessionMiddleware, redisSubscriber: subscriber });
    await sockets.ready;

    const user = supertest.agent(appUrl);
    const authorization = await user.get("/api/auth/github").expect(302);
    const state = new URL(authorization.headers.location).searchParams.get("state");
    const callback = await user.get("/api/auth/github/callback")
      .query({ code: "e2e-code", state })
      .expect(302);
    const sessionCookie = callback.headers["set-cookie"]?.[0]?.split(";")[0];
    assert.ok(sessionCookie);

    dashboard = createSocketClient(appUrl, {
      path: "/socket.io",
      extraHeaders: { Cookie: sessionCookie },
      reconnection: false,
      timeout: 5000,
    });
    await new Promise<void>((resolve, reject) => {
      dashboard!.once("connect", resolve);
      dashboard!.once("connect_error", reject);
    });

    const diagnosis = await user.post(`/api/repositories/acme/e2e-service/investigations/${packetId}/explanation`)
      .send({})
      .expect(200);
    assert.equal(diagnosis.body.explanation.causeCategory, "timing");
    assert.equal(diagnosis.body.source, "gemini");
    assert.ok(diagnosis.body.explanation.evidenceCited.includes("stack-1"));

    const createdEvent = waitForIssueEvent(dashboard, "created");
    const created = await user.post(`/api/repositories/acme/e2e-service/investigations/${packetId}/issue`)
      .send({})
      .expect(201);
    const event = await createdEvent;
    assert.equal(created.body.status, "created");
    assert.equal(event.issueHash, created.body.issueHash);
    assert.equal(event.issueNumber, created.body.issueNumber);
    assert.equal(event.userId, 90210);

    const existingEvent = waitForIssueEvent(dashboard, "existing");
    const duplicate = await user.post(`/api/repositories/acme/e2e-service/investigations/${packetId}/issue`)
      .send({})
      .expect(200);
    const duplicateEvent = await existingEvent;
    assert.equal(duplicate.body.status, "existing");
    assert.equal(duplicate.body.issueNumber, created.body.issueNumber);
    assert.equal(duplicateEvent.status, "existing");

    assert.equal(githubIssues.length, 1, "Hash deduplication must prevent a second GitHub issue.");
    assert.equal(apiRequests.filter((request) => request.method === "POST" && request.path.endsWith("/issues")).length, 1);
    assert.equal(
      apiRequests.find((request) => request.method === "POST" && request.path.endsWith("/issues"))?.authorization,
      "token e2e-user-token",
      "Octokit must send the authenticated dashboard user's session token.",
    );
    assert.match(githubIssues[0].body, /The timer perturbation reproduces/);
    assert.match(githubIssues[0].body, /Wait for the callback condition/);
    assert.match(githubIssues[0].body, /2 valid reruns: 1 passed, 1 matching failures/);
  } finally {
    dashboard?.disconnect();
    if (sockets) await new Promise<void>((resolve) => sockets!.io.close(resolve));
    else if (appServer?.listening) await new Promise<void>((resolve) => appServer!.close(() => resolve()));
    if (githubListening) await new Promise<void>((resolve) => githubApi.close(() => resolve()));
    await mongo.db(databaseName).dropDatabase().catch(() => {});
    await mongo.close().catch(() => {});
    await Promise.all([
      publisher.isOpen ? publisher.quit() : Promise.resolve(),
      subscriber.isOpen ? subscriber.quit() : Promise.resolve(),
    ]);
  }
});
