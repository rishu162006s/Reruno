import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";
import supertest from "supertest";
import { createApp } from "./app.mjs";

const config = {
  clientId: "test-client",
  clientSecret: "test-secret",
  webhookSecret: "test-webhook-secret",
  sessionSecret: "test-session-secret-that-is-long-enough",
  publicUrl: "http://localhost:5173",
  callbackUrl: "http://localhost:5173/api/auth/github/callback",
  apiBase: "https://api.github.test",
  oauthBase: "https://github.test",
  appSlug: "reruno-test",
  nodeEnv: "test",
};

const emptyReportStore = {
  async listWorkflowReports() { return []; },
  async getXmlReport() { return null; },
};

const workflowPayload = {
  action: "completed",
  installation: { id: 7001 },
  repository: {
    id: 9001,
    name: "Reruno",
    full_name: "rishu162006s/Reruno",
    private: true,
    default_branch: "main",
    owner: { login: "rishu162006s" },
  },
  workflow_run: {
    id: 8001,
    workflow_id: 8002,
    name: "CI",
    run_number: 14,
    run_attempt: 1,
    event: "push",
    status: "completed",
    conclusion: "success",
    head_branch: "main",
    head_sha: "a".repeat(40),
    html_url: "https://github.com/rishu162006s/Reruno/actions/runs/8001",
    created_at: "2026-12-17T04:30:00Z",
    updated_at: "2026-12-17T04:31:00Z",
  },
};

function signWebhook(body, secret = config.webhookSecret) {
  return `sha256=${crypto.createHmac("sha256", secret).update(body).digest("hex")}`;
}

function makeApp(options = {}) {
  return createApp({
    config,
    reportStore: emptyReportStore,
    onWorkflowRun: async () => {},
    ...options,
  });
}

function webhookRequest(app, { body = workflowPayload, event = "workflow_run", signature, deliveryId = "delivery-8001" } = {}) {
  const rawBody = typeof body === "string" ? body : JSON.stringify(body);
  return supertest(app)
    .post("/api/github/webhook")
    .set("Content-Type", "application/json")
    .set("X-GitHub-Event", event)
    .set("X-GitHub-Delivery", deliveryId)
    .set("X-Hub-Signature-256", signature ?? signWebhook(rawBody))
    .send(rawBody);
}

function jsonResponse(body, options = {}) {
  return new Response(JSON.stringify(body), {
    status: options.status ?? 200,
    headers: {
      "Content-Type": "application/json",
      ...(options.headers ?? {}),
    },
  });
}

function binaryParser(response, callback) {
  response.setEncoding("binary");
  let data = "";
  response.on("data", (chunk) => { data += chunk; });
  response.on("end", () => callback(null, Buffer.from(data, "binary")));
}

