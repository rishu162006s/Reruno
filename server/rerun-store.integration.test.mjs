import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";
import pg from "pg";
import { initializeReportSchema } from "./report-store.mjs";
import { createRerunStore } from "./rerun-store.mjs";

const databaseUrl = process.env.DATABASE_URL;

test("PostgreSQL rerun leases exclude concurrent workers and allow expired-lease takeover", {
  skip: !databaseUrl,
  timeout: 30_000,
}, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const installationId = crypto.randomInt(100_000_000_000, 200_000_000_000);
  const repositoryId = crypto.randomInt(200_000_000_000, 300_000_000_000);
  const runId = crypto.randomInt(300_000_000_000, 400_000_000_000);
  const packetId = crypto.randomUUID();
  const testKey = crypto.randomBytes(12).toString("hex");
  let now = new Date("2026-01-01T00:00:00.000Z");
  const rerunStore = createRerunStore(pool, { now: () => new Date(now) });
  let schemaReady = false;
  let workflowRunId;

  try {
    await initializeReportSchema(pool);
    schemaReady = true;
    await pool.query(
      "INSERT INTO investigation_quota_buckets (installation_id) VALUES ($1)",
      [installationId],
    );
    const run = await pool.query(
      `INSERT INTO workflow_runs (
        installation_id, repository_id, repository_full_name, github_run_id,
        run_attempt, commit_sha, status, conclusion, report_status, delivery_id
      ) VALUES ($1, $2, 'owner/repo', $3, 1, $4, 'completed', 'failure', 'available', $5)
      RETURNING id`,
      [installationId, repositoryId, runId, "a".repeat(40), crypto.randomUUID()],
    );
    workflowRunId = run.rows[0].id;
    await pool.query(
      `INSERT INTO test_suspect_detections (
        workflow_run_id, test_key, test_name, score, observation_count, evidence
      ) VALUES ($1, $2, 'flaky test', 80, 5, '{}'::jsonb)`,
      [workflowRunId, testKey],
    );
    const packet = {
      packet_id: packetId,
      repo_id: String(repositoryId),
      run_id: String(runId),
      test_id: testKey,
    };
    await pool.query(
      `INSERT INTO investigation_jobs (
        packet_id, installation_id, packet, probability, model_version, priority, status
      ) VALUES ($1, $2, $3::jsonb, 0.9, 'test-model', 100, 'queued')`,
      [packetId, installationId, JSON.stringify(packet)],
    );

    const first = await rerunStore.tryStartLease(packetId, "worker-one", 1000);
    assert.equal(first.status, "claimed");
    assert.equal(first.context.repositoryFullName, "owner/repo");
    assert.equal(first.context.commitSha, "a".repeat(40));
    assert.equal(first.context.testName, "flaky test");
    assert.equal((await rerunStore.tryStartLease(packetId, "worker-two", 1000)).status, "busy");
    assert.equal(await rerunStore.renewLease(packetId, "worker-one", 1000), true);

    now = new Date(now.getTime() + 2000);
    assert.equal(await rerunStore.reclaimExpiredLeases(), 1);
    const second = await rerunStore.tryStartLease(packetId, "worker-two", 1000);
    assert.equal(second.status, "claimed");
    assert.equal(second.attemptNumber, 2);
    await rerunStore.saveEnvironment(second.executionId, "worker-two", {
      repositoryFullName: "owner/repo",
      commitSha: "a".repeat(40),
      testName: "flaky test",
      testCommand: "npm test -- --run",
      lockfileName: "package-lock.json",
      lockfileSha256: "b".repeat(64),
      packageJsonSha256: "d".repeat(64),
      imageCacheKey: "c".repeat(64),
      dependencyImage: "reruno/deps:test",
      nodeVersion: "v20.0.0",
      npmVersion: "10.0.0",
      dependencies: [{ name: "vitest", version: "3.2.4" }],
    });
    await rerunStore.completeExecution({
      executionId: second.executionId,
      packetId,
      workerId: "worker-two",
      status: "passed",
      exitCode: 0,
      durationMs: 125,
      outputExcerpt: "1 test passed",
    });

    const persisted = await pool.query(
      `SELECT status, node_version, npm_version, dependencies
       FROM rerun_executions WHERE packet_id = $1 ORDER BY attempt_number`,
      [packetId],
    );
    assert.deepEqual(persisted.rows.map((row) => row.status), ["abandoned", "passed"]);
    assert.equal(persisted.rows[1].node_version, "v20.0.0");
    assert.deepEqual(persisted.rows[1].dependencies, [{ name: "vitest", version: "3.2.4" }]);
  } finally {
    if (schemaReady) {
      await pool.query("DELETE FROM rerun_executions WHERE packet_id = $1", [packetId]);
      await pool.query("DELETE FROM investigation_jobs WHERE packet_id = $1", [packetId]);
      if (workflowRunId) await pool.query("DELETE FROM workflow_runs WHERE id = $1", [workflowRunId]);
      await pool.query("DELETE FROM investigation_quota_buckets WHERE installation_id = $1", [installationId]);
    }
    await pool.end();
  }
});
