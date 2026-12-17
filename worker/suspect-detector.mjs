import { createHash } from "node:crypto";

const HISTORY_LIMIT = 20;
const MIN_OBSERVATIONS = 5;
const RECENT_WINDOW = 5;
const MAX_HISTORY_DURATION_CV = 0.5;

const unavailableFactors = [
  {
    code: "execution_order_dependency",
    status: "insufficient_data",
  },
  {
    code: "parallel_vs_sequential",
    status: "insufficient_data",
  },
];

function outcomeFlags(observation) {
  return {
    failed: observation.hasFailed ??
      (observation.status === "failed" || observation.status === "mixed"),
    passed: observation.hasPassed ??
      (observation.status === "passed" || observation.status === "mixed"),
    skipped: observation.hasSkipped ?? observation.status === "skipped",
  };
}

function normalizeFailureSignature(sample) {
  const fields = [sample.type, sample.message, sample.details]
    .filter((value) => typeof value === "string" && value.trim())
    .map((value) => value
      .toLowerCase()
      .replace(/(?:[a-z]:)?[\\/][^\s():]+/gi, "<path>")
      .replace(/:\d+(?::\d+)?\b/g, ":<line>")
      .replace(/\b0x[0-9a-f]+\b/gi, "<address>")
      .replace(/\s+/g, " ")
      .trim());
  return fields.length ? fields.join("|") : null;
}

function round(value) {
  return Math.round(value * 1000) / 1000;
}

function durationCoefficientOfVariation(observations) {
  const durations = observations
    .map((observation) => Number(observation.durationMs))
    .filter((duration) => Number.isFinite(duration) && duration > 0);
  if (durations.length < MIN_OBSERVATIONS) return null;

  const mean = durations.reduce((sum, duration) => sum + duration, 0) / durations.length;
  const variance = durations.reduce((sum, duration) => sum + (duration - mean) ** 2, 0) / durations.length;
  return mean ? round(Math.sqrt(variance) / mean) : null;
}

function getRetriesToPass(observations) {
  const byRun = new Map();
  for (const observation of observations) {
    if (!observation.runId) continue;
    const attempts = byRun.get(observation.runId) ?? [];
    attempts.push({ ...observation, ...outcomeFlags(observation) });
    byRun.set(observation.runId, attempts);
  }

  const retryCounts = [];
  for (const attempts of byRun.values()) {
    attempts.sort((left, right) => left.runAttempt - right.runAttempt);
    for (let failedIndex = 0; failedIndex < attempts.length; failedIndex += 1) {
      if (!attempts[failedIndex].failed) continue;
      const laterPass = attempts.slice(failedIndex + 1).find((attempt) => attempt.passed);
      if (laterPass) {
        retryCounts.push(Math.max(0, laterPass.runAttempt - attempts[failedIndex].runAttempt));
        break;
      }
    }
  }
  return retryCounts.length ? Math.min(...retryCounts) : null;
}

function getOutcomeSignals(outcomes) {
  const failures = outcomes.filter((observation) => observation.failed);
  const passes = outcomes.filter((observation) => observation.passed);
  const failureRate = outcomes.length
    ? round(failures.length / outcomes.length)
    : null;
  const recent = outcomes.slice(0, RECENT_WINDOW);
  const recentFailures = recent.filter((observation) => observation.failed).length;
  const recentPasses = recent.filter((observation) => observation.passed).length;
  const failedCommits = new Set(failures.map((observation) => observation.commitSha).filter(Boolean));
  const passedCommits = new Set(passes.map((observation) => observation.commitSha).filter(Boolean));
  const codes = [];

  if (outcomes.length >= MIN_OBSERVATIONS &&
      failures.length >= 2 &&
      passes.length >= 2 &&
      failureRate >= 0.1 &&
      failureRate <= 0.8) {
    codes.push("historical_failure_rate");
  }
  if (recentFailures >= 2 && recentPasses >= 1) {
    codes.push("recent_failure_frequency");
  }
  if (failedCommits.size >= 2 && passedCommits.size >= 1) {
    codes.push("failure_across_commits");
  }

  return {
    codes,
    failureRate,
    recentFailures,
    failedCommitCount: failedCommits.size,
    passedCommitCount: passedCommits.size,
    hasMixedOutcomes: failures.length > 0 && passes.length > 0,
  };
}

