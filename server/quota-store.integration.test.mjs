import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";
import pg from "pg";
import { createQuotaStore } from "./quota-store.mjs";
import { initializeReportSchema } from "./report-store.mjs";
import { dispatchQuotaJobs } from "../worker/quota-scheduler.mjs";

const databaseUrl = process.env.DATABASE_URL;

test("PostgreSQL quota bucket admits 50 jobs, waits, then promotes one by priority after refill", {
  skip: !databaseUrl,
  timeout: 30_000,
}, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const installationId = crypto.randomInt(100_000_000_000, 200_000_000_000);
  const idleInstallationId = installationId + 1;
  let currentTime = new Date("2026-01-01T00:00:00.000Z");
  const quotaStore = createQuotaStore(pool, { now: () => new Date(currentTime) });
  const queued = [];
  const investigationQueue = {
    async add(name, data, options) {
      queued.push({ name, data, options });
      return { id: options.jobId };
    },
  };
  let schemaReady = false;

  try {
    await initializeReportSchema(pool);
    schemaReady = true;
    const packets = Array.from({ length: 55 }, (_, index) => ({
      packet_id: crypto.randomUUID(),
      features: { index },
    }));
    const reservations = await Promise.all(packets.map((packet, index) =>
      quotaStore.reserveOrWait({
        installationId,
        packet,
        prediction: {
          packet_id: packet.packet_id,
          probability: index / 100,
          model_version: "test-model",
        },
      })));
    assert.equal(reservations.filter((result) => result.status === "queued").length, 50);
    assert.equal(reservations.filter((result) => result.status === "waiting_for_quota").length, 5);
    const admittedPacket = packets[reservations.findIndex((result) => result.status === "queued")];
    const admittedIndex = packets.indexOf(admittedPacket);
    assert.deepEqual(await quotaStore.reserveOrWait({
      installationId,
      packet: admittedPacket,
      prediction: {
        packet_id: admittedPacket.packet_id,
        probability: admittedIndex / 100,
        model_version: "test-model",
      },
    }), { status: "queued", duplicate: true });
    const waitingPackets = packets.filter((_packet, index) =>
      reservations[index].status === "waiting_for_quota");
    const highestPriorityWaiting = waitingPackets.reduce((best, packet) => {
      const index = packets.indexOf(packet);
      return index > packets.indexOf(best) ? packet : best;
    });

    const depleted = await quotaStore.getStatus(installationId);
    assert.equal(depleted.availableTokens, 0);
    assert.equal(depleted.waitingJobs, 5);
    assert.ok(depleted.nextRefillAt);

    currentTime = new Date(currentTime.getTime() + 2 * 60 * 60 * 1000);
    const latePacket = { packet_id: crypto.randomUUID(), features: {} };
    assert.deepEqual(await quotaStore.reserveOrWait({
      installationId,
      packet: latePacket,
      prediction: {
        packet_id: latePacket.packet_id,
        probability: 0,
        model_version: "test-model",
      },
    }), { status: "waiting_for_quota", duplicate: false });
    const dispatchResult = await dispatchQuotaJobs({ quotaStore, investigationQueue });
    assert.equal(dispatchResult.promoted, 0);
    assert.equal(dispatchResult.dispatched, 51);
    const dispatchedWaitingJob = queued.find((job) =>
      job.options.jobId === highestPriorityWaiting.packet_id);
    assert.equal(dispatchedWaitingJob.name, "investigate.suspect");
    assert.equal(
      dispatchedWaitingJob.options.priority,
      1 + Math.round((1 - packets.indexOf(highestPriorityWaiting) / 100) * 999),
    );

    const afterRefill = await quotaStore.getStatus(installationId);
    assert.equal(afterRefill.availableTokens, 0);
    assert.equal(afterRefill.waitingJobs, 5);

    const nextHighestPriorityWaiting = waitingPackets
      .filter((packet) => packet.packet_id !== highestPriorityWaiting.packet_id)
      .reduce((best, packet) =>
        packets.indexOf(packet) > packets.indexOf(best) ? packet : best);
    currentTime = new Date(currentTime.getTime() + 2 * 60 * 60 * 1000);
    const nextDispatch = await dispatchQuotaJobs({ quotaStore, investigationQueue });
    assert.equal(nextDispatch.promoted, 1);
    assert.equal(nextDispatch.dispatched, 1);
    assert.ok(queued.some((job) => job.options.jobId === nextHighestPriorityWaiting.packet_id));
    assert.equal((await quotaStore.getStatus(installationId)).waitingJobs, 4);

    const isolatedPacket = { packet_id: crypto.randomUUID(), features: {} };
    assert.equal((await quotaStore.reserveOrWait({
      installationId: idleInstallationId,
      packet: isolatedPacket,
      prediction: {
        packet_id: isolatedPacket.packet_id,
        probability: 0.5,
        model_version: "test-model",
      },
    })).status, "queued");
    assert.equal((await quotaStore.getStatus(idleInstallationId)).availableTokens, 49);
    currentTime = new Date(currentTime.getTime() + 2 * 60 * 60 * 1000);
    const restoredIdleBucket = await quotaStore.getStatus(idleInstallationId);
    assert.equal(restoredIdleBucket.availableTokens, 50);
    assert.equal(restoredIdleBucket.nextRefillAt, null);
  } finally {
    if (schemaReady) {
      await pool.query("DELETE FROM investigation_jobs WHERE installation_id = $1", [installationId]);
      await pool.query("DELETE FROM investigation_quota_buckets WHERE installation_id = $1", [installationId]);
      await pool.query("DELETE FROM investigation_jobs WHERE installation_id = $1", [idleInstallationId]);
      await pool.query("DELETE FROM investigation_quota_buckets WHERE installation_id = $1", [idleInstallationId]);
    }
    await pool.end();
  }
});
