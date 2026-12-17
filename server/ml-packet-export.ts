import "dotenv/config";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import pg, { type Pool } from "pg";
import { buildPacket } from "./ml-packet";

export const datasetColumns = [
  "sample_id",
  "repo_id",
  "test_id",
  "suspect_at",
  "source",
  "feature_version",
  "selected_by",
  "error_type",
  "near_timeout",
  "duration_ms",
  "duration_z_score",
  "failed_tests_in_run",
  "failure_fraction_in_run",
  "run_attempt",
  "ci_retry_passed",
  "is_default_branch",
  "same_commit_flip",
  "fail_rate_last_50",
  "flip_count_50",
  "duration_cv",
  "consecutive_passes_before",
  "retry_pass_rate",
  "same_signature_seen_before",
  "days_since_last_failure",
  "runs_in_history",
  "rerun_n",
  "rerun_failures",
  "label_flaky",
] as const;

const OBSERVATIONS_CTE = `
  WITH observations AS MATERIALIZED (
    SELECT
      runs.id AS workflow_run_row_id,
      runs.installation_id,
      runs.repository_id,
      runs.github_run_id,
      runs.run_attempt,
      runs.started_at,
      runs.commit_sha,
      runs.branch,
      cases.suite_name,
      cases.class_name,
      cases.test_name,
      CASE
        WHEN bool_or(cases.status = 'failed') THEN 'failed'
        WHEN bool_or(cases.status = 'passed') THEN 'passed'
        ELSE 'skipped'
      END AS status,
      avg(cases.duration_ms)::double precision AS duration_ms,
      max(cases.failure_message) FILTER (WHERE cases.status = 'failed') AS error_message
    FROM workflow_runs AS runs
    JOIN junit_reports AS reports ON reports.workflow_run_id = runs.id
    JOIN junit_test_cases AS cases ON cases.report_id = reports.id
    GROUP BY
      runs.id,
      runs.installation_id,
      runs.repository_id,
      runs.github_run_id,
      runs.run_attempt,
      runs.started_at,
      runs.commit_sha,
      runs.branch,
      cases.suite_name,
      cases.class_name,
      cases.test_name
  )
`;

const CANDIDATES_QUERY = `
  ${OBSERVATIONS_CTE}
  SELECT
    candidate.*,
    CASE
      WHEN EXISTS (
        SELECT 1
        FROM observations AS later_attempt
        WHERE later_attempt.installation_id = candidate.installation_id
          AND later_attempt.repository_id = candidate.repository_id
          AND later_attempt.github_run_id = candidate.github_run_id
          AND later_attempt.run_attempt > candidate.run_attempt
          AND later_attempt.suite_name IS NOT DISTINCT FROM candidate.suite_name
          AND later_attempt.class_name IS NOT DISTINCT FROM candidate.class_name
          AND later_attempt.test_name = candidate.test_name
      ) THEN CASE
        WHEN EXISTS (
          SELECT 1
          FROM observations AS later_pass
          WHERE later_pass.installation_id = candidate.installation_id
            AND later_pass.repository_id = candidate.repository_id
            AND later_pass.github_run_id = candidate.github_run_id
            AND later_pass.run_attempt > candidate.run_attempt
            AND later_pass.suite_name IS NOT DISTINCT FROM candidate.suite_name
            AND later_pass.class_name IS NOT DISTINCT FROM candidate.class_name
            AND later_pass.test_name = candidate.test_name
            AND later_pass.status = 'passed'
        ) THEN 1
        ELSE 0
      END
      ELSE NULL
    END AS ci_retry_passed,
    coalesce((
      SELECT jsonb_agg(
        jsonb_build_object(
          'test_id', history.test_name,
          'suite_name', history.suite_name,
          'class_name', history.class_name,
          'test_name', history.test_name,
          'status', history.status,
          'duration_ms', history.duration_ms,
          'error_message', history.error_message,
          'started_at', history.started_at,
          'commit_sha', history.commit_sha,
          'branch', history.branch,
          'run_id', history.github_run_id,
          'run_attempt', history.run_attempt
        )
        ORDER BY history.started_at DESC, history.run_attempt DESC, history.workflow_run_row_id DESC
      )
      FROM (
        SELECT previous.*
        FROM observations AS previous
        WHERE previous.installation_id = candidate.installation_id
          AND previous.repository_id = candidate.repository_id
          AND previous.suite_name IS NOT DISTINCT FROM candidate.suite_name
          AND previous.class_name IS NOT DISTINCT FROM candidate.class_name
          AND previous.test_name = candidate.test_name
          AND previous.started_at < candidate.started_at
        ORDER BY previous.started_at DESC, previous.run_attempt DESC, previous.workflow_run_row_id DESC
        LIMIT 50
      ) AS history
    ), '[]'::jsonb) AS history
  FROM observations AS candidate
  WHERE candidate.status = 'failed'
    AND candidate.started_at IS NOT NULL
  ORDER BY candidate.started_at DESC, candidate.workflow_run_row_id DESC, candidate.test_name
  LIMIT $1
`;

