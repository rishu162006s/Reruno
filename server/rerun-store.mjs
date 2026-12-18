import crypto from "node:crypto";
import {
  getFailureComparisonCandidates,
  normalizeFailureSignature,
} from "./failure-signature.mjs";
import { classifyCampaign, diagnoseCampaignCause } from "./campaign-analysis.mjs";

const PACKET_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EXECUTION_STATUSES = new Set([
  "passed",
  "failed",
  "timed_out",
  "oom_killed",
  "resource_limited",
  "infrastructure_failed",
  "setup_failed",
  "unsupported",
]);
const DEFAULT_CAMPAIGN_POLICY = Object.freeze({
  baselineRuns: 50,
  extendedBaselineRuns: 50,
  perturbationRuns: 80,
});

export function selectUcb1Arm(armStats) {
  if (!Array.isArray(armStats) || !armStats.length) {
    throw new Error("At least one perturbation arm is required.");
  }
  const neverAttempted = armStats
    .filter((arm) => arm.attemptCount === 0)
    .sort((left, right) => left.attemptCount - right.attemptCount ||
      left.key.localeCompare(right.key));
  if (neverAttempted.length) return neverAttempted[0].key;

  const validArms = armStats.filter((arm) => arm.validCount > 0);
  if (!validArms.length) {
    return [...armStats].sort((left, right) =>
      left.attemptCount - right.attemptCount || left.key.localeCompare(right.key))[0].key;
  }
  const totalValid = validArms.reduce((sum, arm) => sum + arm.validCount, 0);
  return validArms.sort((left, right) => {
    const leftScore = left.rewardCount / left.validCount +
      Math.sqrt(2 * Math.log(totalValid) / left.validCount);
    const rightScore = right.rewardCount / right.validCount +
      Math.sqrt(2 * Math.log(totalValid) / right.validCount);
    return rightScore - leftScore || left.key.localeCompare(right.key);
  })[0].key;
}

function failureFingerprint(samples) {
  const signatures = samples
    .filter((sample) => getFailureComparisonCandidates(sample).length > 0)
    .map((sample) => normalizeFailureSignature({
      type: sample.type,
      message: sample.message,
      details: sample.details,
    }))
    .filter(Boolean);
  return signatures.length
    ? crypto.createHash("sha256").update(signatures.join("\n")).digest("hex")
    : null;
}

