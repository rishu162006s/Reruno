export async function enqueueWorkflowRun(queue, metadata) {
  if (!queue || typeof queue.add !== "function") {
    throw new Error("The ingest queue is not available.");
  }
  return queue.add("workflow_run.completed", metadata, {
    jobId: metadata.deliveryId,
    attempts: 5,
    backoff: {
      type: "exponential",
      delay: 1000,
    },
    removeOnComplete: {
      age: 30 * 24 * 60 * 60,
      count: 100_000,
    },
    removeOnFail: false,
  });
}