function makeFetch() {
  const requests = [];
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(input);
    requests.push({ url, init });
    if (url.hostname === "github.test" && url.pathname === "/login/oauth/access_token") {
      return jsonResponse({ access_token: "server-only-token", token_type: "bearer" });
    }
    if (url.pathname === "/user") {
      assert.equal(init.headers.Authorization, "Bearer server-only-token");
      return jsonResponse({
        id: 33,
        login: "rishu162006s",
        name: "Rishu",
        avatar_url: "https://avatars.github.test/33",
        html_url: "https://github.test/rishu162006s",
      });
    }
    if (url.pathname === "/user/installations" && url.searchParams.get("page") === "2") {
      return jsonResponse({
        installations: [{ id: 8, account: { login: "acme", type: "Organization" } }],
      });
    }
    if (url.pathname === "/user/installations") {
      return jsonResponse({
        installations: [{ id: 7, account: { login: "rishu162006s", type: "User" } }],
      }, {
        headers: { Link: '<https://api.github.test/user/installations?per_page=100&page=2>; rel="next"' },
      });
    }
    if (url.pathname === "/user/installations/7/repositories" && url.searchParams.get("page") === "2") {
      return jsonResponse({
        repositories: [{
          id: 92,
          name: "reruno-dashboard",
          full_name: "rishu162006s/reruno-dashboard",
          owner: { login: "rishu162006s" },
          private: false,
          html_url: "https://github.test/rishu162006s/reruno-dashboard",
          default_branch: "main",
          language: "TypeScript",
        }],
      });
    }
    if (url.pathname === "/user/installations/7/repositories") {
      return jsonResponse({
        repositories: [{
          id: 91,
          name: "reruno",
          full_name: "rishu162006s/reruno",
          owner: { login: "rishu162006s" },
          private: true,
          html_url: "https://github.test/rishu162006s/reruno",
          default_branch: "main",
          language: "TypeScript",
        }],
      }, {
        headers: { Link: '<https://api.github.test/user/installations/7/repositories?per_page=100&page=2>; rel="next"' },
      });
    }
    if (url.pathname === "/user/installations/8/repositories") {
      return jsonResponse({
        repositories: [{
          id: 93,
          name: "service",
          full_name: "acme/service",
          owner: { login: "acme" },
          private: true,
          html_url: "https://github.test/acme/service",
          default_branch: "develop",
          language: "Java",
        }],
      });
    }
    if (url.pathname === "/repos/rishu162006s/reruno/actions/runs") {
      return jsonResponse({
        workflow_runs: [{
          id: 12,
          name: "CI",
          head_branch: "main",
          head_sha: "abcdef123456",
          status: "completed",
          conclusion: "success",
          created_at: "2026-12-16T10:00:00Z",
          updated_at: "2026-12-16T10:01:00Z",
          html_url: "https://github.test/rishu162006s/reruno/actions/runs/12",
          run_number: 4,
        }],
      });
    }
    if (url.pathname === "/repos/rishu162006s/reruno/actions/runs/12/artifacts") {
      return jsonResponse({
        artifacts: [{ id: 19, name: "junit-results", size_in_bytes: 4096, expired: false, created_at: "2026-12-16T10:01:00Z" }],
      });
    }
    if (url.pathname === "/repos/rishu162006s/reruno/actions/artifacts/19/zip") {
      return new Response(Buffer.from("test zip artifact"), {
        status: 200,
        headers: { "Content-Type": "application/zip" },
      });
    }
    throw new Error(`Unexpected GitHub request: ${url}`);
  };
  return { fetchImpl, requests };
}

test("OAuth sign-in exposes repositories, quota status, Actions, and report artifact downloads", async () => {
  const { fetchImpl, requests } = makeFetch();
  const quotaStore = {
    async getStatus(installationId) {
      return {
        installationId,
        capacity: 50,
        availableTokens: installationId === 8 ? 12 : 49,
        waitingJobs: installationId === 8 ? 3 : 0,
        nextRefillAt: "2026-01-01T02:00:00.000Z",
      };
    },
  };
  const agent = supertest.agent(makeApp({ fetchImpl, quotaStore }));

  const initialStatus = await agent.get("/api/auth/status").expect(200);
  assert.equal(initialStatus.body.authenticated, false);

  const authorize = await agent.get("/api/auth/github").expect(302);
  const authorizeUrl = new URL(authorize.headers.location);
  assert.equal(authorizeUrl.origin, "https://github.test");
  assert.equal(authorizeUrl.pathname, "/login/oauth/authorize");
  assert.equal(authorizeUrl.searchParams.get("client_id"), config.clientId);
  assert.equal(authorizeUrl.searchParams.get("redirect_uri"), config.callbackUrl);
  assert.match(authorizeUrl.searchParams.get("state"), /^[a-f0-9]{64}$/);

  await agent.get("/api/auth/github/callback")
    .query({ code: "mock-code", state: authorizeUrl.searchParams.get("state") })
    .expect(302)
    .expect("Location", config.publicUrl);

  const authenticatedStatus = await agent.get("/api/auth/status").expect(200);
  assert.equal(authenticatedStatus.body.user.login, "rishu162006s");
  assert.equal(authenticatedStatus.body.appSlug, "reruno-test");
  assert.equal(JSON.stringify(authenticatedStatus.body).includes("server-only-token"), false);

  const repositories = await agent.get("/api/repositories").expect(200);
  assert.equal(repositories.body.repositories.length, 3);
  assert.equal(repositories.body.repositories[0].fullName, "acme/service");
  const personalRepo = repositories.body.repositories.find((repo) => repo.fullName === "rishu162006s/reruno");
  assert.equal(personalRepo.installationId, 7);
  assert.equal(personalRepo.installationAccount, "rishu162006s");
  assert.equal(repositories.body.repositories[2].fullName, "rishu162006s/reruno-dashboard");

  const quotas = await agent.get("/api/quotas").expect(200);
  assert.deepEqual(quotas.body.quotas.map((quota) => [
    quota.installationId,
    quota.account,
    quota.availableTokens,
    quota.waitingJobs,
  ]), [
    [7, "rishu162006s", 49, 0],
    [8, "acme", 12, 3],
  ]);

  const runs = await agent.get("/api/repositories/rishu162006s/reruno/actions").expect(200);
  assert.equal(runs.body.runs[0].conclusion, "success");

  const artifacts = await agent.get("/api/repositories/rishu162006s/reruno/runs/12/artifacts").expect(200);
  assert.equal(artifacts.body.artifacts[0].name, "junit-results");

  const download = await agent.get("/api/repositories/rishu162006s/reruno/runs/12/artifacts/19/download")
    .buffer(true)
    .parse(binaryParser)
    .expect(200);
  assert.equal(download.headers["content-type"], "application/zip");
  assert.match(download.headers["content-disposition"], /junit-results\.zip/);
  assert.equal(download.body.toString(), "test zip artifact");

  await agent.post("/api/auth/logout").expect(204);
  await agent.get("/api/repositories").expect(401);
  await agent.get("/api/quotas").expect(401);
  assert.ok(requests.some(({ url }) => url.pathname === "/login/oauth/access_token"));
});

