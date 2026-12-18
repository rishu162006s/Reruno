import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyCampaign, diagnoseCampaignCause } from "./campaign-analysis.mjs";

test("campaign verdicts count only passes and matching original failures", () => {
  const runs = [
    { status: "failed", reproducedOriginalFailure: true },
    { status: "failed", reproducedOriginalFailure: false },
    { status: "passed" },
    { status: "oom_killed", killedByLimit: true },
  ];

  assert.deepEqual(classifyCampaign(runs), {
    outcome: "flaky",
    confidence: "confirmed",
    reason: "matching_failures_and_passes_observed",
    passedRuns: 1,
    reproducedRuns: 1,
    resourceLimitedRuns: 1,
  });
});

test("all valid matching failures are a confirmed failure", () => {
  const verdict = classifyCampaign([
    { status: "failed", reproducedOriginalFailure: true },
    { status: "failed", reproducedOriginalFailure: true },
    { status: "failed", reproducedOriginalFailure: false },
  ]);
  assert.equal(verdict.outcome, "failing");
  assert.equal(verdict.confidence, "confirmed");
  assert.equal(verdict.reproducedRuns, 2);
});

test("all passes are not reproduced and confidence remains suspected", () => {
  const verdict = classifyCampaign([{ status: "passed" }, { status: "passed" }]);
  assert.equal(verdict.outcome, "not_reproduced");
  assert.equal(verdict.confidence, "suspected");
});

test("resource-killed and unmatched-only campaigns are failing but suspected", () => {
  const resourceOnly = classifyCampaign([
    { status: "oom_killed", killedByLimit: true },
    { status: "timed_out", killedByLimit: true },
  ]);
  const unmatchedOnly = classifyCampaign([
    { status: "failed", reproducedOriginalFailure: false },
  ]);

  assert.equal(resourceOnly.outcome, "failing");
  assert.equal(resourceOnly.confidence, "suspected");
  assert.equal(resourceOnly.reason, "no_valid_runs_after_resource_limits");
  assert.equal(unmatchedOnly.outcome, "failing");
  assert.equal(unmatchedOnly.confidence, "suspected");
  assert.equal(unmatchedOnly.reason, "no_valid_runs_matched_original_signature");
});

test("a perturbation that repeatedly reproduces an absent control failure confirms its cause", () => {
  const diagnosis = diagnoseCampaignCause([
    { stage: "baseline", status: "passed" },
    { stage: "baseline", status: "passed" },
    { stage: "perturbation", perturbationArm: "timer_delay", status: "failed", reproducedOriginalFailure: true },
    { stage: "perturbation", perturbationArm: "timer_delay", status: "failed", reproducedOriginalFailure: true },
    { stage: "perturbation", perturbationArm: "cpu_low", status: "passed" },
  ]);

  assert.equal(diagnosis.status, "confirmed");
  assert.equal(diagnosis.confirmedCause, "timer sensitivity");
  assert.equal(diagnosis.evidence.armReproducedRuns, 2);
});

test("a single perturbation reproduction is reported as suspected", () => {
  const diagnosis = diagnoseCampaignCause([
    { stage: "baseline", status: "passed" },
    { stage: "perturbation", perturbationArm: "timer_delay", status: "failed", reproducedOriginalFailure: true },
  ]);
  assert.equal(diagnosis.status, "suspected");
  assert.equal(diagnosis.suspectedCause, "timer sensitivity");
  assert.equal(diagnosis.confirmedCause, null);
});

test("perturbation failures without valid control runs cannot confirm a cause", () => {
  const diagnosis = diagnoseCampaignCause([
    { stage: "baseline", status: "oom_killed", killedByLimit: true },
    { stage: "perturbation", perturbationArm: "timer_delay", status: "failed", reproducedOriginalFailure: true },
    { stage: "perturbation", perturbationArm: "timer_delay", status: "failed", reproducedOriginalFailure: true },
  ]);
  assert.equal(diagnosis.status, "suspected");
  assert.equal(diagnosis.suspectedCause, "timer sensitivity");
  assert.equal(diagnosis.evidence.controlRuns, 0);
});

test("a tested cause with no increased failure rate stays suspected, not confirmed", () => {
  const diagnosis = diagnoseCampaignCause([
    { stage: "baseline", status: "failed", reproducedOriginalFailure: true },
    { stage: "baseline", status: "passed" },
    { stage: "perturbation", perturbationArm: "timer_delay", status: "failed", reproducedOriginalFailure: true },
    { stage: "perturbation", perturbationArm: "timer_delay", status: "passed" },
  ]);
  assert.equal(diagnosis.status, "suspected");
  assert.equal(diagnosis.suspectedCause, "timer sensitivity");
  assert.equal(diagnosis.evidence.increasedComparedWithControl, false);
});
