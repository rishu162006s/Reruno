import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { createFlakyIssueIdentity, createGitHubIssueService } from "./github-issue.mjs";

const report = {
  packetId: "d9428888-122b-5aa9-8c28-9a9e3b03b6d3",
  outcome: "flaky",
  confidence: "confirmed",
  testName: "timer callback runs before timeout",
  validRuns: 12,
  passedRuns: 8,
  reproducedRuns: 4,
  runId: "8001",
  runUrl: "https://github.com/acme/service/actions/runs/8001",
  commitSha: "a".repeat(40),
  failureClusters: [{
    signatureHash: "failure-signature-1",
    type: "AssertionError",
    message: "expected callback to have run",
    stackTrace: "at retry (test/retry.test.js:12:5)",
    occurrences: 4,
  }],
};

const explanation = {
  causeCategory: "timing",
  explanation: "A fixed timeout races the callback when the runner is under load.",
  evidenceCited: ["source-1", "stack-1"],
  suggestedFix: "Wait for the callback condition instead of sleeping for a fixed duration.",
  confidence: "confirmed",
};

function makeRedis() {
  const values = new Map();
  const events = [];
  return {
    events,
    async set(key, value, options) {
      if (options.NX && values.has(key)) return null;
      values.set(key, value);
      return "OK";
    },
    async eval(_script, { keys, arguments: args }) {
      if (values.get(keys[0]) === args[0]) values.delete(keys[0]);
    },
    async publish(_channel, value) { events.push(JSON.parse(value)); },
  };
}

test("flaky issue identity is stable for the same repository, test, and failure signature", () => {
  const initial = createFlakyIssueIdentity({
    repositoryFullName: "Acme/Service",
    report,
    explanation,
  });
  const repeated = createFlakyIssueIdentity({
    repositoryFullName: "acme/service",
    report: { ...report, testName: "  TIMER   callback runs before timeout " },
    explanation: { ...explanation, explanation: "A slightly different summary." },
  });
  assert.equal(initial.issueHash, repeated.issueHash);
  assert.equal(initial.testHash, repeated.testHash);
  assert.match(initial.issueHash, /^[a-f0-9]{64}$/);
});

test("creates a concise issue and records its fingerprint and rerun results", async () => {
  const redisClient = makeRedis();
  const issues = [];
  const calls = [];
  const octokit = {
    rest: {
      issues: {
        listForRepo: async () => ({ data: issues }),
        create: async (input) => {
          calls.push(input);
          const created = {
            number: 19,
            html_url: "https://github.com/acme/service/issues/19",
            title: input.title,
            body: input.body,
          };
          issues.push(created);
          return { data: created };
        },
      },
    },
    async paginate(method, options) { return (await method(options)).data; },
  };
  const createIssue = createGitHubIssueService({
    redisClient,
    octokitFactory: (token, baseUrl) => {
      assert.equal(token, "session-token");
      assert.equal(baseUrl, "https://api.github.test");
      return octokit;
    },
    apiBase: "https://api.github.test",
  });

  const result = await createIssue({
    accessToken: "session-token",
    userId: 7,
    repositoryFullName: "acme/service",
    report,
    explanation,
  });

  assert.equal(result.status, "created");
  assert.equal(result.issueNumber, 19);
  assert.match(calls[0].title, /timer callback runs before timeout/);
  assert.match(calls[0].body, /A fixed timeout races the callback/);
  assert.match(calls[0].body, /Cause category:\*\* timing/);
  assert.match(calls[0].body, /Suggested fix/);
  assert.match(calls[0].body, /12 valid reruns: 8 passed, 4 matching failures/);
  assert.match(calls[0].body, /reruno-flake-hash:[a-f0-9]{64}/);
  assert.equal(redisClient.events[0].status, "created");
  assert.equal(redisClient.events[0].userId, 7);
});

test("uses the real Octokit REST client to list and create an authenticated GitHub issue", async () => {
  const requests = [];
  const api = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString("utf8");
    requests.push({
      method: request.method,
      url: request.url,
      authorization: request.headers.authorization,
      body: body ? JSON.parse(body) : undefined,
    });

    if (request.method === "GET" && request.url.startsWith("/repos/acme/service/issues")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end("[]");
      return;
    }
    if (request.method === "POST" && request.url === "/repos/acme/service/issues") {
      const issue = {
        number: 27,
        html_url: "https://github.com/acme/service/issues/27",
        ...JSON.parse(body),
      };
      response.writeHead(201, { "content-type": "application/json" });
      response.end(JSON.stringify(issue));
      return;
    }
    response.writeHead(404, { "content-type": "application/json" });
    response.end(JSON.stringify({ message: "Not Found" }));
  });
  await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve));
  const { port } = api.address();
  try {
    const result = await createGitHubIssueService({
      redisClient: makeRedis(),
      apiBase: `http://127.0.0.1:${port}`,
    })({
      accessToken: "real-octokit-test-token",
      userId: 7,
      repositoryFullName: "acme/service",
      report,
      explanation,
    });

    assert.equal(result.status, "created");
    assert.equal(result.issueNumber, 27);
    assert.deepEqual(requests.map(({ method }) => method), ["GET", "POST"]);
    assert.ok(requests[0].url.startsWith("/repos/acme/service/issues?"));
    assert.equal(requests[0].authorization, "token real-octokit-test-token");
    assert.equal(requests[1].authorization, "token real-octokit-test-token");
    assert.match(requests[1].body.body, /reruno-flake-hash:[a-f0-9]{64}/);
    assert.match(requests[1].body.body, /4 matching failures/);
  } finally {
    await new Promise((resolve, reject) => api.close((error) => error ? reject(error) : resolve()));
  }
});

test("returns an existing marked issue without creating a duplicate", async () => {
  const redisClient = makeRedis();
  let created = 0;
  const identity = createFlakyIssueIdentity({ repositoryFullName: "acme/service", report, explanation });
  const octokit = {
    rest: { issues: {
      listForRepo: async () => ({ data: [{
        number: 11,
        html_url: "https://github.com/acme/service/issues/11",
        body: `Existing report\n<!-- reruno-test-hash:${identity.testHash} -->`,
      }] }),
      create: async () => { created += 1; throw new Error("duplicate must not be created"); },
    } },
    async paginate(method, options) { return (await method(options)).data; },
  };
  const createIssue = createGitHubIssueService({ redisClient, octokitFactory: () => octokit });
  const result = await createIssue({
    accessToken: "session-token",
    userId: 7,
    repositoryFullName: "acme/service",
    report,
    explanation,
  });
  assert.equal(result.status, "existing");
  assert.equal(result.issueNumber, 11);
  assert.equal(created, 0);
  assert.equal(redisClient.events[0].status, "existing");
});

test("rejects non-flaky campaigns before contacting GitHub", async () => {
  const redisClient = makeRedis();
  const createIssue = createGitHubIssueService({
    redisClient,
    octokitFactory: () => { throw new Error("GitHub should not be called"); },
  });
  await assert.rejects(createIssue({
    accessToken: "session-token",
    userId: 7,
    repositoryFullName: "acme/service",
    report: { ...report, outcome: "failing" },
    explanation,
  }), /only be created for investigations classified as flaky/);
});
