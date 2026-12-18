import { z } from "zod";

const explanationSchema = z.object({
  causeCategory: z.enum([
    "timing",
    "async",
    "shared_state",
    "order_dependence",
    "randomness",
    "environment",
    "resource_limits",
    "other",
  ]),
  explanation: z.string().min(1).max(280)
    .refine((value) => value.split(/\r?\n/).length <= 2, "Explanation must be at most two lines."),
  evidenceCited: z.array(z.string().min(1)).min(1).max(8),
  suggestedFix: z.string().min(1).max(400),
  confidence: z.enum(["confirmed", "suspected"]),
}).strict();

function isLoopbackHostname(hostname) {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "localhost" || normalized === "127.0.0.1" || normalized === "::1";
}

export function validateLocalExplanation(value, evidenceIds, confidence) {
  const explanation = explanationSchema.parse(value);
  if (!explanation.evidenceCited.every((id) => evidenceIds.includes(id))) {
    throw new Error("Local model cited evidence that is not present in the evidence package.");
  }
  if (confidence === "suspected" && explanation.confidence === "confirmed") {
    throw new Error("Local model confidence cannot exceed the campaign confidence.");
  }
  return explanation;
}

export function createLocalExplanationClient({
  endpointUrl = "http://127.0.0.1:8001/explain",
  fetchImpl = globalThis.fetch,
  timeoutMs = 60_000,
} = {}) {
  const url = new URL(endpointUrl);
  if (url.protocol !== "http:" || !isLoopbackHostname(url.hostname) ||
      url.username || url.password || url.search || url.hash) {
    throw new Error("The explanation model endpoint must be a local HTTP loopback URL.");
  }
  if (typeof fetchImpl !== "function" || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1000) {
    throw new Error("A fetch implementation and valid explanation timeout are required.");
  }

  return async function explain({ evidence, evidenceIds, confidence }) {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ evidence, evidenceIds, confidence }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      throw new Error(`Local explanation model returned HTTP ${response.status}.`);
    }
    let result;
    try {
      result = await response.json();
    } catch (error) {
      const invalidResponse = new Error("Local explanation model returned invalid JSON.");
      invalidResponse.cause = error;
      throw invalidResponse;
    }
    return validateLocalExplanation(result, evidenceIds, confidence);
  };
}

export function createTemplateExplanation(campaign, evidenceIds) {
  const cause = campaign.confirmedCause ?? campaign.suspectedCause ?? "the test's failure pattern";
  const normalizedCause = cause.toLowerCase();
  const causeCategory = /timer|delay|timeout|timing|sleep/.test(normalizedCause)
    ? "timing"
    : /async|promise|callback/.test(normalizedCause)
      ? "async"
      : /shared|state|concurr/.test(normalizedCause)
        ? "shared_state"
        : /order|shuffle/.test(normalizedCause)
          ? "order_dependence"
          : /random|seed/.test(normalizedCause)
            ? "randomness"
            : /timezone|locale|environment/.test(normalizedCause)
              ? "environment"
              : "other";
  const fixes = {
    timing: "Replace fixed delays with condition-based waits or deterministic fake timers.",
    async: "Await asynchronous work and make cleanup deterministic.",
    shared_state: "Reset shared state between tests and avoid cross-test mutation.",
    order_dependence: "Remove order assumptions and isolate each test's setup.",
    randomness: "Use deterministic seeds and report the seed on failure.",
    environment: "Make locale, timezone, and other environment inputs explicit.",
    resource_limits: "Keep resource-limit kills separate from test-failure evidence.",
    other: "Inspect the cited stack and compare it with the matching failure output.",
  };
  const citations = evidenceIds.slice(0, 3);
  if (!citations.length) throw new Error("Template explanations require at least one evidence citation.");
  const matching = campaign.reproducedRuns ?? 0;
  const valid = campaign.validRuns ?? 0;
  const explanation = `${cause} is the ${campaign.confidence} campaign signal; ${matching} of ${valid} valid reruns matched the CI failure.`;
  return validateLocalExplanation({
    causeCategory,
    explanation,
    evidenceCited: citations,
    suggestedFix: fixes[causeCategory],
    confidence: campaign.confidence,
  }, evidenceIds, campaign.confidence);
}
