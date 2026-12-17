import { enqueueInvestigation } from "../server/ml-queue.mjs";
import { requestFlakyPrediction } from "./ml-client.mjs";

export function createMlScoringProcessor({
  investigationQueue,
  apiUrl,
  apiKey,
  fetchImpl,
  timeoutMs,
  logger = console,
}) {
  if (!investigationQueue || typeof investigationQueue.add !== "function") {
    throw new Error("The investigation queue is required by the ML scoring worker.");
  }

  return async (job) => {
    const packet = job.data?.packet;
    if (!packet || typeof packet.packet_id !== "string") {
      throw new Error("ML scoring job is missing its packet.");
    }

    const prediction = await requestFlakyPrediction({
      packet,
      apiUrl,
      apiKey,
      fetchImpl,
      timeoutMs,
    });
    const investigation = await enqueueInvestigation(investigationQueue, {
      packet,
      prediction,
    });
    logger.info(JSON.stringify({
      message: "suspect_prediction_queued_for_investigation",
      packetId: packet.packet_id,
      probability: prediction.probability,
      modelVersion: prediction.model_version,
      priority: investigation.opts?.priority ??
        1 + Math.round((1 - prediction.probability) * 999),
    }));
    return {
      packetId: packet.packet_id,
      probability: prediction.probability,
      modelVersion: prediction.model_version,
      investigationJobId: investigation.id ?? packet.packet_id,
    };
  };
}
