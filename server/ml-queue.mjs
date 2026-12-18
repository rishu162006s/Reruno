const PACKET_JOB_ATTEMPTS = 5;

export async function enqueueMlScore(queue, packet, { installationId } = {}) {
  if (!queue || typeof queue.add !== "function") {
    throw new Error("The ML scoring queue is not available.");
  }
  if (!packet || typeof packet.packet_id !== "string") {
    throw new Error("A validated ML packet is required for scoring.");
  }
  const data = { packet };
  if (installationId !== undefined) data.installationId = installationId;
  return queue.add("score.suspect", data, {
    jobId: packet.packet_id,
    attempts: PACKET_JOB_ATTEMPTS,
    backoff: { type: "exponential", delay: 2000 },
    removeOnComplete: { age: 24 * 60 * 60, count: 50_000 },
    removeOnFail: false,
  });
}

export async function enqueueInvestigation(queue, { packet, prediction }) {
  if (!queue || typeof queue.add !== "function") {
    throw new Error("The investigation queue is not available.");
  }
  if (!packet || typeof packet.packet_id !== "string" ||
      !prediction || prediction.packet_id !== packet.packet_id ||
      !Number.isFinite(prediction.probability) ||
      prediction.probability < 0 || prediction.probability > 1 ||
      typeof prediction.model_version !== "string" || !prediction.model_version) {
    throw new Error("A valid model prediction matching the packet is required.");
  }

  const priority = 1 + Math.round((1 - prediction.probability) * 999);
  return queue.add("investigate.suspect", {
    packet,
    probability: prediction.probability,
    modelVersion: prediction.model_version,
  }, {
    jobId: packet.packet_id,
    priority,
    attempts: 5,
    backoff: { type: "exponential", delay: 1000 },
    removeOnComplete: { age: 30 * 24 * 60 * 60, count: 100_000 },
    removeOnFail: false,
  });
}
