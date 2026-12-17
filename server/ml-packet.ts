import { createHash } from "node:crypto";
import { z } from "zod";

const identifierSchema = z.union([
  z.string().min(1),
  z.number().int().safe(),
]);
const statusSchema = z.enum(["passed", "failed", "skipped"]);
const timestampSchema = z.string().datetime({ offset: true });

const resultSchema = z.object({
  test_id: identifierSchema,
  status: statusSchema,
  duration_ms: z.number().finite().nonnegative().nullable().optional(),
  error_message: z.string().nullable().optional(),
  started_at: timestampSchema,
  commit_sha: z.string().nullable().optional(),
  branch: z.string().nullable().optional(),
  run_id: identifierSchema.nullable().optional(),
  run_attempt: z.number().int().positive().nullable().optional(),
});

const binaryFeatureSchema = z.union([z.literal(0), z.literal(1)]).nullable();
const nullableFloatSchema = z.number().finite().nullable();

export const mlPacketSchema = z.object({
  feature_version: z.literal(1),
  packet_id: z.string().uuid(),
  test_id: identifierSchema,
  repo_id: identifierSchema,
  run_id: identifierSchema,
  suspect_at: timestampSchema,
  features: z.object({
    error_type: z.enum(["timeout", "connection", "assertion", "other"]),
    near_timeout: binaryFeatureSchema,
    duration_ms: nullableFloatSchema,
    duration_z_score: nullableFloatSchema,
    failed_tests_in_run: z.number().int().nonnegative(),
    failure_fraction_in_run: nullableFloatSchema,
    run_attempt: z.number().int().positive(),
    ci_retry_passed: binaryFeatureSchema,
    is_default_branch: binaryFeatureSchema,
    same_commit_flip: binaryFeatureSchema,
    fail_rate_last_50: nullableFloatSchema,
    flip_count_50: z.number().int().nonnegative(),
    duration_cv: nullableFloatSchema,
    consecutive_passes_before: z.number().int().nonnegative(),
    retry_pass_rate: nullableFloatSchema,
    same_signature_seen_before: binaryFeatureSchema,
    days_since_last_failure: z.number().finite().nonnegative(),
    runs_in_history: z.number().int().nonnegative(),
  }).strict(),
}).strict();

export type MlPacket = z.infer<typeof mlPacketSchema>;

type TestResult = z.infer<typeof resultSchema>;

const suspectInputSchema = resultSchema.extend({
  status: z.literal("failed"),
});

const contextSchema = z.object({
  repo_id: identifierSchema,
  run_id: identifierSchema,
  run_attempt: z.number().int().positive(),
  default_branch: z.string().nullable(),
  test_timeout_ms: z.number().finite().positive().optional(),
  ci_retry_passed: z.union([z.literal(0), z.literal(1)]).nullable(),
});

const PACKET_NAMESPACE = "b9e6d91c-105f-5e11-a53b-2762bcb64637";
const DAY_MS = 24 * 60 * 60 * 1000;

