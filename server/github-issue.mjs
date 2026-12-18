import crypto from "node:crypto";
import { Octokit } from "@octokit/rest";

export const ISSUE_EVENTS_CHANNEL = "reruno:investigation-issue-events:v1";

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function normalizedTestName(value) {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

export function createFlakyIssueIdentity({ repositoryFullName, report, explanation }) {
  if (typeof repositoryFullName !== "string" || !/^[^/]+\/[^/]+$/.test(repositoryFullName)) {
    throw new Error("A repository owner and name are required to create an issue.");
  }
  if (typeof report?.testName !== "string" || !report.testName.trim()) {
    throw new Error("A test name is required to create a flaky-test issue.");
  }
  const repository = repositoryFullName.toLowerCase();
  const testName = normalizedTestName(report.testName);
  const failureSignatures = [...new Set((report.failureClusters ?? []).map((cluster) =>
    typeof cluster.signatureHash === "string" && cluster.signatureHash
      ? cluster.signatureHash
      : sha256(`${cluster.type ?? ""}\n${cluster.message ?? ""}\n${cluster.stackTrace ?? ""}`),
  ))].sort();
  const testHash = sha256(`${repository}\n${testName}`);
  const issueHash = sha256([
    repository,
    testName,
    explanation.causeCategory,
    ...failureSignatures,
  ].join("\n"));
  return { testHash, issueHash };
}

function buildIssueBody({ report, explanation, issueHash, testHash }) {
  const failure = (report.failureClusters ?? []).find((cluster) => cluster.message)?.message;
  const resultLine = `${report.validRuns} valid reruns: ${report.passedRuns} passed, ${report.reproducedRuns} matching failures (${report.confidence}).`;
  const runLink = report.runUrl ? `[workflow run](${report.runUrl})` : `workflow run ${report.runId}`;
  const evidence = explanation.evidenceCited.join(", ");
  const lines = [
    "## Flakiness diagnosis",
    `**Cause category:** ${explanation.causeCategory}`,
    explanation.explanation,
    ...(failure ? [`**Observed failure:** ${failure.slice(0, 500)}`] : []),
    "",
    `**Suggested fix:** ${explanation.suggestedFix}`,
    "",
    "## Test results",
    `- ${resultLine}`,
    `- Commit: \`${report.commitSha}\`; ${runLink}`,
    `- Evidence: ${evidence}`,
    "",
    "---",
    "Created from a validated Reruno investigation.",
    `<!-- reruno-flake-hash:${issueHash} -->`,
    `<!-- reruno-test-hash:${testHash} -->`,
  ];
  return lines.join("\n");
}

export function createGitHubIssueService({
  redisClient,
  octokitFactory = (token, baseUrl) => new Octokit({ auth: token, baseUrl }),
  apiBase = "https://api.github.com",
  logger = console,
} = {}) {
  if (!redisClient || typeof redisClient.publish !== "function" || typeof redisClient.set !== "function") {
    throw new Error("A Redis publisher and lock-capable client are required for GitHub issue creation.");
  }

  async function publish(event) {
    try {
      await redisClient.publish(ISSUE_EVENTS_CHANNEL, JSON.stringify(event));
    } catch (error) {
      logger.error(JSON.stringify({
        message: "investigation_issue_status_publish_failed",
        packetId: event.packetId,
        error: error.name,
      }));
    }
  }

  return async function createIssue({
    accessToken,
    userId,
    repositoryFullName,
    report,
    explanation,
  }) {
    if (typeof accessToken !== "string" || !accessToken || !Number.isSafeInteger(Number(userId))) {
      throw new Error("An authorized GitHub user session is required to create an issue.");
    }
    if (report.outcome !== "flaky") {
      throw new Error("GitHub issues can only be created for investigations classified as flaky.");
    }
    if (!report.packetId || !report.testName || !report.runId || !report.commitSha) {
      throw new Error("The flaky-test report is incomplete.");
    }

    const { testHash, issueHash } = createFlakyIssueIdentity({
      repositoryFullName,
      report,
      explanation,
    });
    const [owner, repo] = repositoryFullName.split("/");
    const title = `Flaky test: ${report.testName}`.slice(0, 250);
    const lockKey = `reruno:github-issue-lock:${issueHash}`;
    const lockToken = crypto.randomUUID();
    const acquired = await redisClient.set(lockKey, lockToken, { NX: true, EX: 60 });
    if (acquired !== "OK") {
      const event = {
        type: "investigation.issue.status",
        status: "in_progress",
        message: "Issue creation for this flaky test is already in progress.",
        userId: Number(userId),
        packetId: report.packetId,
        repositoryFullName,
        issueHash,
      };
      await publish(event);
      return { status: "in_progress", issueHash, message: event.message };
    }

    try {
      const octokit = octokitFactory(accessToken, apiBase);
      const issues = await octokit.paginate(octokit.rest.issues.listForRepo, {
        owner,
        repo,
        state: "all",
        per_page: 100,
      });
      const testMarker = `<!-- reruno-test-hash:${testHash} -->`;
      const hashMarker = `<!-- reruno-flake-hash:${issueHash} -->`;
      const existing = issues.find((issue) =>
        !issue.pull_request && typeof issue.body === "string" &&
        (issue.body.includes(hashMarker) || issue.body.includes(testMarker)));

      let result;
      let status;
      let message;
      if (existing) {
        result = existing;
        status = "existing";
        message = `Matching issue #${existing.number} already exists; no duplicate was created.`;
      } else {
        result = (await octokit.rest.issues.create({
          owner,
          repo,
          title,
          body: buildIssueBody({ report, explanation, issueHash, testHash }),
        })).data;
        status = "created";
        message = `Created GitHub issue #${result.number} for ${report.testName}.`;
      }

      const response = {
        status,
        issueHash,
        issueNumber: result.number,
        issueUrl: result.html_url,
        message,
      };
      await publish({
        type: "investigation.issue.status",
        ...response,
        userId: Number(userId),
        packetId: report.packetId,
        repositoryFullName,
        testName: report.testName,
      });
      return response;
    } catch (error) {
      await publish({
        type: "investigation.issue.status",
        status: "failed",
        message: "GitHub issue creation failed. Check the GitHub App Issues: write permission and try again.",
        userId: Number(userId),
        packetId: report.packetId,
        repositoryFullName,
        issueHash,
      });
      throw error;
    } finally {
      try {
        await redisClient.eval(
          "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
          { keys: [lockKey], arguments: [lockToken] },
        );
      } catch (error) {
        logger.error(JSON.stringify({
          message: "investigation_issue_lock_release_failed",
          issueHash,
          error: error.name,
        }));
      }
    }
  };
}
