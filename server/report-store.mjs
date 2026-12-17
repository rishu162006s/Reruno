import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

const schemaUrl = new URL("../db/schema.sql", import.meta.url);
const TEST_CASE_BATCH_SIZE = 500;

export async function initializeReportSchema(pool) {
  const schema = await readFile(schemaUrl, "utf8");
  const client = await pool.connect();
  let transactionStarted = false;
  try {
    await client.query("BEGIN");
    transactionStarted = true;
    await client.query("SELECT pg_advisory_xact_lock(734829105)");
    await client.query(schema);
    await client.query("COMMIT");
    transactionStarted = false;
  } catch (error) {
    if (transactionStarted) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        error.rollbackError = rollbackError;
      }
    }
    throw error;
  } finally {
    client.release();
  }
}

function nullableTimestamp(value) {
  if (typeof value !== "string") return null;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}

function aggregateReports(reports) {
  if (!reports.length) return null;
  const totals = {
    total: 0,
    passed: 0,
    failed: 0,
    skipped: 0,
    errors: 0,
    durationMs: 0,
  };
  let hasDuration = false;
  for (const report of reports) {
    totals.total += report.summary.total;
    totals.passed += report.summary.passed;
    totals.failed += report.summary.failed;
    totals.skipped += report.summary.skipped;
    totals.errors += report.summary.errors;
    if (report.summary.durationMs !== null) {
      totals.durationMs += report.summary.durationMs;
      hasDuration = true;
    }
  }
  if (!hasDuration) totals.durationMs = null;
  return totals;
}

async function insertTestCases(client, reportId, testCases) {
  const columns = [
    "report_id",
    "suite_name",
    "class_name",
    "test_name",
    "status",
    "duration_ms",
    "failure_kind",
    "failure_type",
    "failure_message",
    "failure_details",
  ];
  for (let offset = 0; offset < testCases.length; offset += TEST_CASE_BATCH_SIZE) {
    const batch = testCases.slice(offset, offset + TEST_CASE_BATCH_SIZE);
    const values = [];
    const rows = batch.map((testCase, rowIndex) => {
      const placeholders = columns.map((_, columnIndex) => {
        values.push([
          reportId,
          testCase.suiteName,
          testCase.className,
          testCase.name,
          testCase.status,
          testCase.durationMs,
          testCase.failureKind,
          testCase.failureType,
          testCase.failureMessage,
          testCase.failureDetails || null,
        ][columnIndex]);
        return `$${rowIndex * columns.length + columnIndex + 1}`;
      });
      return `(${placeholders.join(", ")})`;
    });
    await client.query(
      `INSERT INTO junit_test_cases (${columns.join(", ")}) VALUES ${rows.join(", ")}`,
      values,
    );
  }
}

