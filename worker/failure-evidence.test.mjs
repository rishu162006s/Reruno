import assert from "node:assert/strict";
import { test } from "node:test";
import { extractFailureEvidence } from "./failure-evidence.mjs";

test("extracts a representative stack only for the matching CI failure", () => {
  const evidence = extractFailureEvidence([
    "2026-03-15T10:00:00.000Z AssertionError: expected 1 to equal 2",
    "2026-03-15T10:00:00.000Z     at Context.<anonymous> (C:\\repo\\test\\timer.test.js:12:8)",
    "2026-03-15T10:00:00.000Z     at process.processImmediate (node:internal/timers:476:21)",
  ].join("\n"), [{
    type: "AssertionError",
    message: "expected 1 to equal 2",
    details: "AssertionError: expected 1 to equal 2",
  }]);

  assert.equal(evidence.type, "AssertionError");
  assert.equal(evidence.message, "expected 1 to equal 2");
  assert.match(evidence.stackTrace, /Context\.<anonymous>/);
  assert.doesNotMatch(evidence.stackTrace, /2026-03-15T/);
});

test("normalizes line numbers and paths into the same failure cluster", () => {
  const samples = [{
    type: "AssertionError",
    message: "expected 1 to equal 2",
    details: "expected 1 to equal 2",
  }];
  const first = extractFailureEvidence(
    "AssertionError: expected 1 to equal 2\n    at run (C:\\repo\\test.js:1:2)",
    samples,
  );
  const second = extractFailureEvidence(
    "AssertionError: expected 1 to equal 2\n    at run (D:\\agent\\test.js:99:20)",
    samples,
  );
  assert.equal(first.signatureHash, second.signatureHash);
});

test("does not produce failure evidence when the output does not match the CI signature", () => {
  assert.equal(extractFailureEvidence("TypeError: unrelated", [{
    type: "AssertionError",
    message: "expected 1 to equal 2",
    details: "",
  }]), null);
});