test("OAuth rejects missing or mismatched state without exchanging the code", async () => {
  let tokenExchangeCalled = false;
  const fetchImpl = async (input) => {
    const url = new URL(input);
    if (url.pathname === "/login/oauth/access_token") tokenExchangeCalled = true;
    throw new Error(`Unexpected request: ${url}`);
  };
  const agent = supertest.agent(makeApp({ fetchImpl }));
  await agent.get("/api/auth/github").expect(302);

  const response = await agent.get("/api/auth/github/callback")
    .query({ code: "mock-code", state: "not-the-session-state" })
    .expect(302);
  assert.equal(new URL(response.headers.location).searchParams.get("authError"), "invalid_oauth_state");
  assert.equal(tokenExchangeCalled, false);
  await agent.get("/api/repositories").expect(401);
});

test("GitHub setup callback validates installation IDs and continues through OAuth", async () => {
  const { fetchImpl } = makeFetch();
  const agent = supertest.agent(makeApp({ fetchImpl }));
  await agent.get("/api/github/setup").query({ installation_id: "7", setup_action: "install" }).expect(302).expect("Location", "/api/auth/github");
  const authorize = await agent.get("/api/auth/github").expect(302);
  const authorizeUrl = new URL(authorize.headers.location);
  await agent.get("/api/auth/github/callback")
    .query({ code: "mock-code", state: authorizeUrl.searchParams.get("state") })
    .expect(302);
  const repositories = await agent.get("/api/repositories").expect(200);
  assert.equal(repositories.body.repositories.find((repo) => repo.fullName === "rishu162006s/reruno").installationId, 7);
  await agent.get("/api/github/setup").query({ installation_id: "bad" }).expect(400);
});

test("expired GitHub user tokens are refreshed server-side before reading repositories", async () => {
  let refreshed = false;
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(input);
    if (url.pathname === "/login/oauth/access_token") {
      const body = JSON.parse(init.body);
      if (body.grant_type === "refresh_token") {
        refreshed = true;
        return jsonResponse({
          access_token: "fresh-token",
          refresh_token: "rotated-refresh-token",
          expires_in: 3600,
        });
      }
      return jsonResponse({
        access_token: "expired-token",
        refresh_token: "refresh-token",
        expires_in: 0,
      });
    }
    if (url.pathname === "/user") return jsonResponse({ id: 33, login: "rishu162006s" });
    if (url.pathname === "/user/installations") {
      assert.equal(init.headers.Authorization, "Bearer fresh-token");
      return jsonResponse({ installations: [] });
    }
    throw new Error(`Unexpected GitHub request: ${url}`);
  };
  const agent = supertest.agent(makeApp({ fetchImpl }));
  const authorize = await agent.get("/api/auth/github").expect(302);
  const state = new URL(authorize.headers.location).searchParams.get("state");
  await agent.get("/api/auth/github/callback").query({ code: "mock-code", state }).expect(302);
  const repositories = await agent.get("/api/repositories").expect(200);
  assert.deepEqual(repositories.body.repositories, []);
  assert.equal(refreshed, true);
});

test("production refuses to start without a shared session store", () => {
  const productionConfig = {
    ...config,
    publicUrl: "https://reruno.example",
    callbackUrl: "https://reruno.example/api/auth/github/callback",
    nodeEnv: "production",
  };
  assert.throws(() => createApp({ config: productionConfig }), /shared Redis session store/);
});

