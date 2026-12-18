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
  const unmatchedPacketId = crypto.randomUUID();
  const banditPacketId = crypto.randomUUID();
  const testKey = crypto.randomBytes(12).toString("hex");
  let now = new Date("2026-01-01T00:00:00.000Z");
  const rerunStore = createRerunStore(pool, {
    now: () => new Date(now),
    campaignPolicy: { baselineRuns: 1, extendedBaselineRuns: 1, perturbationRuns: 2 },
  });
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
    const report = await pool.query(
      `INSERT INTO junit_reports (
        workflow_run_id, artifact_id, artifact_name, file_name, sha256, xml_content,
        tests_total, tests_passed, tests_failed, tests_skipped, tests_errors
      ) VALUES ($1, $2, 'rerun-fixture', 'results.xml', $3, '<testsuite/>', 1, 0, 1, 0, 1)
      RETURNING id`,
      [workflowRunId, runId, "e".repeat(64)],
    );
    await pool.query(
      `INSERT INTO junit_test_cases (
        report_id, test_name, status, failure_type, failure_message, failure_details
      ) VALUES ($1, 'flaky test', 'failed', 'AssertionError',
        'expected 2 to equal 3', 'AssertionError: expected 2 to equal 3')`,
      [report.rows[0].id],
    );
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
      run_attempt: 1,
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
    assert.equal(first.context.stage, "baseline");
    assert.match(first.context.originalFailureFingerprint, /^[a-f0-9]{64}$/);
    assert.equal(first.context.failureSamples.length, 1);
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
      status: "failed",
      exitCode: 1,
      durationMs: 125,
      outputExcerpt: "1 test passed",
      reproducedOriginalFailure: true,
      failureEvidence: {
        signatureHash: "f".repeat(64),
        type: "AssertionError",
        message: "expected 2 to equal 3",
        stackTrace: "at test (test.js:12:8)",
      },
    });

    const third = await rerunStore.tryStartLease(packetId, "worker-three", 1000);
    assert.equal(third.status, "claimed");
    assert.equal(third.attemptNumber, 3);
    assert.equal(third.context.stage, "extended_baseline");
    const completion = await rerunStore.completeExecution({
      executionId: third.executionId,
      packetId,
      workerId: "worker-three",
      status: "passed",
      exitCode: 0,
      durationMs: 130,
      outputExcerpt: "1 test passed",
      reproducedOriginalFailure: false,
    });
    assert.equal(completion.campaignOutcome, "flaky");

    const persisted = await pool.query(
      `SELECT status, node_version, npm_version, dependencies, reproduced_original_failure
       FROM rerun_executions WHERE packet_id = $1 ORDER BY attempt_number`,
      [packetId],
    );
    assert.deepEqual(persisted.rows.map((row) => row.status), ["abandoned", "failed", "passed"]);
    assert.equal(persisted.rows[1].node_version, "v20.0.0");
    assert.deepEqual(persisted.rows[1].dependencies, [{ name: "vitest", version: "3.2.4" }]);
    assert.equal(persisted.rows[1].reproduced_original_failure, true);
    const campaign = await pool.query(
      "SELECT stage, outcome, baseline_attempts, extended_baseline_attempts FROM rerun_campaigns WHERE packet_id = $1",
      [packetId],
    );
    assert.deepEqual(campaign.rows[0], {
      stage: "completed",
      outcome: "flaky",
      baseline_attempts: 1,
      extended_baseline_attempts: 1,
    });
    const campaignReports = await rerunStore.listCampaignReports({
      repositoryFullName: "owner/repo",
      installationIds: [installationId],
    });
    const persistedReport = campaignReports.find((item) => item.packetId === packetId);
    assert.equal(persistedReport.outcome, "flaky");
    assert.equal(persistedReport.failureClusters[0].occurrences, 1);
    assert.equal(persistedReport.failureClusters[0].stackTrace, "at test (test.js:12:8)");

    const unmatchedPacket = { ...packet, packet_id: unmatchedPacketId };
    await pool.query(
      `INSERT INTO investigation_jobs (
        packet_id, installation_id, packet, probability, model_version, priority, status
      ) VALUES ($1, $2, $3::jsonb, 0.9, 'test-model', 100, 'queued')`,
      [unmatchedPacketId, installationId, JSON.stringify(unmatchedPacket)],
    );
    const unmatchedBaseline = await rerunStore.tryStartLease(
      unmatchedPacketId,
      "unmatched-worker",
      1000,
    );
    const unmatchedCompletion = await rerunStore.completeExecution({
      executionId: unmatchedBaseline.executionId,
      packetId: unmatchedPacketId,
      workerId: "unmatched-worker",
      status: "failed",
      exitCode: 1,
      durationMs: 120,
      outputExcerpt: "TypeError: unrelated failure",
      reproducedOriginalFailure: false,
    });
    assert.equal(unmatchedCompletion.campaignStage, "perturbation");

    const banditPacket = { ...packet, packet_id: banditPacketId };
    await pool.query(
      `INSERT INTO investigation_jobs (
        packet_id, installation_id, packet, probability, model_version, priority, status
      ) VALUES ($1, $2, $3::jsonb, 0.9, 'test-model', 100, 'queued')`,
      [banditPacketId, installationId, JSON.stringify(banditPacket)],
    );
    const baseline = await rerunStore.tryStartLease(banditPacketId, "bandit-worker", 1000);
    await rerunStore.completeExecution({
      executionId: baseline.executionId,
      packetId: banditPacketId,
      workerId: "bandit-worker",
      status: "passed",
      exitCode: 0,
      durationMs: 120,
      outputExcerpt: "1 test passed",
      reproducedOriginalFailure: false,
    });

    const perturbationOne = await rerunStore.tryStartLease(
      banditPacketId,
      "bandit-worker",
      1000,
    );
    assert.equal(perturbationOne.context.stage, "perturbation");
    const firstArm = await rerunStore.selectPerturbationArm({
      executionId: perturbationOne.executionId,
      packetId: banditPacketId,
      workerId: "bandit-worker",
      availableArms: ["cpu_low", "cpu_high"],
    });
    await rerunStore.saveExecutionConfig(
      perturbationOne.executionId,
      "bandit-worker",
      { perturbationArm: firstArm, testCommand: "npm test -- --low-cpu" },
    );
    await rerunStore.completeExecution({
      executionId: perturbationOne.executionId,
      packetId: banditPacketId,
      workerId: "bandit-worker",
      status: "failed",
      exitCode: 1,
      durationMs: 120,
      outputExcerpt: "AssertionError: expected 2 to equal 3",
      reproducedOriginalFailure: true,
      failureEvidence: {
        signatureHash: "f".repeat(64),
        type: "AssertionError",
        message: "expected 2 to equal 3",
        stackTrace: "at test (test.js:12:8)",
      },
    });
    const perturbationTwo = await rerunStore.tryStartLease(
      banditPacketId,
      "bandit-worker",
      1000,
    );
    const secondArm = await rerunStore.selectPerturbationArm({
      executionId: perturbationTwo.executionId,
      packetId: banditPacketId,
      workerId: "bandit-worker",
      availableArms: ["cpu_low", "cpu_high"],
    });
    assert.notEqual(secondArm, firstArm);
    const banditCompletion = await rerunStore.completeExecution({
      executionId: perturbationTwo.executionId,
      packetId: banditPacketId,
      workerId: "bandit-worker",
      status: "passed",
      exitCode: 0,
      durationMs: 130,
      outputExcerpt: "1 test passed",
      reproducedOriginalFailure: false,
    });
    assert.equal(banditCompletion.campaignOutcome, "flaky");
    const arms = await pool.query(
      "SELECT perturbation_arm FROM rerun_executions WHERE packet_id = $1 AND stage = 'perturbation' ORDER BY attempt_number",
      [banditPacketId],
    );
    assert.deepEqual(arms.rows.map((row) => row.perturbation_arm), [firstArm, secondArm]);
  } finally {
    if (schemaReady) {
      await pool.query("DELETE FROM rerun_campaigns WHERE packet_id = ANY($1::uuid[])", [[packetId, unmatchedPacketId, banditPacketId]]);
      await pool.query("DELETE FROM rerun_executions WHERE packet_id = ANY($1::uuid[])", [[packetId, unmatchedPacketId, banditPacketId]]);
      await pool.query("DELETE FROM investigation_jobs WHERE packet_id = ANY($1::uuid[])", [[packetId, unmatchedPacketId, banditPacketId]]);
      if (workflowRunId) await pool.query("DELETE FROM workflow_runs WHERE id = $1", [workflowRunId]);
      await pool.query("DELETE FROM investigation_quota_buckets WHERE installation_id = $1", [installationId]);
    }
    await pool.end();
  }
});