function round(value: number): number {
  const rounded = Math.round(value * 1_000_000) / 1_000_000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function identifierKey(value: string | number): string {
  return String(value);
}

function packetUuid(name: string): string {
  const namespace = Buffer.from(PACKET_NAMESPACE.replace(/-/g, ""), "hex");
  const digest = createHash("sha1").update(namespace).update(name).digest();
  digest[6] = (digest[6] & 0x0f) | 0x50;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  const hex = digest.subarray(0, 16).toString("hex");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}

function classifyError(message: string | null | undefined): "timeout" | "connection" | "assertion" | "other" {
  if (!message) return "other";
  if (/\b(?:time[\s-]?out|timed\s+out|deadline\s+exceeded)\b/i.test(message)) return "timeout";
  if (/\b(?:econn[a-z]+|connection|socket|network)\b/i.test(message)) return "connection";
  if (/\b(?:assert(?:ion)?error|assertion|expected|expect(?:ation)?|to\s+equal|not\s+equal)\b/i.test(message)) {
    return "assertion";
  }
  return "other";
}

function normalizeErrorSignature(message: string | null | undefined): string | null {
  const firstLine = message?.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
  if (!firstLine) return null;
  return firstLine
    .toLowerCase()
    .replace(/\b[0-9a-f]{8}-[0-9a-f-]{27,}\b/g, "<uuid>")
    .replace(/\b0x[0-9a-f]+\b/g, "<address>")
    .replace(/(?:[a-z]:)?[\\/][^\s():]+/g, "<path>")
    .replace(/\b\d+(?:\.\d+)?\b/g, "<number>")
    .replace(/\s+/g, " ")
    .trim();
}

function standardDeviation(values: number[], mean: number): number {
  const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length;
  return Math.sqrt(variance);
}

function getHistoryBefore(historyInput: unknown, suspectTime: number): TestResult[] {
  const rows = z.array(z.unknown()).parse(historyInput);
  return rows
    .filter((row): row is Record<string, unknown> => {
      if (row === null || typeof row !== "object" || Array.isArray(row)) return false;
      const startedAt = Reflect.get(row, "started_at");
      if (typeof startedAt !== "string") return false;
      const timestamp = Date.parse(startedAt);
      return Number.isFinite(timestamp) && timestamp < suspectTime;
    })
    .slice(0, 50)
    .map((row) => resultSchema.parse(row));
}

function countRetryPasses(history: TestResult[]): number | null {
  const failures = history.filter((result) => result.status === "failed");
  if (!failures.length) return null;

  let passedLater = 0;
  for (const failure of failures) {
    const failureRunId = failure.run_id;
    const failureAttempt = failure.run_attempt;
    if (failureRunId === undefined || failureRunId === null ||
        failureAttempt === undefined || failureAttempt === null) return null;
    if (history.some((candidate) =>
      candidate.status === "passed" &&
      candidate.run_id !== undefined &&
      candidate.run_id !== null &&
      identifierKey(candidate.run_id) === identifierKey(failureRunId) &&
      candidate.run_attempt !== undefined &&
      candidate.run_attempt !== null &&
      candidate.run_attempt > failureAttempt,
    )) passedLater += 1;
  }

  return round(passedLater / failures.length);
}

function hasSameCommitFlip(suspect: TestResult, history: TestResult[]): 0 | 1 | null {
  if (!suspect.commit_sha) return null;
  const sameTest = history.filter((result) =>
    identifierKey(result.test_id) === identifierKey(suspect.test_id),
  );
  const sameCommit = sameTest.filter((result) =>
    result.commit_sha?.toLowerCase() === suspect.commit_sha?.toLowerCase() &&
    result.status !== "skipped",
  );
  const hasFailure = sameCommit.some((result) => result.status === "failed");
  const hasPass = sameCommit.some((result) => result.status === "passed");
  if (hasFailure && hasPass) return 1;
  return sameTest.some((result) => !result.commit_sha) ? null : 0;
}

function getDurationZScore(duration: number | null | undefined, history: TestResult[]): number | null {
  if (duration === null || duration === undefined) return null;
  const passingDurations = history
    .filter((result) => result.status === "passed" &&
      result.duration_ms !== null && result.duration_ms !== undefined)
    .map((result) => result.duration_ms!);
  if (passingDurations.length < 5) return null;

  const mean = passingDurations.reduce((sum, value) => sum + value, 0) / passingDurations.length;
  const deviation = standardDeviation(passingDurations, mean);
  return deviation === 0 ? null : round((duration - mean) / deviation);
}

function getDurationCv(history: TestResult[]): number | null {
  const durations = history
    .filter((result) => result.duration_ms !== null && result.duration_ms !== undefined)
    .map((result) => result.duration_ms!);
  if (durations.length < 5) return null;

  const mean = durations.reduce((sum, value) => sum + value, 0) / durations.length;
  if (mean === 0) return null;
  return round(standardDeviation(durations, mean) / mean);
}

function getRetryPassRate(history: TestResult[]): number | null {
  return countRetryPasses(history);
}

function getFlipCount(history: TestResult[]): number {
  const outcomes = history
    .filter((result) => result.status !== "skipped")
    .map((result) => result.status);
  let transitions = 0;
  for (let index = 1; index < outcomes.length; index += 1) {
    if (outcomes[index] !== outcomes[index - 1]) transitions += 1;
  }
  return transitions;
}

function getConsecutivePasses(history: TestResult[]): number {
  let count = 0;
  for (const result of history) {
    if (result.status !== "passed") break;
    count += 1;
  }
  return count;
}

function getFailureAge(suspectTime: number, history: TestResult[]): number {
  const latestFailure = history
    .filter((result) => result.status === "failed")
    .reduce<number | null>((latest, result) => {
      const timestamp = Date.parse(result.started_at);
      return latest === null || timestamp > latest ? timestamp : latest;
    }, null);
  return latestFailure === null ? 999 : round((suspectTime - latestFailure) / DAY_MS);
}

export function buildPacket(
  suspectInput: unknown,
  runInput: unknown,
  historyInput: unknown,
  contextInput: unknown,
): MlPacket {
  const suspect = suspectInputSchema.parse(suspectInput);
  const run = z.array(resultSchema).parse(runInput);
  const context = contextSchema.parse(contextInput);
  const suspectTime = Date.parse(suspect.started_at);
  const history = getHistoryBefore(historyInput, suspectTime);
  const outcomes = history.filter((result) => result.status !== "skipped");
  const totalOutcomes = outcomes.length;
  const failureCount = outcomes.filter((result) => result.status === "failed").length;
  const historyFailures = history.filter((result) => result.status === "failed");
  const passingDurations = history
    .filter((result) => result.status === "passed" &&
      result.duration_ms !== null && result.duration_ms !== undefined)
    .map((result) => result.duration_ms!);
  const duration = suspect.duration_ms ?? null;
  const timeoutMs = context.test_timeout_ms ?? 5000;
  const currentSignature = normalizeErrorSignature(suspect.error_message);
  const seenSignature = currentSignature === null ||
    historyFailures.some((result) => !normalizeErrorSignature(result.error_message))
    ? null
    : historyFailures.some((result) =>
      normalizeErrorSignature(result.error_message) === currentSignature,
    ) ? 1 : 0;
  const branch = suspect.branch ?? null;
  const defaultBranch = context.default_branch;
  const suspectAt = new Date(suspectTime).toISOString();
  const retryPassRate = getRetryPassRate(history);

  const packet = {
    feature_version: 1 as const,
    packet_id: packetUuid(JSON.stringify([
      identifierKey(context.repo_id),
      identifierKey(context.run_id),
      context.run_attempt,
      identifierKey(suspect.test_id),
      suspectAt,
    ])),
    test_id: suspect.test_id,
    repo_id: context.repo_id,
    run_id: context.run_id,
    suspect_at: suspectAt,
    features: {
      error_type: classifyError(suspect.error_message),
      near_timeout: duration === null ? null : Number(duration >= 0.9 * timeoutMs) as 0 | 1,
      duration_ms: duration === null ? null : round(duration),
      duration_z_score: getDurationZScore(duration, history),
      failed_tests_in_run: run.filter((result) => result.status === "failed").length,
      failure_fraction_in_run: run.length === 0
        ? null
        : round(run.filter((result) => result.status === "failed").length / run.length),
      run_attempt: context.run_attempt,
      ci_retry_passed: context.ci_retry_passed,
      is_default_branch: branch === null || defaultBranch === null
        ? null
        : Number(branch === defaultBranch) as 0 | 1,
      same_commit_flip: hasSameCommitFlip(suspect, history),
      fail_rate_last_50: totalOutcomes === 0
        ? null
        : round(failureCount / totalOutcomes),
      flip_count_50: getFlipCount(history),
      duration_cv: getDurationCv(history),
      consecutive_passes_before: getConsecutivePasses(history),
      retry_pass_rate: retryPassRate,
      same_signature_seen_before: seenSignature,
      days_since_last_failure: getFailureAge(suspectTime, history),
      runs_in_history: history.length,
    },
  };

  return mlPacketSchema.parse(packet);
}