test("app refuses to start without a workflow queue handler", () => {
  assert.throws(() => createApp({ config }), /workflow run queue handler/);
});

test("CI report endpoints return authorized run summaries and the stored XML file", async () => {
  const { fetchImpl } = makeFetch();
  const calls = [];
  const xmlContent = "<?xml version=\"1.0\"?><testsuite name=\"unit\"/>";
  const reportStore = {
    async listWorkflowReports(options) {
      calls.push({ method: "list", options });
      return [{
        runId: "8001",
        workflowName: "CI",
        branch: "main",
        commitSha: "a".repeat(40),
        status: "completed",
        conclusion: "success",
        testsTotal: 7,
        testsPassed: 6,
        testsFailed: 1,
        testsSkipped: 0,
        reportStatus: "available",
        reports: [{
          id: "42",
          fileName: "reports/junit.xml",
          testsTotal: 7,
          failedTestNames: ["expected failure"],
        }],
      }];
    },
    async getXmlReport(options) {
      calls.push({ method: "download", options });
      return { fileName: "../../junit.xml", xmlContent };
    },
  };
  const rerunStore = {
    async listCampaignReports(options) {
      calls.push({ method: "investigations", options });
      return [{
        packetId: "packet-1",
        outcome: "flaky",
        confidence: "confirmed",
        reproducedRuns: 2,
        passedRuns: 3,
        failureClusters: [{
          message: "expected 2 to equal 3",
          stackTrace: "at test (test.js:1:2)",
          occurrences: 2,
        }],
      }];
    },
  };
  const agent = supertest.agent(makeApp({ fetchImpl, reportStore, rerunStore }));
  const authorize = await agent.get("/api/auth/github").expect(302);
  const state = new URL(authorize.headers.location).searchParams.get("state");
  await agent.get("/api/auth/github/callback").query({ code: "mock-code", state }).expect(302);

  const response = await agent.get("/api/repositories/rishu162006s/reruno/ci-reports").expect(200);
  assert.equal(response.body.runs[0].testsTotal, 7);
  assert.equal(response.body.runs[0].reports[0].id, "42");
  assert.deepEqual(response.body.runs[0].reports[0].failedTestNames, ["expected failure"]);
  assert.deepEqual(calls[0], {
    method: "list",
    options: {
      repositoryFullName: "rishu162006s/reruno",
      installationIds: [7],
      limit: 20,
    },
  });
  const investigations = await agent
    .get("/api/repositories/rishu162006s/reruno/investigations")
    .expect(200);
  assert.equal(investigations.body.reports[0].outcome, "flaky");
  assert.equal(investigations.body.reports[0].failureClusters[0].occurrences, 2);
  assert.deepEqual(calls[1], {
    method: "investigations",
    options: {
      repositoryFullName: "rishu162006s/reruno",
      installationIds: [7],
      limit: 50,
    },
  });

  const inaccessible = await agent.get("/api/repositories/other-owner/private/ci-reports").expect(200);
  assert.deepEqual(inaccessible.body, { runs: [] });
  const inaccessibleInvestigations = await agent
    .get("/api/repositories/other-owner/private/investigations")
    .expect(200);
  assert.deepEqual(inaccessibleInvestigations.body, { reports: [] });
  await agent.get("/api/repositories/other-owner/private/ci-reports/8001/42/download").expect(404);
  assert.equal(calls.length, 2);

  const download = await agent.get("/api/repositories/rishu162006s/reruno/ci-reports/8001/42/download")
    .expect(200)
    .expect("Content-Type", /application\/xml/)
    .expect("Content-Disposition", /attachment; filename="junit\.xml"/);
  assert.equal(download.text, xmlContent);
  assert.deepEqual(calls[2].options.installationIds, [7]);
});