const RUN_RESULTS_QUERY = `
  ${OBSERVATIONS_CTE}
  SELECT
    observations.workflow_run_row_id,
    jsonb_agg(
      jsonb_build_object(
        'test_id', observations.test_name,
        'suite_name', observations.suite_name,
        'class_name', observations.class_name,
        'test_name', observations.test_name,
        'status', observations.status,
        'duration_ms', observations.duration_ms,
        'error_message', observations.error_message,
        'started_at', observations.started_at,
        'commit_sha', observations.commit_sha,
        'branch', observations.branch,
        'run_id', observations.github_run_id,
        'run_attempt', observations.run_attempt
      )
      ORDER BY observations.suite_name, observations.class_name, observations.test_name
    ) AS results
  FROM observations
  WHERE observations.workflow_run_row_id = ANY($1::bigint[])
  GROUP BY observations.workflow_run_row_id
`;

type ExportOptions = {
  pool: Pool;
  outputFile: string;
  limit?: number;
};

function testId(suiteName: string | null, className: string | null, testName: string): string {
  return createHash("sha256")
    .update(JSON.stringify([suiteName, className, testName]))
    .digest("hex");
}

function normalizeRunResult(row: Record<string, unknown>) {
  return {
    ...row,
    test_id: testId(
      typeof row.suite_name === "string" ? row.suite_name : null,
      typeof row.class_name === "string" ? row.class_name : null,
      String(row.test_name),
    ),
    started_at: row.started_at instanceof Date
      ? row.started_at.toISOString()
      : new Date(String(row.started_at)).toISOString(),
  };
}

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  const text = value instanceof Date ? value.toISOString() : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function serializeDataset(rows: Array<Record<string, unknown>>): string {
  return [
    datasetColumns.join(","),
    ...rows.map((row) => datasetColumns.map((column) => csvCell(row[column])).join(",")),
  ].join("\r\n") + "\r\n";
}

export async function exportActualCiPackets({
  pool,
  outputFile,
  limit = 6000,
}: ExportOptions): Promise<number> {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new Error("Export limit must be a positive safe integer.");
  }

  const client = await pool.connect();
  let transactionStarted = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    transactionStarted = true;
    const candidatesResult = await client.query(CANDIDATES_QUERY, [limit]);
    const candidates = candidatesResult.rows;
    const workflowRunIds = [...new Set(candidates.map((candidate) => String(candidate.workflow_run_row_id)))];
    const runResults = workflowRunIds.length
      ? await client.query(RUN_RESULTS_QUERY, [workflowRunIds])
      : { rows: [] };
    const resultsByRun = new Map(
      runResults.rows.map((row) => [String(row.workflow_run_row_id), row.results]),
    );

    const rows = candidates.map((candidate) => {
      const currentResults = resultsByRun.get(String(candidate.workflow_run_row_id)) ?? [];
      const run = currentResults.map(normalizeRunResult);
      const history = (candidate.history ?? []).map(normalizeRunResult);
      const suspect = normalizeRunResult({
        ...candidate,
        test_name: candidate.test_name,
      });
      const packet = buildPacket(
        suspect,
        run,
        history,
        {
          repo_id: candidate.repository_id,
          run_id: candidate.github_run_id,
          run_attempt: candidate.run_attempt,
          default_branch: null,
          ci_retry_passed: candidate.ci_retry_passed,
        },
      );
      return {
        sample_id: packet.packet_id,
        repo_id: packet.repo_id,
        test_id: packet.test_id,
        suspect_at: packet.suspect_at,
        source: "actual_ci",
        feature_version: packet.feature_version,
        selected_by: "all_failed_tests",
        ...packet.features,
        rerun_n: null,
        rerun_failures: null,
        label_flaky: null,
      };
    });

    await client.query("COMMIT");
    transactionStarted = false;

    const absoluteOutput = path.resolve(outputFile);
    await mkdir(path.dirname(absoluteOutput), { recursive: true });
    await writeFile(absoluteOutput, serializeDataset(rows), "utf8");
    return rows.length;
  } catch (error) {
    if (transactionStarted) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        if (error instanceof Error) {
          Object.assign(error, { rollbackError });
        }
      }
    }
    throw error;
  } finally {
    client.release();
  }
}

function parseArguments(args: string[]): { outputFile: string; limit: number } {
  let outputFile = path.resolve("datasets", "suspect_samples.actual.csv");
  let limit = 6000;
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--output" && args[index + 1]) {
      outputFile = path.resolve(args[++index]);
    } else if (args[index] === "--limit" && args[index + 1]) {
      limit = Number(args[++index]);
    } else {
      throw new Error(`Unknown or incomplete argument: ${args[index]}`);
    }
  }
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new Error("--limit must be a positive safe integer.");
  }
  return { outputFile, limit };
}

async function main(): Promise<void> {
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is required to export actual CI observations.");
  }
  const options = parseArguments(process.argv.slice(2));
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const count = await exportActualCiPackets({ pool, ...options });
    console.info(`Exported ${count} actual CI failure samples to ${options.outputFile}.`);
    console.info("Rerun counts and flaky labels are blank until real controlled reruns are recorded.");
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    console.error("Could not export actual CI samples:", error);
    process.exitCode = 1;
  });
}
