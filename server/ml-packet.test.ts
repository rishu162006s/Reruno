import { describe, expect, it } from "vitest";
import { buildPacket, mlPacketSchema } from "./ml-packet";

const suspect = {
  test_id: "test-1",
  status: "failed" as const,
  duration_ms: 180,
  error_message: "AssertionError: expected 3 to equal 4",
  started_at: "2026-06-01T12:00:00.000Z",
  commit_sha: "abc123",
  branch: "main",
};

const baseContext = {
  repo_id: 42,
  run_id: 9001,
  run_attempt: 2,
  default_branch: "main",
  ci_retry_passed: 1 as const,
};

function result(
  status: "passed" | "failed" | "skipped",
  overrides: Record<string, unknown> = {},
) {
  return {
    test_id: suspect.test_id,
    status,
    duration_ms: 100,
    error_message: status === "failed" ? "AssertionError: expected 5 to equal 6" : null,
    started_at: "2026-06-01T11:00:00.000Z",
    commit_sha: "abc123",
    branch: "main",
    run_id: 8001,
    run_attempt: 1,
    ...overrides,
  };
}

function packet(
  overrides: {
    current?: Record<string, unknown>;
    run?: ReturnType<typeof result>[];
    history?: ReturnType<typeof result>[];
    context?: Record<string, unknown>;
  } = {},
) {
  return buildPacket(
    { ...suspect, ...overrides.current },
    overrides.run ?? [result("failed"), result("passed", { test_id: "test-2" })],
    overrides.history ?? [],
    { ...baseContext, ...overrides.context },
  );
}

