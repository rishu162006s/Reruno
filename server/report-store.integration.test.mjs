import assert from "node:assert/strict";
import pg from "pg";
import { test } from "node:test";
import { createReportStore, initializeReportSchema } from "./report-store.mjs";

const databaseUrl = process.env.DATABASE_URL;

test("PostgreSQL stores workflow metadata, JUnit summaries, test cases, and downloadable XML", {
  skip: !databaseUrl,
}, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const installationId = Date.now();
  const repositoryId = installationId + 1;
  const runId = installationId + 2;
  const repositoryFullName = `reruno-test/integration-${installationId}`;
  const store = createReportStore(pool);
  let schemaReady = false;

  try {
    await initializeReportSchema(pool);
    schemaReady = true;
    const metadata = {
      deliveryId: `postgres-test-${installationId}`,
      installationId,
      repository: {
        id: repositoryId,
        fullName: repositoryFullName,
      },
      run: {
        id: runId,
        workflowId: runId + 1,
        number: 12,
        attempt: 1,
        name: "CI",
        branch: "feature/junit",
        commitSha: "a".repeat(40),
        event: "push",
        conclusion: "failure",
        url: "https://github.com/reruno-test/repo/actions/runs/123",
        createdAt: "2026-12-17T10:00:00Z",
        updatedAt: "2026-12-17T10:01:00Z",
      },
    };
    const xmlContent = "<testsuite name=\"unit\"><testcase name=\"rejects invalid input\"><failure message=\"expected a validation error\">at validation.test.js:12</failure></testcase></testsuite>";
    const report = {
      artifactId: runId + 2,
      artifactName: "junit-report",
      fileName: "reports/junit.xml",
      xmlContent,
      testCases: [{
        suiteName: "unit",
        className: null,
        name: "rejects invalid input",
        status: "failed",
        durationMs: 25,
        failureKind: "failure",
        failureType: "AssertionError",
        failureMessage: "expected a validation error",
        failureDetails: "at validation.test.js:12",
      }],
      summary: {
        total: 1,
        passed: 0,
        failed: 1,
        skipped: 0,
        errors: 0,
        durationMs: 25,
      },
    };

    await store.saveWorkflowRun({ metadata, reportStatus: "available", reports: [report] });
    await store.saveWorkflowRun({
      metadata: { ...metadata, deliveryId: `postgres-redelivery-${installationId}` },
      reportStatus: "available",
      reports: [report],
    });
    const runs = await store.listWorkflowReports({
      repositoryFullName,
      installationIds: [installationId],
    });

    assert.equal(runs.length, 1);
    assert.equal(runs[0].runId, String(runId));
    assert.equal(runs[0].workflowName, "CI");
    assert.equal(runs[0].branch, "feature/junit");
    assert.equal(runs[0].commitSha, "a".repeat(40));
    assert.equal(runs[0].status, "completed");
    assert.equal(runs[0].conclusion, "failure");
    assert.equal(runs[0].durationMs, "60000");
    assert.equal(runs[0].testsTotal, 1);
    assert.equal(runs[0].testsPassed, 0);
    assert.equal(runs[0].testsFailed, 1);
    assert.equal(runs[0].reportStatus, "available");
    assert.equal(runs[0].reports[0].fileName, "reports/junit.xml");
    assert.deepEqual(runs[0].reports[0].failedTestNames, ["rejects invalid input"]);

    const storedCases = await pool.query(
      `SELECT cases.test_name, cases.status, cases.failure_message, cases.failure_details
      FROM junit_test_cases AS cases
      JOIN junit_reports AS reports ON reports.id = cases.report_id
      JOIN workflow_runs AS runs ON runs.id = reports.workflow_run_id
      WHERE runs.repository_full_name = $1 AND runs.github_run_id = $2`,
      [repositoryFullName, String(runId)],
    );
    assert.deepEqual(storedCases.rows, [{
      test_name: "rejects invalid input",
      status: "failed",
      failure_message: "expected a validation error",
      failure_details: "at validation.test.js:12",
    }]);

    const downloaded = await store.getXmlReport({
      repositoryFullName,
      installationIds: [installationId],
      runId: String(runId),
      reportId: runs[0].reports[0].id,
    });
    assert.equal(downloaded.fileName, "reports/junit.xml");
    assert.equal(downloaded.xmlContent, xmlContent);
  } finally {
    if (schemaReady) {
      await pool.query(
        "DELETE FROM workflow_runs WHERE repository_full_name = $1 AND github_run_id = $2",
        [repositoryFullName, String(runId)],
      );
    }
    await pool.end();
  }
});