test("authenticated repository owners can request and cache a cited local explanation", async () => {
  const { fetchImpl } = makeFetch();
  const packetId = "d9428888-122b-5aa9-8c28-9a9e3b03b6d3";
  const stored = [];
  const campaign = {
    packetId,
    testName: "timer test",
    outcome: "flaky",
    outcomeReason: "mixed_matching_failures_and_passes",
    confidence: "confirmed",
    suspectedCause: null,
    confirmedCause: "timer_delay",
    validRuns: 5,
    passedRuns: 3,
    reproducedRuns: 2,
  };
  const explanationStore = {
    async collect(id, context) {
      assert.equal(id, packetId);
      assert.equal(context.confidence, "confirmed");
      return {
        evidence: { testName: "timer test" },
        evidenceIds: ["stack-1"],
        tokenEstimate: 52,
      };
    },
    async getCached() { return null; },
    async saveExplanation(...args) { stored.push(args); },
  };
  const agent = supertest.agent(makeApp({
    fetchImpl,
    rerunStore: { async listCampaignReports() { return [campaign]; } },
    explanationStore,
    explain: async ({ evidenceIds }) => ({
      causeCategory: "timing",
      explanation: "The timer perturbation reproduced the matching CI failure.",
      evidenceCited: [evidenceIds[0]],
      suggestedFix: "Replace fixed delays with a condition-based wait.",
      confidence: "confirmed",
    }),
  }));
  const authorize = await agent.get("/api/auth/github").expect(302);
  const state = new URL(authorize.headers.location).searchParams.get("state");
  await agent.get("/api/auth/github/callback").query({ code: "mock-code", state }).expect(302);

  const response = await agent.post(
    `/api/repositories/rishu162006s/reruno/investigations/${packetId}/explanation`,
  ).send({}).expect(200);
  assert.equal(response.body.source, "gemini");
  assert.deepEqual(response.body.explanation.evidenceCited, ["stack-1"]);
  assert.equal(response.body.tokenEstimate, 52);
  assert.equal(stored.length, 1);
  assert.equal(stored[0][0], packetId);

  await agent.post(
    `/api/repositories/other-owner/private/investigations/${packetId}/explanation`,
  ).send({}).expect(404);
  assert.equal(stored.length, 1);
});

test("creates an issue only from a cached validated explanation for an authorized flaky campaign", async () => {
  const { fetchImpl } = makeFetch();
  const packetId = "d9428888-122b-5aa9-8c28-9a9e3b03b6d3";
  let cachedExplanation = null;
  let issueInput;
  const campaign = {
    packetId,
    testName: "timer test",
    outcome: "flaky",
    outcomeReason: "mixed_matching_failures_and_passes",
    confidence: "confirmed",
    suspectedCause: null,
    confirmedCause: "timer_delay",
    validRuns: 5,
    passedRuns: 3,
    reproducedRuns: 2,
    runId: "8001",
    commitSha: "a".repeat(40),
    failureClusters: [{ signatureHash: "failure-1", message: "callback not called", stackTrace: "at test.js:8" }],
  };
  const explanationStore = {
    async collect() { return { evidence: { testName: "timer test" }, evidenceIds: ["stack-1"] }; },
    async getCached() { return cachedExplanation; },
    async saveExplanation(_packetId, _evidenceHash, explanation) { cachedExplanation = explanation; },
  };
  const app = makeApp({
    fetchImpl,
    rerunStore: { async listCampaignReports() { return [campaign]; } },
    explanationStore,
    explain: async () => ({
      causeCategory: "timing",
      explanation: "A timer delay sometimes lets the callback miss the assertion window.",
      evidenceCited: ["stack-1"],
      suggestedFix: "Wait for the callback condition instead of a fixed delay.",
      confidence: "confirmed",
    }),
    createInvestigationIssue: async (input) => {
      issueInput = input;
      return {
        status: "created",
        issueHash: "b".repeat(64),
        issueNumber: 23,
        issueUrl: "https://github.test/rishu162006s/reruno/issues/23",
        message: "Created GitHub issue #23 for timer test.",
      };
    },
  });
  const agent = supertest.agent(app);
  const authorize = await agent.get("/api/auth/github").expect(302);
  const state = new URL(authorize.headers.location).searchParams.get("state");
  await agent.get("/api/auth/github/callback").query({ code: "mock-code", state }).expect(302);
  await agent.post(`/api/repositories/rishu162006s/reruno/investigations/${packetId}/explanation`)
    .send({}).expect(200);

  const created = await agent.post(`/api/repositories/rishu162006s/reruno/investigations/${packetId}/issue`)
    .send({}).expect(201);
  assert.equal(created.body.status, "created");
  assert.equal(created.body.issueNumber, 23);
  assert.equal(issueInput.repositoryFullName, "rishu162006s/reruno");
  assert.equal(issueInput.userId, 33);
  assert.equal(issueInput.accessToken, "server-only-token");
  assert.equal(issueInput.explanation.suggestedFix, "Wait for the callback condition instead of a fixed delay.");

  await agent.post(`/api/repositories/other-owner/private/investigations/${packetId}/issue`)
    .send({}).expect(404);
});

