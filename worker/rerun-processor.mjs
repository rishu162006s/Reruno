function excerpt(error) {
  return typeof error?.output === "string" ? error.output.slice(-48 * 1024) : "";
}

export function createRerunProcessor({
  rerunStore,
  executor,
  workerId,
  leaseDurationMs = 60_000,
  logger = console,
}) {
  if (!rerunStore || typeof rerunStore.tryStartLease !== "function" ||
      typeof rerunStore.renewLease !== "function" ||
      typeof rerunStore.saveEnvironment !== "function" ||
      typeof rerunStore.completeExecution !== "function" ||
      !executor || typeof executor.prepare !== "function" ||
      typeof executor.execute !== "function" || typeof executor.cleanup !== "function" ||
      typeof workerId !== "string" || !workerId ||
      !Number.isSafeInteger(leaseDurationMs) || leaseDurationMs < 10_000) {
    throw new Error("A rerun store, executor, worker ID, and valid lease duration are required.");
  }

  return async function processRerun(job) {
    const packetId = job?.data?.packet?.packet_id;
    const claim = await rerunStore.tryStartLease(packetId, workerId, leaseDurationMs);
    if (claim.status !== "claimed") {
      return { status: claim.status, packetId };
    }

    const abortController = new AbortController();
    const heartbeatInterval = Math.max(1000, Math.floor(leaseDurationMs / 3));
    let heartbeatRunning = false;
    const heartbeat = setInterval(async () => {
      if (heartbeatRunning || abortController.signal.aborted) return;
      heartbeatRunning = true;
      try {
        const renewed = await rerunStore.renewLease(packetId, workerId, leaseDurationMs);
        if (!renewed) {
          abortController.abort(new Error("Rerun lease was taken over."));
        }
      } catch (error) {
        logger.error("Rerun lease heartbeat failed:", error.message);
        abortController.abort(error);
      } finally {
        heartbeatRunning = false;
      }
    }, heartbeatInterval);
    heartbeat.unref?.();

    let prepared;
    let result;
    try {
      try {
        prepared = await executor.prepare({
          ...claim.context,
          executionId: claim.executionId,
          attemptNumber: claim.attemptNumber,
        }, {
          signal: abortController.signal,
          onPrepared: (metadata) => rerunStore.saveEnvironment(
            claim.executionId,
            workerId,
            metadata,
          ),
        });
        if (abortController.signal.aborted) {
          const error = new Error("Rerun lease was lost before execution.");
          error.name = "AbortError";
          throw error;
        }
        result = await executor.execute(prepared, { signal: abortController.signal });
        if (abortController.signal.aborted) {
          const error = new Error("Rerun lease was lost before result persistence.");
          error.name = "AbortError";
          throw error;
        }
      } catch (error) {
        if (error.name === "AbortError" || abortController.signal.aborted) throw error;
        result = {
          status: error.code === "RERUN_UNSUPPORTED" ? "unsupported" : "setup_failed",
          exitCode: null,
          durationMs: null,
          outputExcerpt: excerpt(error),
          errorMessage: error.message,
        };
        logger.error(JSON.stringify({
          message: "rerun_setup_failed",
          packetId,
          executionId: claim.executionId,
          error: error.message,
        }));
      }

      await rerunStore.completeExecution({
        executionId: claim.executionId,
        packetId,
        workerId,
        status: result.status,
        exitCode: result.exitCode,
        durationMs: result.durationMs,
        outputExcerpt: result.outputExcerpt,
        errorMessage: result.errorMessage,
      });
      return {
        status: result.status,
        packetId,
        executionId: claim.executionId,
        attemptNumber: claim.attemptNumber,
      };
    } finally {
      clearInterval(heartbeat);
      await executor.cleanup(prepared);
    }
  };
}
