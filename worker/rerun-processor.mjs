function excerpt(error) {
  return typeof error?.output === "string" ? error.output.slice(-48 * 1024) : "";
}

function excerptTruncated(error) {
  return typeof error?.output === "string" && error.output.length > 48 * 1024;
}

export function createRerunProcessor({
  rerunStore,
  explanationStore,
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
        if (claim.context.stage && !claim.context.originalFailureFingerprint) {
          const error = new Error("The source JUnit report has no original failure signature to compare.");
          error.code = "RERUN_UNSUPPORTED";
          throw error;
        }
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
        let perturbationArm = null;
        if (claim.context.stage === "perturbation") {
          if (typeof rerunStore.selectPerturbationArm !== "function") {
            const error = new Error("The rerun store cannot select a persisted perturbation arm.");
            error.code = "RERUN_UNSUPPORTED";
            throw error;
          }
          perturbationArm = await rerunStore.selectPerturbationArm({
            executionId: claim.executionId,
            packetId,
            workerId,
            availableArms: prepared.availablePerturbationArms,
          });
        }
        const executionConfig = typeof executor.configure === "function"
          ? executor.configure(prepared, perturbationArm)
          : { perturbationArm, testCommand: prepared.testCommand };
        if (typeof rerunStore.saveExecutionConfig === "function") {
          await rerunStore.saveExecutionConfig(
            claim.executionId,
            workerId,
            executionConfig,
          );
        }
        result = await executor.execute(prepared, {
          signal: abortController.signal,
          executionConfig,
        });
        if (abortController.signal.aborted) {
          const error = new Error("Rerun lease was lost before result persistence.");
          error.name = "AbortError";
          throw error;
        }
      } catch (error) {
        if (error.name === "AbortError" || abortController.signal.aborted) throw error;
        result = {
          status: error.code === "RERUN_UNSUPPORTED"
            ? "unsupported"
            : error.code === "RERUN_INFRASTRUCTURE"
              ? "infrastructure_failed"
              : "setup_failed",
          exitCode: null,
          durationMs: null,
          outputExcerpt: excerpt(error),
          outputTruncated: excerptTruncated(error),
          errorMessage: error.message,
        };
        logger.error(JSON.stringify({
          message: "rerun_attempt_failed",
          packetId,
          executionId: claim.executionId,
          error: error.message,
        }));
      }

      const completion = await rerunStore.completeExecution({
        executionId: claim.executionId,
        packetId,
        workerId,
        status: result.status,
        exitCode: result.exitCode,
        durationMs: result.durationMs,
        outputExcerpt: result.outputExcerpt,
        outputTruncated: result.outputTruncated,
        killedByLimit: result.killedByLimit,
        killReason: result.killReason,
        reproducedOriginalFailure: result.reproducedOriginalFailure,
        failureEvidence: result.failureEvidence,
        errorMessage: result.errorMessage,
      });
      if (explanationStore && typeof explanationStore.recordExecution === "function") {
        try {
          await explanationStore.recordExecution({
            packetId,
            executionId: claim.executionId,
            attemptNumber: claim.attemptNumber,
            repositoryFullName: claim.context.repositoryFullName ?? "",
            commitSha: claim.context.commitSha ?? "",
            testName: claim.context.testName ?? "",
            testCommand: result.testCommand ?? prepared?.testCommand ?? "",
            stage: claim.context.stage ?? "baseline",
            status: result.status,
            durationMs: result.durationMs ?? null,
            killedByLimit: result.killedByLimit === true,
            reproducedOriginalFailure: result.reproducedOriginalFailure === true,
            perturbationArm: result.executionConfig?.perturbationArm ?? null,
            outputExcerpt: result.outputExcerpt ?? "",
            failureEvidence: result.failureEvidence ?? null,
            sourceContexts: result.sourceContexts ?? [],
            environment: {
              ...(prepared?.metadata?.nodeVersion ? { nodeVersion: prepared.metadata.nodeVersion } : {}),
              ...(prepared?.metadata?.npmVersion ? { npmVersion: prepared.metadata.npmVersion } : {}),
              ...(result.executionConfig?.cpuLimit
                ? { cpuLimit: String(result.executionConfig.cpuLimit) }
                : {}),
              ...(result.executionConfig?.environment ?? {}),
            },
          });
        } catch (error) {
          logger.error(JSON.stringify({
            message: "explanation_evidence_persistence_failed",
            packetId,
            attemptNumber: claim.attemptNumber,
            error: error.message,
          }));
        }
      }
      return {
        status: result.status,
        packetId,
        executionId: claim.executionId,
        attemptNumber: claim.attemptNumber,
        campaignOutcome: completion?.campaignOutcome,
        campaignStage: completion?.campaignStage,
      };
    } finally {
      clearInterval(heartbeat);
      await executor.cleanup(prepared);
    }
  };
}
