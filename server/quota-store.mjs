const CAPACITY = 50;
const REFILL_INTERVAL_MS = 2 * 60 * 60 * 1000;
const PACKET_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function validateInstallationId(value) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error("A valid GitHub installation ID is required for quota tracking.");
  }
}

function validateInvestigation({ installationId, packet, prediction }) {
  validateInstallationId(installationId);
  if (!packet || typeof packet.packet_id !== "string" ||
      !PACKET_ID_PATTERN.test(packet.packet_id) ||
      !prediction || prediction.packet_id !== packet.packet_id ||
      !Number.isFinite(prediction.probability) ||
      prediction.probability < 0 || prediction.probability > 1 ||
      typeof prediction.model_version !== "string" || !prediction.model_version) {
    throw new Error("A valid model prediction matching the packet is required.");
  }
}

function refill(bucket, now) {
  const lastRefillAt = new Date(bucket.last_refill_at);
  const intervals = Math.floor((now.getTime() - lastRefillAt.getTime()) / REFILL_INTERVAL_MS);
  const availableTokens = Math.min(CAPACITY, Number(bucket.available_tokens) + Math.max(0, intervals));
  const nextRefillAt = availableTokens === CAPACITY
    ? now
    : new Date(lastRefillAt.getTime() + Math.max(0, intervals) * REFILL_INTERVAL_MS);
  return { availableTokens, lastRefillAt: nextRefillAt };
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

async function ensureBucket(client, installationId, now) {
  await client.query(
    `INSERT INTO investigation_quota_buckets (installation_id, last_refill_at, updated_at)
     VALUES ($1, $2, $2)
     ON CONFLICT (installation_id) DO NOTHING`,
    [installationId, now],
  );
  const result = await client.query(
    `SELECT installation_id, capacity, available_tokens, refill_interval_seconds, last_refill_at
     FROM investigation_quota_buckets
     WHERE installation_id = $1
     FOR UPDATE`,
    [installationId],
  );
  return result.rows[0];
}

async function applyRefill(client, bucket, now) {
  const state = refill(bucket, now);
  await client.query(
    `UPDATE investigation_quota_buckets
     SET available_tokens = $2, last_refill_at = $3, updated_at = $4
     WHERE installation_id = $1`,
    [bucket.installation_id, state.availableTokens, state.lastRefillAt, now],
  );
  return { ...state, capacity: Number(bucket.capacity) };
}

async function promoteWaitingForInstallation(client, installationId, availableTokens, now) {
  if (availableTokens < 1) return [];
  const waiting = await client.query(
    `SELECT packet_id
     FROM investigation_jobs
     WHERE installation_id = $1 AND status = 'waiting_for_quota'
     ORDER BY probability DESC, created_at, packet_id
     FOR UPDATE SKIP LOCKED
     LIMIT $2`,
    [installationId, availableTokens],
  );
  if (!waiting.rowCount) return [];
  const packetIds = waiting.rows.map((row) => row.packet_id);
  await client.query(
    `UPDATE investigation_jobs
     SET status = 'queued', next_refill_at = NULL, admitted_at = $2
     WHERE packet_id = ANY($1::uuid[])`,
    [packetIds, now],
  );
  return packetIds;
}

export function createQuotaStore(pool, { now = () => new Date() } = {}) {
  if (!pool || typeof pool.connect !== "function") {
    throw new Error("A PostgreSQL pool is required for investigation quota tracking.");
  }

  async function reserveOrWait({ installationId, packet, prediction }) {
    validateInvestigation({ installationId, packet, prediction });
    const currentTime = now();
    return transaction(pool, async (client) => {
      const bucket = await ensureBucket(client, installationId, currentTime);
      const state = await applyRefill(client, bucket, currentTime);
      const existing = await client.query(
        "SELECT status FROM investigation_jobs WHERE packet_id = $1 FOR UPDATE",
        [packet.packet_id],
      );
      if (!existing.rowCount) {
        const nextRefillAt = new Date(state.lastRefillAt.getTime() + REFILL_INTERVAL_MS);
        const priority = 1 + Math.round((1 - prediction.probability) * 999);
        await client.query(
          `INSERT INTO investigation_jobs
            (packet_id, installation_id, packet, probability, model_version, priority,
             status, next_refill_at)
           VALUES ($1, $2, $3::jsonb, $4, $5, $6, 'waiting_for_quota', $7)`,
          [
            packet.packet_id,
            installationId,
            JSON.stringify(packet),
            prediction.probability,
            prediction.model_version,
            priority,
            nextRefillAt,
          ],
        );
      }

      const promoted = await promoteWaitingForInstallation(
        client,
        installationId,
        state.availableTokens,
        currentTime,
      );
      await client.query(
        `UPDATE investigation_quota_buckets
         SET available_tokens = $2, updated_at = $3
         WHERE installation_id = $1`,
        [installationId, state.availableTokens - promoted.length, currentTime],
      );
      const result = await client.query(
        "SELECT status FROM investigation_jobs WHERE packet_id = $1",
        [packet.packet_id],
      );
      return {
        status: result.rows[0].status,
        duplicate: Boolean(existing.rowCount),
      };
    });
  }

  async function getStatus(installationId) {
    validateInstallationId(installationId);
    const currentTime = now();
    return transaction(pool, async (client) => {
      const bucket = await ensureBucket(client, installationId, currentTime);
      const state = await applyRefill(client, bucket, currentTime);
      const counts = await client.query(
        `SELECT count(*) FILTER (WHERE status = 'waiting_for_quota') AS waiting_jobs
         FROM investigation_jobs
         WHERE installation_id = $1`,
        [installationId],
      );
      const nextRefillAt = state.availableTokens < state.capacity
        ? new Date(state.lastRefillAt.getTime() + REFILL_INTERVAL_MS).toISOString()
        : null;
      return {
        installationId,
        capacity: state.capacity,
        availableTokens: state.availableTokens,
        waitingJobs: Number(counts.rows[0].waiting_jobs),
        nextRefillAt,
      };
    });
  }

  async function promoteWaiting() {
    const installations = await pool.query(
      "SELECT DISTINCT installation_id FROM investigation_jobs WHERE status = 'waiting_for_quota'",
    );
    let promoted = 0;
    for (const { installation_id: installationId } of installations.rows) {
      const currentTime = now();
      promoted += await transaction(pool, async (client) => {
        const bucket = await ensureBucket(client, Number(installationId), currentTime);
        const state = await applyRefill(client, bucket, currentTime);
        if (state.availableTokens < 1) return 0;
        const promoted = await promoteWaitingForInstallation(
          client,
          installationId,
          state.availableTokens,
          currentTime,
        );
        if (!promoted.length) return 0;
        await client.query(
          `UPDATE investigation_quota_buckets
           SET available_tokens = available_tokens - $2, updated_at = $3
           WHERE installation_id = $1`,
          [installationId, promoted.length, currentTime],
        );
        return promoted.length;
      });
    }
    return promoted;
  }

  async function getUndispatched(limit = 100) {
    const result = await pool.query(
      `SELECT packet_id, packet, probability, model_version, priority,
        COALESCE((
          SELECT max(execution.attempt_number)
          FROM rerun_executions AS execution
          WHERE execution.packet_id = investigation_jobs.packet_id
        ), 0) + 1 AS next_attempt_number
       FROM investigation_jobs
       WHERE status = 'queued' AND dispatched_at IS NULL
       ORDER BY created_at, packet_id
       LIMIT $1`,
      [limit],
    );
    return result.rows.map((row) => ({
      packetId: row.packet_id,
      packet: row.packet,
      prediction: {
        packet_id: row.packet_id,
        probability: Number(row.probability),
        model_version: row.model_version,
      },
      priority: row.priority,
      nextAttemptNumber: Number(row.next_attempt_number),
    }));
  }

  async function markDispatched(packetId) {
    await pool.query(
      `UPDATE investigation_jobs
       SET dispatched_at = now()
       WHERE packet_id = $1 AND status = 'queued' AND dispatched_at IS NULL`,
      [packetId],
    );
  }

  return { reserveOrWait, getStatus, promoteWaiting, getUndispatched, markDispatched };
}
