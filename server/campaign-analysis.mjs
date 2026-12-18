const CAUSE_LABELS = Object.freeze({
  concurrency_parallel: "parallel test execution",
  concurrency_serial: "serial test execution",
  cpu_high: "higher CPU availability",
  cpu_low: "lower CPU availability",
  order_shuffled: "test execution order",
  timer_delay: "timer sensitivity",
  timezone_pacific: "Pacific timezone and locale",
  timezone_utc: "UTC timezone and locale",
});

function isValidObservation(execution) {
  return !execution.killedByLimit &&
    (execution.status === "passed" ||
      (execution.status === "failed" && execution.reproducedOriginalFailure === true));
}

export function classifyCampaign(executions) {
  const relevant = executions.filter(isValidObservation);
  const passedRuns = relevant.filter((execution) => execution.status === "passed").length;
  const reproducedRuns = relevant.filter((execution) =>
    execution.status === "failed" && execution.reproducedOriginalFailure === true).length;
  const resourceLimitedRuns = executions.filter((execution) => execution.killedByLimit).length;

  if (passedRuns > 0 && reproducedRuns > 0) {
    return {
      outcome: "flaky",
      confidence: "confirmed",
      reason: "matching_failures_and_passes_observed",
      passedRuns,
      reproducedRuns,
      resourceLimitedRuns,
    };
  }
  if (reproducedRuns > 0) {
    return {
      outcome: "failing",
      confidence: "confirmed",
      reason: "matching_failure_in_every_valid_run",
      passedRuns,
      reproducedRuns,
      resourceLimitedRuns,
    };
  }
  if (passedRuns > 0) {
    return {
      outcome: "not_reproduced",
      confidence: "suspected",
      reason: "matching_failure_not_reproduced",
      passedRuns,
      reproducedRuns,
      resourceLimitedRuns,
    };
  }
  return {
    outcome: "failing",
    confidence: "suspected",
    reason: resourceLimitedRuns > 0
      ? "no_valid_runs_after_resource_limits"
      : "no_valid_runs_matched_original_signature",
    passedRuns,
    reproducedRuns,
    resourceLimitedRuns,
  };
}

export function diagnoseCampaignCause(executions) {
  const control = executions.filter((execution) =>
    execution.stage !== "perturbation" && isValidObservation(execution));
  const controlFailures = control.filter((execution) =>
    execution.status === "failed" && execution.reproducedOriginalFailure === true).length;
  const controlRate = control.length ? controlFailures / control.length : 0;
  const byArm = new Map();

  for (const execution of executions) {
    if (execution.stage !== "perturbation" || !execution.perturbationArm ||
        !isValidObservation(execution)) continue;
    const stats = byArm.get(execution.perturbationArm) ?? { validRuns: 0, reproducedRuns: 0 };
    stats.validRuns += 1;
    if (execution.status === "failed" && execution.reproducedOriginalFailure === true) {
      stats.reproducedRuns += 1;
    }
    byArm.set(execution.perturbationArm, stats);
  }

  const candidates = [...byArm.entries()]
    .map(([arm, stats]) => ({
      arm,
      ...stats,
      failureRate: stats.reproducedRuns / stats.validRuns,
    }))
    .filter((arm) => arm.reproducedRuns > 0)
    .sort((left, right) => right.failureRate - left.failureRate ||
      right.reproducedRuns - left.reproducedRuns || left.arm.localeCompare(right.arm));
  const strongest = candidates[0];
  if (!strongest) {
    return {
      status: "suspected",
      suspectedCause: null,
      confirmedCause: null,
      evidence: {
        controlRuns: control.length,
        controlReproducedRuns: controlFailures,
        controlFailureRate: controlRate,
        testedArms: [...byArm.entries()].map(([arm, stats]) => ({ arm, ...stats })),
      },
    };
  }

  const cause = CAUSE_LABELS[strongest.arm] ?? strongest.arm.replace(/_/g, " ");
  const confirmed = control.length > 0 && controlFailures === 0 && strongest.reproducedRuns >= 2;
  return {
    status: confirmed ? "confirmed" : "suspected",
    suspectedCause: confirmed ? null : cause,
    confirmedCause: confirmed ? cause : null,
    evidence: {
      controlRuns: control.length,
      controlReproducedRuns: controlFailures,
      controlFailureRate: controlRate,
      arm: strongest.arm,
      armRuns: strongest.validRuns,
      armReproducedRuns: strongest.reproducedRuns,
      armFailureRate: strongest.failureRate,
      increasedComparedWithControl: strongest.failureRate > controlRate,
    },
  };
}
