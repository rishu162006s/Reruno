import assert from "node:assert/strict";
import { test } from "node:test";
import { detectTestSuspects, evaluateTestHistory } from "./suspect-detector.mjs";

function observation(index, overrides = {}) {
  return {
    runId: `run-${index}`,
    runAttempt: 1,
    commitSha: `commit-${index}`,
    completedAt: new Date(Date.UTC(2026, 0, index + 1)).toISOString(),
    status: "passed",
    durationMs: 100,
    failureSamples: [],
    ...overrides,
  };
}

function detect(history) {
  return detectTestSuspects(history.map((item) => ({
    suiteName: "unit",
    className: "example.FlakySuite",
    testName: "sometimes fails",
    ...item,
  })))[0];
}

test("flags opposite outcomes for the same commit as a high-confidence suspect", () => {
  const result = detect([
    observation(0, { status: "passed", commitSha: "same-commit" }),
    observation(1, { status: "failed", commitSha: "same-commit" }),
  ]);

  assert.equal(result.suspected, true);
  assert.equal(result.score, 100);
  assert.equal(result.evidence.signals[0].code, "same_commit_pass_fail");
});

test("flags a failed test that passes on a later CI retry and records retries required", () => {
  const result = detect([
    observation(0, { runId: "rerun-1", runAttempt: 1, status: "failed" }),
    observation(1, { runId: "rerun-1", runAttempt: 3, status: "passed" }),
  ]);

  assert.equal(result.suspected, true);
  assert.equal(result.evidence.metrics.retriesToPass, 2);
  assert.ok(result.evidence.signals.some((signal) => signal.code === "failed_then_passed_rerun"));
});

test("requires five observations and independent supporting signals for a balanced suspect", () => {
  const history = [
    observation(0, { status: "failed", durationMs: 100, failureSamples: [{ type: "AssertionError", message: "expected A" }] }),
    observation(1, { status: "failed", durationMs: 110, failureSamples: [{ type: "TypeError", message: "expected B" }] }),
    observation(2, { status: "passed", durationMs: 90 }),
    observation(3, { status: "passed", durationMs: 500 }),
    observation(4, { status: "failed", durationMs: 120, failureSamples: [{ type: "AssertionError", message: "expected A" }] }),
  ];
  const result = detect(history);

  assert.equal(result.observationCount, 5);
  assert.equal(result.suspected, true);
  assert.ok(result.evidence.signals.some((signal) => signal.code === "historical_outcome_instability"));
  assert.ok(result.evidence.signals.some((signal) => signal.code === "execution_time_variance"));
  assert.ok(result.evidence.signals.some((signal) => signal.code === "stack_trace_variation"));
});

test("does not flag one moderate signal by itself", () => {
  const result = detect([
    observation(0, { status: "failed", failureSamples: [{ type: "AssertionError", message: "expected A" }] }),
    observation(1, { status: "failed", failureSamples: [{ type: "AssertionError", message: "expected A" }] }),
    observation(2, { status: "failed", failureSamples: [{ type: "AssertionError", message: "expected A" }] }),
    observation(3, { status: "passed" }),
    observation(4, { status: "passed" }),
  ]);

  assert.equal(result.suspected, false);
  assert.equal(result.evidence.signals.length, 1);
});

test("does not mistake persistent failures for flaky tests", () => {
  const result = detect([
    observation(0, { status: "failed", durationMs: 50, failureSamples: [{ type: "TypeError", message: "A" }] }),
    observation(1, { status: "failed", durationMs: 100, failureSamples: [{ type: "TypeError", message: "B" }] }),
    observation(2, { status: "failed", durationMs: 200, failureSamples: [{ type: "RangeError", message: "C" }] }),
    observation(3, { status: "failed", durationMs: 400, failureSamples: [{ type: "RangeError", message: "D" }] }),
    observation(4, { status: "failed", durationMs: 800, failureSamples: [{ type: "Error", message: "E" }] }),
  ]);

  assert.equal(result.suspected, false);
});

test("normalizes source paths and line numbers before comparing failure traces", () => {
  const result = evaluateTestHistory([
    observation(0, {
      status: "failed",
      failureSamples: [{ type: "AssertionError", message: "failed", details: "at C:\\work\\repo\\test.js:10:2" }],
    }),
    observation(1, {
      status: "failed",
      failureSamples: [{ type: "AssertionError", message: "failed", details: "at D:\\temp\\test.js:98:4" }],
    }),
  ]);

  assert.equal(result.evidence.metrics.distinctFailureSignatures, 1);
  assert.ok(!result.evidence.signals.some((signal) => signal.code === "stack_trace_variation"));
});

test("reports test-order and parallel-execution factors as unavailable without controlled rerun data", () => {
  const result = evaluateTestHistory([observation(0)]);

  assert.deepEqual(result.evidence.unavailableFactors.map((factor) => factor.code), [
    "execution_order_dependency",
    "parallel_vs_sequential",
  ]);
  assert.ok(result.evidence.unavailableFactors.every((factor) => factor.status === "insufficient_data"));
});
