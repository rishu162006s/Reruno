import { describe, expect, it } from "vitest";
import { datasetColumns, serializeDataset } from "./ml-packet-export";

describe("actual CI dataset CSV export", () => {
  it("uses the supplied dataset's exact column order", () => {
    expect(datasetColumns).toEqual([
      "sample_id",
      "repo_id",
      "test_id",
      "suspect_at",
      "source",
      "feature_version",
      "selected_by",
      "error_type",
      "near_timeout",
      "duration_ms",
      "duration_z_score",
      "failed_tests_in_run",
      "failure_fraction_in_run",
      "run_attempt",
      "ci_retry_passed",
      "is_default_branch",
      "same_commit_flip",
      "fail_rate_last_50",
      "flip_count_50",
      "duration_cv",
      "consecutive_passes_before",
      "retry_pass_rate",
      "same_signature_seen_before",
      "days_since_last_failure",
      "runs_in_history",
      "rerun_n",
      "rerun_failures",
      "label_flaky",
    ]);
  });

  it("writes missing values as empty CSV cells and escapes commas and quotes", () => {
    expect(serializeDataset([{
      sample_id: "sample-1",
      repo_id: "owner/repo",
      error_type: 'assertion, "expected"',
      label_flaky: null,
    }])).toBe(
      "sample_id,repo_id,test_id,suspect_at,source,feature_version,selected_by,error_type,near_timeout,duration_ms,duration_z_score,failed_tests_in_run,failure_fraction_in_run,run_attempt,ci_retry_passed,is_default_branch,same_commit_flip,fail_rate_last_50,flip_count_50,duration_cv,consecutive_passes_before,retry_pass_rate,same_signature_seen_before,days_since_last_failure,runs_in_history,rerun_n,rerun_failures,label_flaky\r\n" +
      'sample-1,owner/repo,,,,,,"assertion, ""expected""",,,,,,,,,,,,,,,,,,,,\r\n',
    );
  });

  it("keeps labels and rerun outcomes blank instead of fabricating them", () => {
    const csv = serializeDataset([{
      sample_id: "sample-2",
      rerun_n: null,
      rerun_failures: null,
      label_flaky: null,
    }]);
    expect(csv.split("\r\n")[1]?.split(",").slice(-3)).toEqual(["", "", ""]);
  });
});