export function evaluateTestHistory(history) {
  const observations = [...history]
    .sort((left, right) => {
      const dateDifference = Date.parse(right.completedAt ?? "") - Date.parse(left.completedAt ?? "");
      if (Number.isFinite(dateDifference) && dateDifference !== 0) return dateDifference;
      return (right.runAttempt ?? 0) - (left.runAttempt ?? 0);
    })
    .slice(0, HISTORY_LIMIT)
    .map((observation) => ({ ...observation, ...outcomeFlags(observation) }));
  const outcomes = observations.filter((observation) =>
    !observation.skipped && (observation.failed || observation.passed));
  const strongSignals = [];
  const supportSignals = [];

  const statusesByCommit = new Map();
  for (const observation of outcomes) {
    if (!observation.commitSha) continue;
    const status = statusesByCommit.get(observation.commitSha) ?? { failed: false, passed: false };
    status.failed ||= observation.failed;
    status.passed ||= observation.passed;
    statusesByCommit.set(observation.commitSha, status);
  }
  if ([...statusesByCommit.values()].some((status) => status.failed && status.passed)) {
    strongSignals.push({
      code: "same_commit_pass_fail",
      group: "outcome_instability",
      strength: "strong",
    });
  }

  const retriesToPass = getRetriesToPass(observations);
  if (retriesToPass !== null) {
    strongSignals.push({
      code: "failed_then_passed_rerun",
      group: "outcome_instability",
      strength: "strong",
      retriesToPass,
    });
  }

  const outcomeSignals = getOutcomeSignals(outcomes);
  if (outcomeSignals.codes.length) {
    supportSignals.push({
      code: "historical_outcome_instability",
      group: "outcome_instability",
      strength: "supporting",
      factors: outcomeSignals.codes,
    });
  }

  const durations = observations.filter((observation) =>
    !observation.skipped && Number.isFinite(Number(observation.durationMs)) &&
    Number(observation.durationMs) > 0);
  const durationCv = durationCoefficientOfVariation(durations);
  if (durationCv !== null && durationCv >= MAX_HISTORY_DURATION_CV) {
    supportSignals.push({
      code: "execution_time_variance",
      group: "execution_time_variance",
      strength: "supporting",
      coefficientOfVariation: durationCv,
      measuredRuns: durations.length,
    });
  }

  const failureSignatures = new Set(
    observations
      .filter((observation) => observation.failed)
      .flatMap((observation) => observation.failureSamples ?? [])
      .map(normalizeFailureSignature)
      .filter(Boolean),
  );
  if (failureSignatures.size >= 2) {
    supportSignals.push({
      code: "stack_trace_variation",
      group: "stack_trace_variation",
      strength: "supporting",
      distinctSignatures: failureSignatures.size,
    });
  }

  const supportingGroups = new Set(supportSignals.map((signal) => signal.group));
  const suspected = strongSignals.length > 0 ||
    (outcomes.length >= MIN_OBSERVATIONS &&
      outcomeSignals.hasMixedOutcomes &&
      supportingGroups.size >= 2);
  const allSignals = [...strongSignals, ...supportSignals];

  return {
    suspected,
    score: strongSignals.length ? 100 : suspected ? 60 : Math.min(49, supportingGroups.size * 20),
    observationCount: outcomes.length,
    evidence: {
      signals: allSignals,
      metrics: {
        failureRate: outcomeSignals.failureRate,
        recentFailures: outcomeSignals.recentFailures,
        failedCommitCount: outcomeSignals.failedCommitCount,
        passedCommitCount: outcomeSignals.passedCommitCount,
        retriesToPass,
        durationCoefficientOfVariation: durationCv,
        distinctFailureSignatures: failureSignatures.size,
      },
      unavailableFactors,
    },
  };
}

function testKey({ suiteName, className, testName }) {
  return createHash("sha256")
    .update(JSON.stringify([suiteName ?? null, className ?? null, testName]))
    .digest("hex");
}

export function detectTestSuspects(historyRows) {
  const histories = new Map();
  for (const row of historyRows) {
    const identity = JSON.stringify([row.suiteName ?? null, row.className ?? null, row.testName]);
    const history = histories.get(identity) ?? {
      suiteName: row.suiteName ?? null,
      className: row.className ?? null,
      testName: row.testName,
      observations: [],
    };
    history.observations.push(row);
    histories.set(identity, history);
  }

  return [...histories.values()].map((item) => ({
    testKey: testKey(item),
    suiteName: item.suiteName,
    className: item.className,
    testName: item.testName,
    ...evaluateTestHistory(item.observations),
  }));
}