async function transaction(pool, action) {
  const client = await pool.connect();
  let started = false;
  try {
    await client.query("BEGIN");
    started = true;
    const result = await action(client);
    await client.query("COMMIT");
    started = false;
    return result;
  } catch (error) {
    if (started) {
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

function validatePacketId(packetId) {
  if (typeof packetId !== "string" || !PACKET_ID_PATTERN.test(packetId)) {
    throw new Error("A valid investigation packet ID is required.");
  }
}

export function createRerunStore(pool, {
  now = () => new Date(),
  campaignPolicy = DEFAULT_CAMPAIGN_POLICY,
} = {}) {
  if (!pool || typeof pool.connect !== "function" || typeof pool.query !== "function") {
    throw new Error("A PostgreSQL pool is required for rerun state.");
  }
  const policy = { ...DEFAULT_CAMPAIGN_POLICY, ...campaignPolicy };
  if (!Number.isSafeInteger(policy.baselineRuns) || policy.baselineRuns < 1 ||
      !Number.isSafeInteger(policy.extendedBaselineRuns) || policy.extendedBaselineRuns < 0 ||
      !Number.isSafeInteger(policy.perturbationRuns) || policy.perturbationRuns < 0) {
    throw new Error("Invalid rerun campaign policy.");
  }

  async function tryStartLease(packetId, workerId, leaseDurationMs) {
    validatePacketId(packetId);
    if (!workerId || typeof workerId !== "string" ||
        !Number.isSafeInteger(leaseDurationMs) || leaseDurationMs < 1000) {
      throw new Error("A worker ID and valid lease duration are required.");
    }
    const currentTime = now();
    const leaseExpiresAt = new Date(currentTime.getTime() + leaseDurationMs);
    return transaction(pool, async (client) => {
      const selected = await client.query(
        `SELECT
          jobs.packet_id,
          jobs.installation_id,
          jobs.packet,
          jobs.probability,
          jobs.model_version,
          jobs.status,
          jobs.lease_owner,
          jobs.lease_expires_at,
          runs.repository_full_name,
          runs.commit_sha,
          suspects.suite_name,
          suspects.class_name,
          suspects.test_name,
          COALESCE(failures.samples, '[]'::jsonb) AS failure_samples
        FROM investigation_jobs AS jobs
        LEFT JOIN workflow_runs AS runs
          ON runs.installation_id = jobs.installation_id
          AND runs.repository_id::text = jobs.packet->>'repo_id'
          AND runs.github_run_id::text = jobs.packet->>'run_id'
          AND (jobs.packet->>'run_attempt' IS NULL OR
            runs.run_attempt::text = jobs.packet->>'run_attempt')
        LEFT JOIN test_suspect_detections AS suspects
          ON suspects.workflow_run_id = runs.id
          AND suspects.test_key = jobs.packet->>'test_id'
        LEFT JOIN LATERAL (
          SELECT jsonb_agg(jsonb_build_object(
            'type', cases.failure_type,
            'message', cases.failure_message,
            'details', cases.failure_details
          ) ORDER BY reports.id, cases.id) AS samples
          FROM junit_reports AS reports
          JOIN junit_test_cases AS cases ON cases.report_id = reports.id
          WHERE reports.workflow_run_id = runs.id
            AND cases.status = 'failed'
            AND cases.test_name = suspects.test_name
            AND cases.suite_name IS NOT DISTINCT FROM suspects.suite_name
            AND cases.class_name IS NOT DISTINCT FROM suspects.class_name
        ) AS failures ON true
        WHERE jobs.packet_id = $1
        FOR UPDATE OF jobs`,
        [packetId],
      );
      if (!selected.rowCount) return { status: "missing" };
      const row = selected.rows[0];
      if (row.status === "completed" || row.status === "failed") {
        return { status: "terminal", jobStatus: row.status };
      }
      if (row.status === "waiting_for_quota") return { status: "not_admitted" };
      if (row.status === "leased" &&
          row.lease_expires_at &&
          new Date(row.lease_expires_at).getTime() > currentTime.getTime()) {
        return {
          status: "busy",
          leaseExpiresAt: new Date(row.lease_expires_at).toISOString(),
        };
      }

      if (row.status === "leased" && row.lease_owner) {
        await client.query(
          `UPDATE rerun_executions
           SET status = 'abandoned', completed_at = $3,
             error_message = 'Worker lease expired before completion.'
           WHERE packet_id = $1 AND worker_id = $2 AND status = 'running'`,
          [packetId, row.lease_owner, currentTime],
        );
      }

      const campaignResult = await client.query(
        "SELECT * FROM rerun_campaigns WHERE packet_id = $1 FOR UPDATE",
        [packetId],
      );
      let campaign = campaignResult.rows[0];
      const failureSamples = Array.isArray(row.failure_samples) ? row.failure_samples : [];
      if (!campaign) {
        const fingerprint = failureFingerprint(failureSamples);
        const created = await client.query(
          `INSERT INTO rerun_campaigns (
            packet_id, stage, baseline_target, extended_baseline_target,
            perturbation_target, original_failure_fingerprint, config
          ) VALUES ($1, 'baseline', $2, $3, $4, $5, $6::jsonb)
          RETURNING *`,
          [
            packetId,
            policy.baselineRuns,
            policy.extendedBaselineRuns,
            policy.perturbationRuns,
            fingerprint,
            JSON.stringify({ policy }),
          ],
        );
        campaign = created.rows[0];
      }
      if (campaign.stage === "completed" || campaign.stage === "failed") {
        return { status: "terminal", campaignStage: campaign.stage, outcome: campaign.outcome };
      }

      const attempts = await client.query(
        "SELECT COALESCE(max(attempt_number), 0) + 1 AS attempt_number FROM rerun_executions WHERE packet_id = $1",
        [packetId],
      );
      const attemptNumber = Number(attempts.rows[0].attempt_number);
      const executionId = crypto.randomUUID();
      await client.query(
        `UPDATE investigation_jobs
         SET status = 'leased', lease_owner = $2, lease_expires_at = $3
         WHERE packet_id = $1`,
        [packetId, workerId, leaseExpiresAt],
      );
      await client.query(
        `INSERT INTO rerun_executions (id, packet_id, attempt_number, worker_id, stage, status)
         VALUES ($1, $2, $3, $4, $5, 'running')`,
        [executionId, packetId, attemptNumber, workerId, campaign.stage],
      );
      return {
        status: "claimed",
        executionId,
        attemptNumber,
        context: {
          packetId,
          installationId: Number(row.installation_id),
          packet: row.packet,
          stage: campaign.stage,
          campaignPolicy: policy,
          originalFailureFingerprint: campaign.original_failure_fingerprint,
          failureSamples,
          prediction: {
            packet_id: row.packet_id,
            probability: Number(row.probability),
            model_version: row.model_version,
          },
          repositoryFullName: row.repository_full_name,
          commitSha: row.commit_sha,
          suiteName: row.suite_name,
          className: row.class_name,
          testName: row.test_name,
        },
      };
    });
  }

  async function renewLease(packetId, workerId, leaseDurationMs) {
    validatePacketId(packetId);
    const result = await pool.query(
      `UPDATE investigation_jobs
       SET lease_expires_at = $3
       WHERE packet_id = $1 AND status = 'leased' AND lease_owner = $2`,
      [packetId, workerId, new Date(now().getTime() + leaseDurationMs)],
    );
    return result.rowCount === 1;
  }

  async function reclaimExpiredLeases() {
    const currentTime = now();
    return transaction(pool, async (client) => {
      const expired = await client.query(
        `SELECT packet_id, lease_owner
         FROM investigation_jobs
         WHERE status = 'leased' AND lease_expires_at <= $1
         FOR UPDATE SKIP LOCKED`,
        [currentTime],
      );
      for (const row of expired.rows) {
        await client.query(
          `UPDATE rerun_executions
           SET status = 'abandoned', completed_at = $3,
             error_message = 'Worker lease expired before completion.'
           WHERE packet_id = $1 AND worker_id = $2 AND status = 'running'`,
          [row.packet_id, row.lease_owner, currentTime],
        );
      }
      if (!expired.rowCount) return 0;
      await client.query(
        `UPDATE investigation_jobs
         SET status = 'queued', lease_owner = NULL, lease_expires_at = NULL,
           dispatched_at = NULL
         WHERE packet_id = ANY($1::uuid[])`,
        [expired.rows.map((row) => row.packet_id)],
      );
      return expired.rowCount;
    });
  }

  async function saveEnvironment(executionId, workerId, environment) {
    const result = await pool.query(
      `UPDATE rerun_executions
       SET repository_full_name = $3, commit_sha = $4, test_name = $5,
         test_command = $6, lockfile_name = $7, lockfile_sha256 = $8,
         package_json_sha256 = $9, image_cache_key = $10, dependency_image = $11,
         node_version = $12, npm_version = $13, dependencies = $14::jsonb
       WHERE id = $1 AND worker_id = $2 AND status = 'running'`,
      [
        executionId,
        workerId,
        environment.repositoryFullName,
        environment.commitSha,
        environment.testName,
        environment.testCommand,
        environment.lockfileName,
        environment.lockfileSha256,
        environment.packageJsonSha256,
        environment.imageCacheKey,
        environment.dependencyImage,
        environment.nodeVersion,
        environment.npmVersion,
        JSON.stringify(environment.dependencies),
      ],
    );
    if (result.rowCount !== 1) {
      const error = new Error("Rerun lease was lost before environment recording.");
      error.name = "AbortError";
      throw error;
    }
  }

  async function selectPerturbationArm({
    executionId,
    packetId,
    workerId,
    availableArms,
  }) {
    validatePacketId(packetId);
    if (!Array.isArray(availableArms) || !availableArms.length ||
        availableArms.some((arm) => typeof arm !== "string" || !arm)) {
      throw new Error("Available perturbation arms are required.");
    }
    return transaction(pool, async (client) => {
      const current = await client.query(
        `SELECT execution.stage, execution.perturbation_arm, campaign.stage AS campaign_stage
         FROM rerun_executions AS execution
         JOIN rerun_campaigns AS campaign ON campaign.packet_id = execution.packet_id
         WHERE execution.id = $1 AND execution.packet_id = $2
           AND execution.worker_id = $3 AND execution.status = 'running'
         FOR UPDATE OF execution, campaign`,
        [executionId, packetId, workerId],
      );
      if (current.rowCount !== 1 || current.rows[0].stage !== "perturbation" ||
          current.rows[0].campaign_stage !== "perturbation") {
        throw new Error("The perturbation lease is no longer active.");
      }
      if (current.rows[0].perturbation_arm) return current.rows[0].perturbation_arm;

      const stats = await client.query(
        `SELECT perturbation_arm AS key,
          count(*)::integer AS attempt_count,
          count(*) FILTER (
            WHERE killed_by_limit = FALSE AND (
              status = 'passed' OR
              (status = 'failed' AND reproduced_original_failure = TRUE)
            )
          )::integer AS valid_count,
          count(*) FILTER (
            WHERE status = 'failed' AND reproduced_original_failure = TRUE
              AND killed_by_limit = FALSE
          )::integer AS reward_count
         FROM rerun_executions
         WHERE packet_id = $1 AND stage = 'perturbation'
           AND perturbation_arm = ANY($2::text[])
         GROUP BY perturbation_arm`,
        [packetId, availableArms],
      );
      const byKey = new Map(stats.rows.map((row) => [row.key, {
        key: row.key,
        attemptCount: Number(row.attempt_count),
        validCount: Number(row.valid_count),
        rewardCount: Number(row.reward_count),
      }]));
      const arms = [...new Set(availableArms)].map((key) => byKey.get(key) ?? {
        key,
        attemptCount: 0,
        validCount: 0,
        rewardCount: 0,
      });
      const selectedArm = selectUcb1Arm(arms);
      await client.query(
        `UPDATE rerun_executions
         SET perturbation_arm = $3
         WHERE id = $1 AND packet_id = $2 AND worker_id = $4 AND status = 'running'`,
        [executionId, packetId, selectedArm, workerId],
      );
      return selectedArm;
    });
  }

  async function saveExecutionConfig(executionId, workerId, executionConfig) {
    const result = await pool.query(
      `UPDATE rerun_executions
       SET perturbation_config = $3::jsonb, execution_config = $3::jsonb,
         test_command = $4
       WHERE id = $1 AND worker_id = $2 AND status = 'running'`,
      [executionId, workerId, JSON.stringify(executionConfig), executionConfig.testCommand],
    );
    if (result.rowCount !== 1) {
      const error = new Error("Rerun lease was lost before execution configuration recording.");
      error.name = "AbortError";
      throw error;
    }
  }

  async function completeExecution({
    executionId,
    packetId,
    workerId,
    status,
    exitCode,
    durationMs,
    outputExcerpt,
    outputTruncated = false,
    killedByLimit = false,
    killReason = null,
    reproducedOriginalFailure = null,
    failureEvidence = null,
    errorMessage = null,
  }) {
    if (!EXECUTION_STATUSES.has(status)) {
      throw new Error("Invalid rerun execution status.");
    }
    validatePacketId(packetId);
    const currentTime = now();
    return transaction(pool, async (client) => {
      const execution = await client.query(
        `UPDATE rerun_executions
         SET status = $4, exit_code = $5, duration_ms = $6,
           output_excerpt = $7, output_truncated = $8, killed_by_limit = $9,
           kill_reason = $10, reproduced_original_failure = $11,
           failure_signature_hash = $12, failure_type = $13,
           failure_message = $14, stack_trace = $15,
           error_message = $16, completed_at = $17
         WHERE id = $1 AND packet_id = $2 AND worker_id = $3 AND status = 'running'
         RETURNING stage`,
        [
          executionId,
          packetId,
          workerId,
          status,
          exitCode,
          durationMs,
          outputExcerpt,
          outputTruncated,
          killedByLimit,
          killReason,
          reproducedOriginalFailure,
          failureEvidence?.signatureHash ?? null,
          failureEvidence?.type ?? null,
          failureEvidence?.message ?? null,
          failureEvidence?.stackTrace ?? null,
          errorMessage,
          currentTime,
        ],
      );
      if (execution.rowCount !== 1) throw new Error("Rerun lease was lost before completion.");
      const campaignResult = await client.query(
        "SELECT * FROM rerun_campaigns WHERE packet_id = $1 FOR UPDATE",
        [packetId],
      );
      if (campaignResult.rowCount !== 1) throw new Error("Rerun campaign state is missing.");
      const campaign = campaignResult.rows[0];
      if (execution.rows[0].stage !== campaign.stage) {
        throw new Error("Rerun execution stage does not match its campaign.");
      }
      if (status === "failed" && reproducedOriginalFailure === true && failureEvidence?.signatureHash) {
        await client.query(
          `INSERT INTO rerun_failure_clusters (
            packet_id, signature_hash, failure_type, failure_message, stack_trace
          ) VALUES ($1, $2, $3, $4, $5)
          ON CONFLICT (packet_id, signature_hash) DO UPDATE SET
            occurrences = rerun_failure_clusters.occurrences + 1,
            failure_type = COALESCE(rerun_failure_clusters.failure_type, EXCLUDED.failure_type),
            stack_trace = CASE
              WHEN rerun_failure_clusters.stack_trace = '' THEN EXCLUDED.stack_trace
              ELSE rerun_failure_clusters.stack_trace
            END,
            last_seen_at = now()`,
          [
            packetId,
            failureEvidence.signatureHash,
            failureEvidence.type ?? null,
            failureEvidence.message || "Original CI failure",
            failureEvidence.stackTrace ?? "",
          ],
        );
      }
      const terminalFailure = status === "setup_failed" ||
        status === "unsupported" || status === "infrastructure_failed";
      const advanced = await client.query(
        `UPDATE rerun_campaigns
         SET baseline_attempts = baseline_attempts +
               CASE WHEN stage = 'baseline' AND $2 = 'baseline' THEN 1 ELSE 0 END,
             baseline_failures = baseline_failures +
               CASE WHEN stage = 'baseline' AND $2 = 'baseline' AND $3 = 'failed' AND $5 THEN 1 ELSE 0 END,
             extended_baseline_attempts = extended_baseline_attempts +
               CASE WHEN stage = 'extended_baseline' AND $2 = 'extended_baseline' THEN 1 ELSE 0 END,
             extended_baseline_failures = extended_baseline_failures +
               CASE WHEN stage = 'extended_baseline' AND $2 = 'extended_baseline' AND $3 = 'failed' AND $5 THEN 1 ELSE 0 END,
             perturbation_attempts = perturbation_attempts +
               CASE WHEN stage = 'perturbation' AND $2 = 'perturbation' THEN 1 ELSE 0 END,
             updated_at = $4
         WHERE packet_id = $1
         RETURNING *`,
        [packetId, campaign.stage, status, currentTime, reproducedOriginalFailure === true],
      );
      let updatedCampaign = advanced.rows[0];
      let campaignComplete = false;
      let jobStatus;
      if (terminalFailure) {
        updatedCampaign = (await client.query(
          `UPDATE rerun_campaigns
           SET stage = 'failed', outcome = 'failing', confidence = 'suspected',
             outcome_reason = $2, updated_at = $3
           WHERE packet_id = $1 RETURNING *`,
          [packetId, status, currentTime],
        )).rows[0];
        campaignComplete = true;
        jobStatus = "failed";
      } else if (campaign.stage === "baseline" &&
          Number(updatedCampaign.baseline_attempts) >= Number(updatedCampaign.baseline_target)) {
        if (Number(updatedCampaign.baseline_failures) > 0 &&
            Number(updatedCampaign.extended_baseline_target) > 0) {
          updatedCampaign = (await client.query(
            `UPDATE rerun_campaigns SET stage = 'extended_baseline', updated_at = $2
             WHERE packet_id = $1 RETURNING *`,
            [packetId, currentTime],
          )).rows[0];
        } else if (Number(updatedCampaign.baseline_failures) === 0 &&
            Number(updatedCampaign.perturbation_target) > 0) {
          updatedCampaign = (await client.query(
            `UPDATE rerun_campaigns SET stage = 'perturbation', updated_at = $2
             WHERE packet_id = $1 RETURNING *`,
            [packetId, currentTime],
          )).rows[0];
        } else {
          campaignComplete = true;
        }
      } else if (campaign.stage === "extended_baseline" &&
          Number(updatedCampaign.extended_baseline_attempts) >=
            Number(updatedCampaign.extended_baseline_target)) {
        campaignComplete = true;
      } else if (campaign.stage === "perturbation" &&
          Number(updatedCampaign.perturbation_attempts) >=
            Number(updatedCampaign.perturbation_target)) {
        campaignComplete = true;
      }

      if (campaignComplete && !terminalFailure) {
        const evidence = await client.query(
          `SELECT stage, perturbation_arm AS "perturbationArm", status,
              reproduced_original_failure AS "reproducedOriginalFailure",
              killed_by_limit AS "killedByLimit"
           FROM rerun_executions WHERE packet_id = $1`,
          [packetId],
        );
        const executions = evidence.rows;
        const verdict = classifyCampaign(executions);
        const diagnosis = diagnoseCampaignCause(executions);
        updatedCampaign = (await client.query(
          `UPDATE rerun_campaigns
           SET stage = 'completed', outcome = $2, confidence = $3,
             outcome_reason = $4, suspected_cause = $5, confirmed_cause = $6,
             diagnosis_evidence = $7::jsonb, updated_at = $8
           WHERE packet_id = $1 RETURNING *`,
          [
            packetId,
            verdict.outcome,
            verdict.confidence,
            verdict.reason,
            diagnosis.suspectedCause,
            diagnosis.confirmedCause,
            JSON.stringify(diagnosis.evidence),
            currentTime,
          ],
        )).rows[0];
      }
      if (!campaignComplete) {
        jobStatus = "queued";
      } else if (!jobStatus) {
        jobStatus = "completed";
      }
      const job = await client.query(
        `UPDATE investigation_jobs
         SET status = $3, lease_owner = NULL, lease_expires_at = NULL,
           dispatched_at = CASE WHEN $3 = 'queued' THEN NULL ELSE dispatched_at END
         WHERE packet_id = $1 AND status = 'leased' AND lease_owner = $2`,
        [packetId, workerId, jobStatus],
      );
      if (job.rowCount !== 1) throw new Error("Rerun lease was lost before job completion.");
      return {
        jobStatus,
        campaignStage: updatedCampaign.stage,
        campaignOutcome: updatedCampaign.outcome,
      };
    });
  }

  async function listCampaignReports({ repositoryFullName, installationIds, limit = 50 }) {
    if (!installationIds.length) return [];
    const safeLimit = Number.isSafeInteger(limit) ? Math.min(Math.max(limit, 1), 100) : 50;
    const result = await pool.query(
      `SELECT
        campaign.packet_id::text AS "packetId",
        campaign.stage,
        campaign.outcome,
        campaign.outcome_reason AS "outcomeReason",
        campaign.confidence,
        campaign.suspected_cause AS "suspectedCause",
        campaign.confirmed_cause AS "confirmedCause",
        campaign.diagnosis_evidence AS "diagnosisEvidence",
        campaign.baseline_attempts AS "baselineAttempts",
        campaign.baseline_failures AS "baselineFailures",
        campaign.extended_baseline_attempts AS "extendedBaselineAttempts",
        campaign.extended_baseline_failures AS "extendedBaselineFailures",
        campaign.perturbation_attempts AS "perturbationAttempts",
        campaign.created_at AS "createdAt",
        campaign.updated_at AS "updatedAt",
        runs.github_run_id::text AS "runId",
        runs.commit_sha AS "commitSha",
        runs.workflow_name AS "workflowName",
        runs.run_url AS "runUrl",
        suspects.test_name AS "testName",
        COALESCE(execution_stats.valid_runs, 0)::integer AS "validRuns",
        COALESCE(execution_stats.passed_runs, 0)::integer AS "passedRuns",
        COALESCE(execution_stats.reproduced_runs, 0)::integer AS "reproducedRuns",
        COALESCE(execution_stats.resource_limited_runs, 0)::integer AS "resourceLimitedRuns",
        COALESCE(
          (
            SELECT jsonb_agg(jsonb_build_object(
              'signatureHash', clusters.signature_hash,
              'type', clusters.failure_type,
              'message', clusters.failure_message,
              'stackTrace', clusters.stack_trace,
              'occurrences', clusters.occurrences,
              'firstSeenAt', clusters.first_seen_at,
              'lastSeenAt', clusters.last_seen_at
            ) ORDER BY clusters.occurrences DESC, clusters.failure_message)
            FROM rerun_failure_clusters AS clusters
            WHERE clusters.packet_id = campaign.packet_id
          ),
          '[]'::jsonb
        ) AS "failureClusters"
      FROM rerun_campaigns AS campaign
      JOIN investigation_jobs AS jobs ON jobs.packet_id = campaign.packet_id
      JOIN workflow_runs AS runs
        ON runs.installation_id = jobs.installation_id
        AND runs.repository_id::text = jobs.packet->>'repo_id'
        AND runs.github_run_id::text = jobs.packet->>'run_id'
      JOIN test_suspect_detections AS suspects
        ON suspects.workflow_run_id = runs.id
        AND suspects.test_key = jobs.packet->>'test_id'
      LEFT JOIN LATERAL (
        SELECT
          count(*) FILTER (
            WHERE killed_by_limit = FALSE AND (
              status = 'passed' OR
              (status = 'failed' AND reproduced_original_failure = TRUE)
            )
          ) AS valid_runs,
          count(*) FILTER (WHERE status = 'passed' AND killed_by_limit = FALSE) AS passed_runs,
          count(*) FILTER (
            WHERE status = 'failed' AND reproduced_original_failure = TRUE
              AND killed_by_limit = FALSE
          ) AS reproduced_runs,
          count(*) FILTER (WHERE killed_by_limit = TRUE) AS resource_limited_runs
        FROM rerun_executions AS executions
        WHERE executions.packet_id = campaign.packet_id
      ) AS execution_stats ON TRUE
      WHERE lower(runs.repository_full_name) = lower($1)
        AND jobs.installation_id = ANY($2::bigint[])
        AND (jobs.packet->>'run_attempt' IS NULL OR
          runs.run_attempt::text = jobs.packet->>'run_attempt')
      ORDER BY campaign.created_at DESC, campaign.packet_id
      LIMIT $3`,
      [repositoryFullName, installationIds, safeLimit],
    );
    return result.rows;
  }

  return {
    tryStartLease,
    renewLease,
    reclaimExpiredLeases,
    saveEnvironment,
    selectPerturbationArm,
    saveExecutionConfig,
    completeExecution,
    listCampaignReports,
  };
}