test("issue creation rejects campaigns that are not flaky", async () => {
  const { fetchImpl } = makeFetch();
  const packetId = "d9428888-122b-5aa9-8c28-9a9e3b03b6d3";
  let issueCalls = 0;
  const agent = supertest.agent(makeApp({
    fetchImpl,
    rerunStore: { async listCampaignReports() { return [{ packetId, outcome: "failing" }]; } },
    explanationStore: {
      async collect() { throw new Error("should not collect evidence"); },
      async getCached() { return null; },
      async saveExplanation() {},
    },
    createInvestigationIssue: async () => { issueCalls += 1; },
  }));
  const authorize = await agent.get("/api/auth/github").expect(302);
  const state = new URL(authorize.headers.location).searchParams.get("state");
  await agent.get("/api/auth/github/callback").query({ code: "mock-code", state }).expect(302);
  const response = await agent.post(`/api/repositories/rishu162006s/reruno/investigations/${packetId}/issue`)
    .send({}).expect(409);
  assert.match(response.body.error, /only be created for a flaky investigation/);
  assert.equal(issueCalls, 0);
});

test("workflow_run webhook verifies HMAC and hands normalized run metadata to the backend", async () => {
  const received = [];
  const app = makeApp({
    onWorkflowRun: async (metadata) => received.push(metadata),
  });
  const response = await webhookRequest(app).expect(200);

  assert.deepEqual(response.body, { accepted: true, deliveryId: "delivery-8001" });
  assert.deepEqual(received, [{
    deliveryId: "delivery-8001",
    installationId: 7001,
    repository: {
      id: 9001,
      name: "Reruno",
      fullName: "rishu162006s/Reruno",
      owner: "rishu162006s",
      private: true,
      defaultBranch: "main",
    },
    run: {
      id: 8001,
      workflowId: 8002,
      name: "CI",
      number: 14,
      attempt: 1,
      branch: "main",
      commitSha: "a".repeat(40),
      event: "push",
      conclusion: "success",
      url: "https://github.com/rishu162006s/Reruno/actions/runs/8001",
      createdAt: "2026-12-17T04:30:00Z",
      updatedAt: "2026-12-17T04:31:00Z",
    },
  }]);
});

test("webhook rejects missing, tampered, and malformed signatures before handoff", async () => {
  let handedOff = false;
  const app = makeApp({
    onWorkflowRun: async () => { handedOff = true; },
  });
  const rawBody = JSON.stringify(workflowPayload);

  await supertest(app)
    .post("/api/github/webhook")
    .set("Content-Type", "application/json")
    .set("X-GitHub-Event", "workflow_run")
    .set("X-GitHub-Delivery", "delivery-8001")
    .send(rawBody)
    .expect(401);

  await webhookRequest(app, { signature: signWebhook(rawBody, "wrong-secret") }).expect(401);
  const changedBody = rawBody.replace('"success"', '"failure"');
  await webhookRequest(app, { body: changedBody, signature: signWebhook(rawBody) }).expect(401);
  assert.equal(handedOff, false);

  await supertest(app)
    .post("/api/github/webhook")
    .set("Content-Type", "application/json")
    .send("{malformed")
    .expect(400);
});

test("webhook ignores unrelated events and incomplete workflow actions", async () => {
  let handoffs = 0;
  const app = makeApp({
    onWorkflowRun: async () => { handoffs += 1; },
  });
  const otherEvent = await webhookRequest(app, { event: "push" }).expect(200);
  assert.equal(otherEvent.body.reason, "unsupported_event");

  const requested = await webhookRequest(app, {
    body: { action: "requested" },
  }).expect(200);
  assert.equal(requested.body.reason, "unsupported_workflow_action");
  assert.equal(handoffs, 0);
});

test("invalid completed-run metadata is rejected and handoff failures are not acknowledged", async () => {
  let handoffs = 0;
  const app = makeApp({
    onWorkflowRun: async () => {
      handoffs += 1;
      throw new Error("backend unavailable");
    },
  });
  const invalidPayload = structuredClone(workflowPayload);
  invalidPayload.workflow_run.head_sha = "not-a-commit";
  await webhookRequest(app, { body: invalidPayload }).expect(400);
  assert.equal(handoffs, 0);

  const response = await webhookRequest(app).expect(503);
  assert.equal(response.body.error, "Webhook could not be handed to the backend for processing. The delivery was not accepted.");
  assert.equal(handoffs, 1);
});
