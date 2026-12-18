import { enqueueInvestigation } from "../server/ml-queue.mjs";

export async function dispatchQuotaJobs({ quotaStore, investigationQueue, batchSize = 100 }) {
  const promoted = await quotaStore.promoteWaiting();
  const readyJobs = await quotaStore.getUndispatched(batchSize);
  for (const job of readyJobs) {
    await enqueueInvestigation(investigationQueue, {
      packet: job.packet,
      prediction: job.prediction,
    });
    await quotaStore.markDispatched(job.packetId);
  }
  return { promoted, dispatched: readyJobs.length };
}
