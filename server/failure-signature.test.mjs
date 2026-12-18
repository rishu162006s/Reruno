import assert from "node:assert/strict";
import test from "node:test";
import { matchesOriginalFailure, normalizeFailureSignature } from "./failure-signature.mjs";

test("normalizes paths and source line numbers while preserving failure messages", () => {
  assert.equal(
    normalizeFailureSignature({
      type: "AssertionError",
      message: "Expected 2 to equal 3",
      details: "at C:\\repo\\test.js:14:2",
    }),
    "assertionerror|expected 2 to equal 3|at <path>:<line>",
  );
});

test("matches the original assertion message in rerun output, not merely its error type", () => {
  const samples = [{
    type: "AssertionError",
    message: "expected 2 to equal 3",
    details: "AssertionError: expected 2 to equal 3\nat /workspace/test.js:4:2",
  }];
  assert.equal(
    matchesOriginalFailure("AssertionError: expected 2 to equal 3\nat /workspace/test.js:91:7", samples),
    true,
  );
  assert.equal(matchesOriginalFailure("AssertionError: expected 2 to equal 4", samples), false);
});

test("does not treat a shared stack-frame shape as a reproduced failure", () => {
  const samples = [{
    type: "AssertionError",
    message: null,
    details: "at Object.test (/workspace/test.js:4:2)",
  }];
  assert.equal(
    matchesOriginalFailure("TypeError: unrelated\nat Object.test (/workspace/test.js:91:7)", samples),
    false,
  );
});