describe("buildPacket", () => {
  it.each([
    ["timeout", "The operation timed out"],
    ["connection", "ECONNRESET while connecting"],
    ["assertion", "AssertionError: values differ"],
    ["other", "Unexpected worker termination"],
  ] as const)("classifies %s errors", (expected, errorMessage) => {
    expect(packet({ current: { error_message: errorMessage } }).features.error_type).toBe(expected);
  });

  it("uses the default timeout and marks durations at or above 90 percent", () => {
    expect(packet({ current: { duration_ms: 4500 } }).features.near_timeout).toBe(1);
    expect(packet({ current: { duration_ms: 4499 } }).features.near_timeout).toBe(0);
    expect(packet({ current: { duration_ms: null } }).features.near_timeout).toBeNull();
  });

  it("calculates a z-score from at least five passing history durations", () => {
    const history = Array.from({ length: 5 }, (_, index) =>
      result("passed", { duration_ms: [100, 100, 100, 100, 200][index] }),
    );
    expect(packet({ current: { duration_ms: 180 }, history }).features.duration_z_score).toBe(1.5);
    expect(packet({ history: history.slice(0, 4) }).features.duration_z_score).toBeNull();
    expect(packet({
      history: Array.from({ length: 5 }, () => result("passed", { duration_ms: 100 })),
    }).features.duration_z_score).toBeNull();
  });

  it("counts failed tests and calculates the fraction over all run tests", () => {
    const features = packet({
      run: [result("failed"), result("failed", { test_id: "test-2" }), result("skipped", { test_id: "test-3" })],
    }).features;
    expect(features.failed_tests_in_run).toBe(2);
    expect(features.failure_fraction_in_run).toBe(0.666667);
    expect(packet({ run: [] }).features.failure_fraction_in_run).toBeNull();
  });

  it("copies run attempt and caller-provided retry outcome", () => {
    const features = packet({
      context: { run_attempt: 3, ci_retry_passed: null },
    }).features;
    expect(features.run_attempt).toBe(3);
    expect(features.ci_retry_passed).toBeNull();
  });

  it("compares the suspect branch with the repository default branch", () => {
    expect(packet().features.is_default_branch).toBe(1);
    expect(packet({ current: { branch: "feature" } }).features.is_default_branch).toBe(0);
    expect(packet({ context: { default_branch: null } }).features.is_default_branch).toBeNull();
  });

  it("detects a same-test, same-commit pass/fail flip", () => {
    const history = [
      result("passed"),
      result("failed", { started_at: "2026-06-01T10:00:00.000Z" }),
    ];
    expect(packet({ history }).features.same_commit_flip).toBe(1);
    expect(packet({ history: [result("passed", { commit_sha: "other" })] }).features.same_commit_flip).toBe(0);
    expect(packet({ current: { commit_sha: null }, history }).features.same_commit_flip).toBeNull();
  });

  it("calculates historical failure rate while ignoring skipped results", () => {
    const features = packet({
      history: [result("failed"), result("passed"), result("skipped")],
    }).features;
    expect(features.fail_rate_last_50).toBe(0.5);
    expect(packet().features.fail_rate_last_50).toBeNull();
  });

  it("counts pass/fail transitions and ignores skipped entries", () => {
    const history = [
      result("passed"),
      result("skipped"),
      result("failed"),
      result("passed"),
    ];
    expect(packet({ history }).features.flip_count_50).toBe(2);
  });

  it("calculates duration coefficient of variation for at least five durations", () => {
    const history = [100, 100, 100, 100, 200].map((duration_ms) =>
      result("passed", { duration_ms }),
    );
    expect(packet({ history }).features.duration_cv).toBe(0.333333);
    expect(packet({ history: history.slice(0, 4) }).features.duration_cv).toBeNull();
  });

  it("counts passes from the newest end of history", () => {
    const history = [
      result("passed"),
      result("passed", { started_at: "2026-06-01T10:00:00.000Z" }),
      result("failed", { started_at: "2026-06-01T09:00:00.000Z" }),
      result("passed", { started_at: "2026-06-01T08:00:00.000Z" }),
    ];
    expect(packet({ history }).features.consecutive_passes_before).toBe(2);
  });

  it("calculates the share of past failures that passed on a later attempt of that run", () => {
    const history = [
      result("passed", { run_id: 1, run_attempt: 2 }),
      result("failed", { run_id: 1, run_attempt: 1 }),
      result("failed", { run_id: 2, run_attempt: 1 }),
    ];
    expect(packet({ history }).features.retry_pass_rate).toBe(0.5);
    expect(packet().features.retry_pass_rate).toBeNull();
  });

  it("matches normalized prior failure signatures without returning raw errors", () => {
    const history = [result("failed", {
      error_message: "AssertionError: expected 9 to equal 8",
    })];
    const output = packet({ history });
    expect(output.features.same_signature_seen_before).toBe(1);
    expect(JSON.stringify(output)).not.toContain("expected 3 to equal 4");
    expect(JSON.stringify(output)).not.toContain("expected 9 to equal 8");
    expect(packet({ current: { error_message: null }, history }).features.same_signature_seen_before).toBeNull();
  });

  it("reports days since the latest prior failure, or 999 when there is none", () => {
    const history = [result("failed", { started_at: "2026-05-30T12:00:00.000Z" })];
    expect(packet({ history }).features.days_since_last_failure).toBe(2);
    expect(packet().features.days_since_last_failure).toBe(999);
  });

  it("returns the validated exact packet shape and the retained history count", () => {
    const output = packet({ history: [result("passed")] });
    expect(mlPacketSchema.parse(output)).toEqual(output);
    expect(Object.keys(output).sort()).toEqual([
      "feature_version", "features", "packet_id", "repo_id", "run_id", "suspect_at", "test_id",
    ]);
    expect(Object.keys(output.features).sort()).toEqual([
      "ci_retry_passed", "consecutive_passes_before", "days_since_last_failure",
      "duration_cv", "duration_ms", "duration_z_score", "error_type", "fail_rate_last_50",
      "failed_tests_in_run", "failure_fraction_in_run", "flip_count_50", "is_default_branch",
      "near_timeout", "retry_pass_rate", "run_attempt", "runs_in_history",
      "same_commit_flip", "same_signature_seen_before",
    ]);
    expect(output.features.runs_in_history).toBe(1);
    expect(output.packet_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("returns null for unavailable history features when history is empty", () => {
    const features = packet().features;
    expect(features.duration_z_score).toBeNull();
    expect(features.fail_rate_last_50).toBeNull();
    expect(features.duration_cv).toBeNull();
    expect(features.retry_pass_rate).toBeNull();
    expect(features.same_signature_seen_before).toBe(0);
    expect(features.runs_in_history).toBe(0);
  });

  it("excludes same-time and future history rows to prevent temporal leakage", () => {
    const history = [
      result("passed", { started_at: "2026-06-01T11:00:00.000Z" }),
      result("failed", {
        started_at: suspect.started_at,
        error_message: suspect.error_message,
      }),
      result("failed", {
        started_at: "2026-06-01T13:00:00.000Z",
        error_message: suspect.error_message,
      }),
    ];
    const features = packet({ history }).features;
    expect(features.runs_in_history).toBe(1);
    expect(features.fail_rate_last_50).toBe(0);
    expect(features.same_commit_flip).toBe(0);
    expect(features.same_signature_seen_before).toBe(0);
  });
});
