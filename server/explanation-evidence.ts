import type { Collection, Db, Document } from "mongodb";

export type ExplanationConfidence = "confirmed" | "suspected";

export interface SourceContext {
  evidenceId: string;
  filePath: string;
  line: number;
  column: number;
  startLine: number;
  endLine: number;
  source: string;
}

export interface ExecutionEvidenceDocument extends Document {
  packetId: string;
  executionId: string;
  attemptNumber: number;
  repositoryFullName: string;
  commitSha: string;
  testName: string;
  stage: string;
  status: string;
  durationMs: number | null;
  killedByLimit: boolean;
  reproducedOriginalFailure: boolean;
  perturbationArm: string | null;
  testCommand: string;
  outputExcerpt: string;
  failureEvidence: {
    signatureHash: string;
    type: string;
    message: string;
    stackTrace: string;
  } | null;
  sourceContexts: SourceContext[];
  environment: Record<string, string>;
  createdAt: Date;
}

export interface CampaignExplanationContext {
  testName: string;
  outcome: string | null;
  outcomeReason: string | null;
  confidence: ExplanationConfidence;
  suspectedCause: string | null;
  confirmedCause: string | null;
  validRuns: number;
  passedRuns: number;
  reproducedRuns: number;
}

export interface ExplanationResult {
  causeCategory: "timing" | "async" | "shared_state" | "order_dependence" |
    "randomness" | "environment" | "resource_limits" | "other";
  explanation: string;
  evidenceCited: string[];
  suggestedFix: string;
  confidence: ExplanationConfidence;
}

export interface ExplanationDocument extends Document {
  packetId: string;
  evidenceHash: string;
  result: ExplanationResult;
  updatedAt: Date;
}

interface FailureClusterEvidence {
  evidenceId: string;
  signatureHash: string;
  type: string;
  message: string;
  stackTrace: string;
  occurrences: number;
}

interface RerunEvidence {
  evidenceId: string;
  attempt: number;
  stage: string;
  status: string;
  matchingFailure: boolean;
  durationMs: number | null;
  perturbation: string | null;
}

interface CompactEvidencePackage {
  testName: string;
  outcome: string | null;
  outcomeReason: string | null;
  confidence: ExplanationConfidence;
  suspectedCause: string | null;
  confirmedCause: string | null;
  rerunSummary: {
    validRuns: number;
    passedRuns: number;
    matchingFailures: number;
    recordedAttempts: number;
  };
  testSource: Pick<SourceContext, "evidenceId" | "filePath" | "source"> | null;
  codeContexts: Array<Pick<SourceContext, "evidenceId" | "filePath" | "line" | "source">>;
  environment: Array<Record<string, string>>;
  failureClusters: FailureClusterEvidence[];
  rerunTable: RerunEvidence[];
  passFailDiff: { failureOnly: string[]; passOnly: string[] };
  logs: string[];
}

export type ExecutionEvidenceInput = Pick<ExecutionEvidenceDocument,
  "packetId" | "executionId" | "attemptNumber" | "repositoryFullName" | "commitSha" |
  "testName" | "stage" | "status" | "durationMs" | "killedByLimit" |
  "reproducedOriginalFailure" | "perturbationArm" | "testCommand" | "outputExcerpt" |
  "failureEvidence" | "sourceContexts" | "environment">;

