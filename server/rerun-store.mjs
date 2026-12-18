import crypto from "node:crypto";

const PACKET_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EXECUTION_STATUSES = new Set([
  "passed",
  "failed",
  "timed_out",
  "setup_failed",
  "unsupported",
]);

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

export function createRerunStore(pool, { now = () => new Date() } = {}) {
  if (!pool || typeof pool.connect !== "function" || typeof pool.query !== "function") {
    throw new Error("A PostgreSQL pool is required for rerun state.");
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
          suspects.test_name
        FROM investigation_jobs AS jobs
        LEFT JOIN workflow_runs AS runs
          ON runs.installation_id = jobs.installation_id
          AND runs.repository_id::text = jobs.packet->>'repo_id'
          AND runs.github_run_id::text = jobs.packet->>'run_id'
        LEFT JOIN test_suspect_detections AS suspects
          ON suspects.workflow_run_id = runs.id
          AND suspects.test_key = jobs.packet->>'test_id'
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
        `INSERT INTO rerun_executions (id, packet_id, attempt_number, worker_id, status)
         VALUES ($1, $2, $3, $4, 'running')`,
        [executionId, packetId, attemptNumber, workerId],
      );
      return {
        status: "claimed",
        executionId,
        attemptNumber,
        context: {
          packetId,
          installationId: Number(row.installation_id),
          packet: row.packet,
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

  async function completeExecution({
    executionId,
    packetId,
    workerId,
    status,
    exitCode,
    durationMs,
    outputExcerpt,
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
           output_excerpt = $7, error_message = $8, completed_at = $9
         WHERE id = $1 AND packet_id = $2 AND worker_id = $3 AND status = 'running'`,
        [
          executionId,
          packetId,
          workerId,
          status,
          exitCode,
          durationMs,
          outputExcerpt,
          errorMessage,
          currentTime,
        ],
      );
      if (execution.rowCount !== 1) throw new Error("Rerun lease was lost before completion.");
      const jobStatus = status === "passed" || status === "failed" || status === "timed_out"
        ? "completed"
        : "failed";
      const job = await client.query(
        `UPDATE investigation_jobs
         SET status = $3, lease_owner = NULL, lease_expires_at = NULL
         WHERE packet_id = $1 AND status = 'leased' AND lease_owner = $2`,
        [packetId, workerId, jobStatus],
      );
      if (job.rowCount !== 1) throw new Error("Rerun lease was lost before job completion.");
      return { jobStatus };
    });
  }

  return {
    tryStartLease,
    renewLease,
    reclaimExpiredLeases,
    saveEnvironment,
    completeExecution,
  };
}
