import { requestFlakyPrediction } from "./ml-client.mjs";
import { dispatchQuotaJobs } from "./quota-scheduler.mjs";

export function createMlScoringProcessor({
  investigationQueue,
  quotaStore,
  apiUrl,
  apiKey,
  fetchImpl,
  timeoutMs,
  logger = console,
}) {
  if (!investigationQueue || typeof investigationQueue.add !== "function") {
    throw new Error("The investigation queue is required by the ML scoring worker.");
  }
  if (!quotaStore || typeof quotaStore.reserveOrWait !== "function") {
    throw new Error("The PostgreSQL quota store is required by the ML scoring worker.");
  }

  return async (job) => {
    const packet = job.data?.packet;
    const installationId = job.data?.installationId;
    if (!packet || typeof packet.packet_id !== "string" ||
        !Number.isSafeInteger(installationId) || installationId < 1) {
      throw new Error("ML scoring job is missing its packet or GitHub installation ID.");
    }

    const prediction = await requestFlakyPrediction({
      packet,
      apiUrl,
      apiKey,
      fetchImpl,
      timeoutMs,
    });
    const reservation = await quotaStore.reserveOrWait({
      installationId,
      packet,
      prediction,
    });
    let dispatch;
    try {
      dispatch = await dispatchQuotaJobs({ quotaStore, investigationQueue });
    } catch (error) {
      logger.error?.(JSON.stringify({
        message: "investigation_queue_dispatch_deferred",
        installationId,
        packetId: packet.packet_id,
        error: error.message,
      }));
      dispatch = { deferred: true };
    }
    logger.info(JSON.stringify({
      message: reservation.status === "waiting_for_quota"
        ? "suspect_prediction_waiting_for_quota"
        : "suspect_prediction_queued_for_investigation",
      installationId,
      packetId: packet.packet_id,
      probability: prediction.probability,
      modelVersion: prediction.model_version,
      duplicate: reservation.duplicate,
      dispatch,
    }));
    return {
      packetId: packet.packet_id,
      probability: prediction.probability,
      modelVersion: prediction.model_version,
      installationId,
      status: reservation.status,
    };
  };
}
