import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Octokit } from "@octokit/rest";
import { test } from "node:test";
import { createGitHubIssueService } from "./github-issue.mjs";

const token = process.env.GITHUB_ISSUE_TEST_TOKEN;
const repositoryFullName = process.env.GITHUB_ISSUE_TEST_REPOSITORY;
const runLiveTest = process.env.RERUNO_RUN_LIVE_GITHUB_ISSUE_TEST === "1";

test("creates and closes a real issue through GitHub's API", {
  skip: !runLiveTest,
}, async () => {
  assert.ok(token, "Configure GITHUB_ISSUE_TEST_TOKEN as an Actions secret.");
  assert.ok(repositoryFullName, "Configure GITHUB_ISSUE_TEST_REPOSITORY as an Actions variable.");
  assert.match(repositoryFullName, /^[^/]+\/[^/]+$/, "GITHUB_ISSUE_TEST_REPOSITORY must be owner/repo");
  const [owner, repo] = repositoryFullName.split("/");
  const octokit = new Octokit({ auth: token });
  const runId = randomUUID();
  let issueNumber;

  const redisClient = {
    async set() { return "OK"; },
    async publish() { return 1; },
    async eval() { return 1; },
  };
  const createIssue = createGitHubIssueService({ redisClient });
  try {
    const result = await createIssue({
      accessToken: token,
      userId: 1,
      repositoryFullName,
      report: {
        packetId: runId,
        outcome: "flaky",
        confidence: "suspected",
        testName: `Reruno live API verification ${runId}`,
        validRuns: 2,
        passedRuns: 1,
        reproducedRuns: 1,
        runId,
        commitSha: "a".repeat(40),
        failureClusters: [{
          signatureHash: runId,
          type: "IntegrationTest",
          message: "Temporary live API verification issue.",
          stackTrace: "",
          occurrences: 1,
        }],
      },
      explanation: {
        causeCategory: "other",
        explanation: "This temporary issue verifies that GitHub accepts a real Octokit create request.",
        evidenceCited: ["live-test"],
        suggestedFix: "No code change; this issue is created only to verify GitHub API permissions.",
        confidence: "suspected",
      },
    });
    assert.equal(result.status, "created", "The unique live test should create a new GitHub issue.");
    assert.ok(Number.isSafeInteger(result.issueNumber));
    issueNumber = result.issueNumber;
    const created = await octokit.rest.issues.get({ owner, repo, issue_number: issueNumber });
    assert.match(created.data.body ?? "", /reruno-flake-hash:[a-f0-9]{64}/);
    assert.match(created.data.body ?? "", /Temporary live API verification issue/);
  } finally {
    if (issueNumber) {
      await octokit.rest.issues.update({ owner, repo, issue_number: issueNumber, state: "closed" });
    }
  }
});