const TOKEN_PATTERNS = [
  /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|hf_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g,
  /((?:authorization|token|secret|password|api[_-]?key|private[_-]?key|credential)\s*[:=]\s*)(["'`]?)[^\s"'`,;}\]]+\2/gi,
  /^(\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY|CREDENTIAL)[A-Za-z0-9_]*\s*=).*/gim,
  /\b(?:postgres(?:ql)?|mysql|redis):\/\/[^\s"'`]+/gi,
];

export function redactExplanationSecrets(value: string): string {
  return TOKEN_PATTERNS.reduce((text, pattern, index) =>
    text.replace(pattern, index === 1 ? "$1[REDACTED]" : "[REDACTED]"), value);
}

function redactEnvironment(environment: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(environment ?? {}).map(([key, value]) => [
    redactExplanationSecrets(key),
    /token|secret|password|api[_-]?key|private[_-]?key|credential/i.test(key)
      ? "[REDACTED]"
      : redactExplanationSecrets(String(value)),
  ]));
}

function estimateTokens(value: string): number {
  return Math.ceil(value.length / 3);
}

function uniqueLines(values: string[], limit = 12): string[] {
  return [...new Set(values.map((value) => redactExplanationSecrets(value.trim()))
    .filter(Boolean))].slice(0, limit);
}

function buildPassFailDiff(records: ExecutionEvidenceDocument[]) {
  const failingLines = uniqueLines(records
    .filter((record) => record.status === "failed" && record.reproducedOriginalFailure)
    .flatMap((record) => record.outputExcerpt.split(/\r?\n/)), 30);
  const passingLines = uniqueLines(records
    .filter((record) => record.status === "passed")
    .flatMap((record) => record.outputExcerpt.split(/\r?\n/)), 30);
  const passingSet = new Set(passingLines);
  const failingSet = new Set(failingLines);
  return {
    failureOnly: failingLines.filter((line) => !passingSet.has(line)).slice(0, 8),
    passOnly: passingLines.filter((line) => !failingSet.has(line)).slice(0, 8),
  };
}

function trimPackage(
  evidence: Omit<CompactEvidencePackage, "failureClusters" | "rerunTable" | "passFailDiff" | "logs">,
  failureClusters: FailureClusterEvidence[],
  rerunTable: RerunEvidence[],
  passFailDiff: { failureOnly: string[]; passOnly: string[] },
  logs: string[],
  tokenBudget: number,
) : CompactEvidencePackage {
  let trimmedTestSource = evidence.testSource;
  let trimmedCodeContexts = evidence.codeContexts;
  let trimmedClusters = failureClusters.slice(0, 2).map((cluster) => ({
    ...cluster,
    stackTrace: redactExplanationSecrets(String(cluster.stackTrace ?? "")).slice(0, 2400),
  }));
  let trimmedRuns = rerunTable.slice(-40);
  let trimmedDiff = {
    failureOnly: passFailDiff.failureOnly.slice(0, 5),
    passOnly: passFailDiff.passOnly.slice(0, 5),
  };
  let trimmedLogs = logs.slice(0, 4).map((log) => log.slice(-700));

  const serialize = (): CompactEvidencePackage => ({
    ...evidence,
    testSource: trimmedTestSource,
    codeContexts: trimmedCodeContexts,
    failureClusters: trimmedClusters,
    rerunTable: trimmedRuns,
    passFailDiff: trimmedDiff,
    logs: trimmedLogs,
  });
  let result = serialize();
  let trimIterations = 0;
  while (estimateTokens(JSON.stringify(result)) > tokenBudget) {
    trimIterations += 1;
    if (trimIterations > 32) {
      throw new Error("Explanation evidence could not fit the configured token budget safely.");
    }
    if (trimmedLogs.length) trimmedLogs = [];
    else if (trimmedRuns.length > 12) trimmedRuns = trimmedRuns.slice(-12);
    else if (trimmedDiff.failureOnly.length || trimmedDiff.passOnly.length) {
      trimmedDiff = {
        failureOnly: trimmedDiff.failureOnly.slice(0, Math.floor(trimmedDiff.failureOnly.length / 2)),
        passOnly: trimmedDiff.passOnly.slice(0, Math.floor(trimmedDiff.passOnly.length / 2)),
      };
    } else if (trimmedCodeContexts && trimmedCodeContexts.length > 1) {
      trimmedCodeContexts = trimmedCodeContexts.slice(0, 1);
    } else if (trimmedTestSource && trimmedTestSource.source.length > 900) {
      trimmedTestSource = {
        ...trimmedTestSource,
        source: `${trimmedTestSource.source.slice(0, 440)}\n...\n${trimmedTestSource.source.slice(-440)}`,
      };
    } else if (trimmedCodeContexts?.[0]?.source.length > 900) {
      trimmedCodeContexts = [{
        ...trimmedCodeContexts[0],
        source: `${trimmedCodeContexts[0].source.slice(0, 440)}\n...\n${trimmedCodeContexts[0].source.slice(-440)}`,
      }];
    } else if (trimmedClusters.length > 1) trimmedClusters = trimmedClusters.slice(0, 1);
    else if (trimmedClusters[0]?.stackTrace.length > 900) {
      trimmedClusters = [{
        ...trimmedClusters[0],
        stackTrace: `${trimmedClusters[0].stackTrace.slice(0, 440)}\n...\n${trimmedClusters[0].stackTrace.slice(-440)}`,
      }];
    } else {
      throw new Error("Required code and stack evidence exceeds the configured token budget.");
    }
    result = serialize();
  }
  return result;
}

export function buildExplanationEvidence(
  records: ExecutionEvidenceDocument[],
  campaign: CampaignExplanationContext,
  tokenBudget = 1500,
) {
  if (!records.length) throw new Error("No rerun evidence is available for this investigation.");
  if (!Number.isSafeInteger(tokenBudget) || tokenBudget < 100) {
    throw new Error("Explanation evidence token budget is invalid.");
  }
  const sortedRecords = [...records].sort((left, right) => left.attemptNumber - right.attemptNumber);
  const sourceContexts = [...new Map(sortedRecords
    .flatMap((record) => record.sourceContexts ?? [])
    .map((context) => [`${context.filePath}:${context.line}`, context])).values()]
    .map((context, index) => ({ ...context, evidenceId: `source-${index + 1}` }));
  const testSource = sourceContexts.find((context) =>
    /(?:^|\/)(?:test|tests|spec|specs)(?:\/|$)|\.(?:test|spec)\./i.test(context.filePath)) ??
    sourceContexts[0] ?? null;
  const clustersBySignature = new Map<string, {
    failure: NonNullable<ExecutionEvidenceDocument["failureEvidence"]>;
    occurrences: number;
  }>();
  for (const record of sortedRecords) {
    const failure = record.failureEvidence;
    if (failure?.signatureHash) {
      const current = clustersBySignature.get(failure.signatureHash);
      if (current) current.occurrences += 1;
      else clustersBySignature.set(failure.signatureHash, { failure, occurrences: 1 });
    }
  }
  const failureClusters: FailureClusterEvidence[] = [...clustersBySignature.entries()].map(([signatureHash, cluster], index) => ({
    evidenceId: `stack-${index + 1}`,
    signatureHash,
    type: cluster.failure.type,
    message: redactExplanationSecrets(cluster.failure.message),
    stackTrace: cluster.failure.stackTrace,
    occurrences: cluster.occurrences,
  }));
  const rerunTable: RerunEvidence[] = sortedRecords.map((record, index) => ({
    evidenceId: `run-${index + 1}`,
    attempt: record.attemptNumber,
    stage: record.stage,
    status: record.killedByLimit ? "excluded_limit" : record.status,
    matchingFailure: record.reproducedOriginalFailure,
    durationMs: record.durationMs,
    perturbation: record.perturbationArm,
  }));
  const environments = [...new Map(sortedRecords.map((record) => [
    JSON.stringify(record.environment ?? {}),
    record.environment ?? {},
  ])).values()];
  const evidence: Omit<CompactEvidencePackage, "failureClusters" | "rerunTable" | "passFailDiff" | "logs"> = {
    testName: redactExplanationSecrets(campaign.testName),
    outcome: campaign.outcome,
    outcomeReason: campaign.outcomeReason,
    confidence: campaign.confidence,
    suspectedCause: campaign.suspectedCause,
    confirmedCause: campaign.confirmedCause,
    rerunSummary: {
      validRuns: campaign.validRuns,
      passedRuns: campaign.passedRuns,
      matchingFailures: campaign.reproducedRuns,
      recordedAttempts: sortedRecords.length,
    },
    testSource: testSource
      ? {
        evidenceId: testSource.evidenceId,
        filePath: testSource.filePath,
        source: redactExplanationSecrets(testSource.source),
      }
      : null,
    codeContexts: sourceContexts
      .filter((context) => context !== testSource)
      .map((context) => ({
        evidenceId: context.evidenceId,
        filePath: context.filePath,
        line: context.line,
        source: redactExplanationSecrets(context.source),
      })),
    environment: environments.slice(0, 6).map(redactEnvironment),
  };
  const logs = sortedRecords
    .filter((record) => record.outputExcerpt)
    .slice(-4)
    .map((record) => redactExplanationSecrets(record.outputExcerpt));
  const passFailDiff = buildPassFailDiff(sortedRecords);
  const packageData = trimPackage(
    evidence,
    failureClusters,
    rerunTable,
    passFailDiff,
    logs,
    tokenBudget,
  );
  const evidenceIds = new Set<string>();
  if (packageData.testSource?.evidenceId) {
    evidenceIds.add(packageData.testSource.evidenceId);
  }
  for (const context of packageData.codeContexts) evidenceIds.add(context.evidenceId);
  for (const cluster of packageData.failureClusters) evidenceIds.add(cluster.evidenceId);
  for (const run of packageData.rerunTable) evidenceIds.add(run.evidenceId);
  const includedDiff = packageData.passFailDiff;
  if (includedDiff.failureOnly.length) evidenceIds.add("failure-diff");
  if (includedDiff.passOnly.length) evidenceIds.add("pass-diff");
  return {
    evidence: packageData,
    evidenceIds: [...evidenceIds],
    tokenEstimate: estimateTokens(JSON.stringify(packageData)),
  };
}

export function createExplanationEvidenceStore(db: Db) {
  const executions = db.collection<ExecutionEvidenceDocument>("rerun_explanation_evidence");
  const explanations = db.collection<ExplanationDocument>("rerun_explanations");
  return {
    async ensureIndexes() {
      await Promise.all([
        executions.createIndex({ packetId: 1, attemptNumber: 1 }, { unique: true }),
        explanations.createIndex({ packetId: 1 }, { unique: true }),
      ]);
    },
    async recordExecution(input: ExecutionEvidenceInput) {
      if (!input.packetId || !Number.isSafeInteger(input.attemptNumber) || input.attemptNumber < 1) {
        throw new Error("An investigation packet ID and positive attempt number are required.");
      }
      const safeInput = {
        ...input,
        outputExcerpt: redactExplanationSecrets(input.outputExcerpt ?? "").slice(-6000),
        failureEvidence: input.failureEvidence
          ? {
            ...input.failureEvidence,
            type: redactExplanationSecrets(input.failureEvidence.type).slice(0, 300),
            message: redactExplanationSecrets(input.failureEvidence.message).slice(0, 2000),
            stackTrace: redactExplanationSecrets(input.failureEvidence.stackTrace).slice(0, 6000),
          }
          : null,
        sourceContexts: (input.sourceContexts ?? []).slice(0, 4).map((context) => ({
          ...context,
          source: redactExplanationSecrets(context.source).slice(0, 9000),
        })),
        createdAt: new Date(),
      };
      await executions.updateOne(
        { packetId: input.packetId, attemptNumber: input.attemptNumber },
        { $set: safeInput },
        { upsert: true },
      );
    },
    async collect(packetId: string, campaign: CampaignExplanationContext) {
      const records = await executions.find({ packetId }).sort({ attemptNumber: 1 }).limit(180).toArray();
      return buildExplanationEvidence(records, campaign);
    },
    async getCached(packetId: string, evidenceHash: string) {
      const cached = await explanations.findOne({ packetId, evidenceHash });
      return cached?.result ?? null;
    },
    async saveExplanation(packetId: string, evidenceHash: string, result: ExplanationResult) {
      await explanations.updateOne(
        { packetId },
        { $set: { packetId, evidenceHash, result, updatedAt: new Date() } },
        { upsert: true },
      );
    },
  };
}

export type ExplanationEvidenceStore = ReturnType<typeof createExplanationEvidenceStore>;
export type ExplanationEvidenceCollection = Collection<ExecutionEvidenceDocument>;
