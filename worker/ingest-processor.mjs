import { downloadJunitReports } from "./junit-artifacts.mjs";
import { getInstallationToken } from "./github-app-auth.mjs";

export function createIngestProcessor({
  appId,
  privateKey,
  redisClient,
  reportStore,
  fetchImpl,
  apiBase,
  logger = console,
}) {
  if (!reportStore || typeof reportStore.saveWorkflowRun !== "function") {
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
    await reportStore.saveWorkflowRun({
      metadata,
      reportStatus: junitResult.reportStatus,
      reports: junitResult.reports,
    });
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
    }));
    return {
      deliveryId: metadata.deliveryId,
      installationId: metadata.installationId,
      tokenCached: tokenResult.cached,
      expiresAt: tokenResult.expiresAt,
      reportStatus: junitResult.reportStatus,
      junitReports: junitResult.reports.length,
    };
  };
}