export function createReportStore(pool) {
  if (!pool || typeof pool.query !== "function" || typeof pool.connect !== "function") {
    throw new Error("A PostgreSQL pool is required for CI report storage.");
  }

  return {
    async saveWorkflowRun({ metadata, reportStatus, reports }) {
      if (!["available", "missing", "invalid"].includes(reportStatus)) {
        throw new Error("Invalid JUnit report status.");
      }
      if (!Array.isArray(reports)) throw new Error("JUnit reports must be an array.");
      const summary = aggregateReports(reports);
      const startedAt = nullableTimestamp(metadata.run.createdAt);
      const completedAt = nullableTimestamp(metadata.run.updatedAt);
      const durationMs = startedAt && completedAt
        ? Math.max(0, Date.parse(completedAt) - Date.parse(startedAt))
        : null;
      const client = await pool.connect();
      let transactionStarted = false;

      try {
        await client.query("BEGIN");
        transactionStarted = true;
        const result = await client.query(
          `INSERT INTO workflow_runs (
            installation_id, repository_id, repository_full_name, github_run_id,
            workflow_id, run_number, run_attempt, workflow_name, branch, commit_sha,
            event_name, status, conclusion, run_url, started_at, completed_at,
            duration_ms, tests_total, tests_passed, tests_failed, tests_skipped,
            tests_errors, tests_duration_ms, report_status, delivery_id, updated_at
          ) VALUES (
            $1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
            $11, 'completed', $12, $13, $14, $15,
            $16, $17, $18, $19, $20, $21, $22, $23, $24, now()
          )
          ON CONFLICT (installation_id, repository_id, github_run_id, run_attempt)
          DO UPDATE SET
            repository_full_name = EXCLUDED.repository_full_name,
            workflow_id = EXCLUDED.workflow_id,
            run_number = EXCLUDED.run_number,
            workflow_name = EXCLUDED.workflow_name,
            branch = EXCLUDED.branch,
            commit_sha = EXCLUDED.commit_sha,
            event_name = EXCLUDED.event_name,
            status = EXCLUDED.status,
            conclusion = EXCLUDED.conclusion,
            run_url = EXCLUDED.run_url,
            started_at = EXCLUDED.started_at,
            completed_at = EXCLUDED.completed_at,
            duration_ms = EXCLUDED.duration_ms,
            tests_total = EXCLUDED.tests_total,
            tests_passed = EXCLUDED.tests_passed,
            tests_failed = EXCLUDED.tests_failed,
            tests_skipped = EXCLUDED.tests_skipped,
            tests_errors = EXCLUDED.tests_errors,
            tests_duration_ms = EXCLUDED.tests_duration_ms,
            report_status = EXCLUDED.report_status,
            delivery_id = EXCLUDED.delivery_id,
            updated_at = now()
          RETURNING id`,
          [
            metadata.installationId,
            metadata.repository.id,
            metadata.repository.fullName,
            metadata.run.id,
            metadata.run.workflowId,
            metadata.run.number,
            metadata.run.attempt,
            metadata.run.name,
            metadata.run.branch,
            metadata.run.commitSha,
            metadata.run.event,
            metadata.run.conclusion,
            metadata.run.url,
            startedAt,
            completedAt,
            durationMs,
            summary?.total ?? null,
            summary?.passed ?? null,
            summary?.failed ?? null,
            summary?.skipped ?? null,
            summary?.errors ?? null,
            summary?.durationMs ?? null,
            reportStatus,
            metadata.deliveryId,
          ],
        );
        const workflowRunId = result.rows[0].id;
        await client.query("DELETE FROM junit_reports WHERE workflow_run_id = $1", [workflowRunId]);

        for (const report of reports) {
          const reportResult = await client.query(
            `INSERT INTO junit_reports (
              workflow_run_id, artifact_id, artifact_name, file_name, sha256, xml_content,
              tests_total, tests_passed, tests_failed, tests_skipped, tests_errors, duration_ms
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
            RETURNING id`,
            [
              workflowRunId,
              report.artifactId,
              report.artifactName,
              report.fileName,
              report.sha256 ?? createHash("sha256").update(report.xmlContent).digest("hex"),
              report.xmlContent,
              report.summary.total,
              report.summary.passed,
              report.summary.failed,
              report.summary.skipped,
              report.summary.errors,
              report.summary.durationMs,
            ],
          );
          await insertTestCases(client, reportResult.rows[0].id, report.testCases);
        }

        await client.query("COMMIT");
        transactionStarted = false;
        return { workflowRunId };
      } catch (error) {
        if (transactionStarted) {
          try {
            await client.query("ROLLBACK");
          } catch (rollbackError) {
            error.rollbackError = rollbackError;
          }
        }
        throw error;
      } finally {
        client.release();
      }
    },

    async listWorkflowReports({ repositoryFullName, installationIds, limit = 20 }) {
      if (!installationIds.length) return [];
      const result = await pool.query(
        `SELECT
          wr.github_run_id::text AS "runId",
          wr.workflow_name AS "workflowName",
          wr.run_number AS "runNumber",
          wr.run_attempt AS "runAttempt",
          wr.branch,
          wr.commit_sha AS "commitSha",
          wr.status,
          wr.conclusion,
          wr.run_url AS "runUrl",
          wr.started_at AS "startedAt",
          wr.completed_at AS "completedAt",
          wr.duration_ms AS "durationMs",
          wr.tests_total AS "testsTotal",
          wr.tests_passed AS "testsPassed",
          wr.tests_failed AS "testsFailed",
          wr.tests_skipped AS "testsSkipped",
          wr.tests_errors AS "testsErrors",
          wr.tests_duration_ms AS "testsDurationMs",
          wr.report_status AS "reportStatus",
          COALESCE(
            jsonb_agg(jsonb_build_object(
              'id', jr.id::text,
              'artifactName', jr.artifact_name,
              'fileName', jr.file_name,
              'testsTotal', jr.tests_total,
              'testsPassed', jr.tests_passed,
              'testsFailed', jr.tests_failed,
              'testsSkipped', jr.tests_skipped,
              'testsErrors', jr.tests_errors,
              'durationMs', jr.duration_ms,
              'failedTestNames', COALESCE(
                (
                  SELECT jsonb_agg(failed.test_name ORDER BY failed.id)
                  FROM (
                    SELECT id, test_name
                    FROM junit_test_cases
                    WHERE report_id = jr.id AND status = 'failed'
                    ORDER BY id
                    LIMIT 20
                  ) AS failed
                ),
                '[]'::jsonb
              )
            )) FILTER (WHERE jr.id IS NOT NULL),
            '[]'::jsonb
          ) AS reports
        FROM workflow_runs AS wr
        LEFT JOIN junit_reports AS jr ON jr.workflow_run_id = wr.id
        WHERE lower(wr.repository_full_name) = lower($1)
          AND wr.installation_id = ANY($2::bigint[])
        GROUP BY wr.id
        ORDER BY wr.completed_at DESC NULLS LAST, wr.id DESC
        LIMIT $3`,
        [repositoryFullName, installationIds, limit],
      );
      return result.rows;
    },

    async getXmlReport({ repositoryFullName, installationIds, runId, reportId }) {
      if (!installationIds.length) return null;
      const result = await pool.query(
        `SELECT jr.file_name AS "fileName", jr.xml_content AS "xmlContent"
        FROM junit_reports AS jr
        JOIN workflow_runs AS wr ON wr.id = jr.workflow_run_id
        WHERE lower(wr.repository_full_name) = lower($1)
          AND wr.installation_id = ANY($2::bigint[])
          AND wr.github_run_id = $3
          AND jr.id = $4
        LIMIT 1`,
        [repositoryFullName, installationIds, runId, reportId],
      );
      return result.rows[0] ?? null;
    },
  };
}
