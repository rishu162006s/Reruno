import assert from "node:assert/strict";
import test from "node:test";
import {
  createLocalExplanationClient,
  createTemplateExplanation,
  validateLocalExplanation,
} from "./local-explanation.mjs";

test("refuses hosted endpoints so repository evidence stays local", () => {
  assert.throws(
    () => createLocalExplanationClient({ endpointUrl: "https://api-inference.huggingface.co" }),
    /local HTTP loopback URL/,
  );
});

test("validates citations, line count, and confidence against the package", () => {
  const base = {
    causeCategory: "timing",
    explanation: "The timer arm reproduced the matching failure.",
    evidenceCited: ["stack-1"],
    suggestedFix: "Replace fixed delays with a condition-based wait.",
    confidence: "suspected",
  };
  assert.deepEqual(validateLocalExplanation(base, ["stack-1"], "suspected"), base);
  assert.throws(() => validateLocalExplanation({
    ...base,
    evidenceCited: ["missing"],
  }, ["stack-1"], "suspected"), /not present/);
  assert.throws(() => validateLocalExplanation({
    ...base,
    confidence: "confirmed",
  }, ["stack-1"], "suspected"), /cannot exceed/);
  assert.throws(() => validateLocalExplanation({
    ...base,
    explanation: "one\ntwo\nthree",
  }, ["stack-1"], "suspected"), /two lines/);
});

test("calls the local endpoint with structured evidence and validates its response", async () => {
  let request;
  const explain = createLocalExplanationClient({
    endpointUrl: "http://127.0.0.1:8001/explain",
    fetchImpl: async (url, options) => {
      request = { url: String(url), options };
      return {
        ok: true,
        async json() {
          return {
            causeCategory: "timing",
            explanation: "The timer condition reproduced the CI signature.",
            evidenceCited: ["source-1"],
            suggestedFix: "Replace the fixed timeout with a condition-based wait.",
            confidence: "confirmed",
          };
        },
      };
    },
  });
  const result = await explain({
    evidence: { testName: "timer test" },
    evidenceIds: ["source-1"],
    confidence: "confirmed",
  });
  assert.equal(request.url, "http://127.0.0.1:8001/explain");
  assert.equal(request.options.method, "POST");
  assert.deepEqual(JSON.parse(request.options.body), {
    evidence: { testName: "timer test" },
    evidenceIds: ["source-1"],
    confidence: "confirmed",
  });
  assert.equal(result.causeCategory, "timing");
});

test("creates a clearly labeled deterministic fallback", () => {
  const fallback = createTemplateExplanation({
    suspectedCause: "timer_delay",
    confidence: "suspected",
    reproducedRuns: 2,
    validRuns: 5,
  }, ["stack-1"]);
  assert.equal(fallback.causeCategory, "timing");
  assert.equal(fallback.confidence, "suspected");
  assert.match(fallback.suggestedFix, /fixed delays/);
});
