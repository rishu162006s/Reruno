import { createHash } from "node:crypto";
import { enqueueMlScore } from "../server/ml-queue.mjs";
import { downloadJunitReports } from "./junit-artifacts.mjs";
import { getInstallationToken } from "./github-app-auth.mjs";
import { detectTestSuspects } from "./suspect-detector.mjs";

function observationStatus(observation) {
  if (observation.hasFailed || observation.status === "failed" || observation.status === "mixed") {
    return "failed";
  }
  if (observation.hasPassed || observation.status === "passed") return "passed";
  return "skipped";
}

function isoTimestamp(value) {
  if (!value) return null;
  const timestamp = value instanceof Date ? value : new Date(value);
  return Number.isFinite(timestamp.getTime()) ? timestamp.toISOString() : null;
}

function testIdentity(observation) {
  return JSON.stringify([
    observation.suiteName ?? null,
    observation.className ?? null,
    observation.testName,
  ]);
}

function testId(observation) {
  return createHash("sha256").update(testIdentity(observation)).digest("hex");
}

function failureMessage(observation) {
  const samples = Array.isArray(observation.failureSamples) ? observation.failureSamples : [];
  const sample = samples.find((item) => item && typeof item.message === "string" && item.message);
  return sample?.message ?? null;
}

function packetObservation(observation) {
  return {
    test_id: testId(observation),
    status: observationStatus(observation),
    duration_ms: observation.durationMs ?? null,
    error_message: failureMessage(observation),
    started_at: isoTimestamp(observation.startedAt),
    commit_sha: observation.commitSha ?? null,
    branch: observation.branch ?? null,
    run_id: observation.runId === null || observation.runId === undefined
      ? null
      : String(observation.runId),
    run_attempt: observation.runAttempt ?? null,
  };
}

export function createIngestProcessor({
  appId,
  privateKey,
  redisClient,
  reportStore,
  mlScoreQueue,
  packetBuilder,
  fetchImpl,
  apiBase,
  logger = console,
}) {
  if (!reportStore ||
      typeof reportStore.saveWorkflowRun !== "function" ||
      typeof reportStore.getTestHistoryForRun !== "function" ||
      typeof reportStore.saveSuspectDetections !== "function") {
    throw new Error("A PostgreSQL CI report store is required by the ingest worker.");
  }
  return async (job) => {
    const metadata = job.data;
    const tokenResult = await getInstallationToken({
      installationId: metadata.installationId,
      appId,
      privateKey,
      redisClient,
      fetchImpl,
      apiBase,
    });
    const junitResult = await downloadJunitReports({
      metadata,
      token: tokenResult.token,
      fetchImpl,
      apiBase,
      logger,
    });
    const savedRun = await reportStore.saveWorkflowRun({
      metadata,
      reportStatus: junitResult.reportStatus,
      reports: junitResult.reports,
    });
    const testHistory = await reportStore.getTestHistoryForRun(savedRun.workflowRunId, 50);
    const detections = detectTestSuspects(testHistory);
    const suspectedTests = await reportStore.saveSuspectDetections(savedRun.workflowRunId, detections);
    let packetsQueued = 0;
    if (mlScoreQueue && suspectedTests > 0) {
      if (typeof packetBuilder !== "function") {
        throw new Error("An ML packet builder is required when the ML scoring queue is enabled.");
      }
      const currentObservations = testHistory.filter((observation) =>
        String(observation.workflowRunRowId) === String(savedRun.workflowRunId),
      );
      const currentRun = currentObservations
        .map(packetObservation)
        .filter((observation) => observation.started_at !== null);
      const detectionsByIdentity = new Map(
        detections.map((detection) => [
          JSON.stringify([detection.suiteName, detection.className, detection.testName]),
          detection,
        ]),
      );

      for (const observation of currentObservations) {
        if (observationStatus(observation) !== "failed") continue;
        const detection = detectionsByIdentity.get(testIdentity(observation));
        if (!detection?.suspected) continue;

        const suspect = packetObservation(observation);
        if (!suspect.started_at) {
          logger.warn(JSON.stringify({
            message: "ml_packet_skipped_missing_started_at",
            runId: metadata.run.id,
            testKey: detection.testKey,
          }));
          continue;
        }
        const identity = testIdentity(observation);
        const history = testHistory
          .filter((candidate) =>
            testIdentity(candidate) === identity &&
            String(candidate.workflowRunRowId) !== String(savedRun.workflowRunId),
          )
          .map(packetObservation)
          .filter((candidate) => candidate.started_at !== null);
        const packet = packetBuilder(
          suspect,
          currentRun,
          history,
          {
            repo_id: metadata.repository.id,
            run_id: metadata.run.id,
            run_attempt: metadata.run.attempt,
            default_branch: metadata.repository.defaultBranch ?? null,
            ci_retry_passed: null,
          },
        );
        await enqueueMlScore(mlScoreQueue, packet, {
          installationId: metadata.installationId,
        });
        packetsQueued += 1;
      }
    }
    logger.info(JSON.stringify({
      message: "workflow_run_ingested",
      deliveryId: metadata.deliveryId,
      installationId: metadata.installationId,
      repository: metadata.repository.fullName,
      runId: metadata.run.id,
      tokenCached: tokenResult.cached,
      expiresAt: tokenResult.expiresAt,
      reportStatus: junitResult.reportStatus,
      artifactsScanned: junitResult.artifactsScanned,
      junitReports: junitResult.reports.length,
      suspectedTests,
      packetsQueued,
    }));
    return {
      deliveryId: metadata.deliveryId,
      installationId: metadata.installationId,
      tokenCached: tokenResult.cached,
      expiresAt: tokenResult.expiresAt,
      reportStatus: junitResult.reportStatus,
      junitReports: junitResult.reports.length,
      suspectedTests,
      packetsQueued,
    };
  };
}
