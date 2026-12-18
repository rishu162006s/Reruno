import { createHash } from "node:crypto";
import { getFailureComparisonCandidates, normalizeFailureSignature } from "../server/failure-signature.mjs";

const STACK_LINE = /^\s*at\s+/;
const MAX_STACK_LENGTH = 16 * 1024;
const MAX_STACK_LINES = 40;

function cleanLine(line) {
  return line
    .replace(/^\d{4}-\d\d-\d\dT\S+\s+/, "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .trimEnd();
}

export function extractFailureEvidence(output, samples) {
  if (typeof output !== "string" || !Array.isArray(samples)) return null;
  const normalizedOutput = normalizeFailureSignature({ message: output });
  const sample = samples.find((candidate) =>
    getFailureComparisonCandidates(candidate).some((message) => {
      const normalizedMessage = normalizeFailureSignature({ message });
      return normalizedMessage && normalizedOutput?.includes(normalizedMessage);
    }));
  if (!sample) return null;

  const lines = output.split(/\r?\n/).map(cleanLine);
  const matchedLine = lines.findIndex((line) => {
    const normalizedLine = normalizeFailureSignature({ message: line });
    return getFailureComparisonCandidates(sample).some((message) => {
      const normalizedMessage = normalizeFailureSignature({ message });
      return normalizedMessage && normalizedLine?.includes(normalizedMessage);
    });
  });
  const stackTrace = (matchedLine < 0 ? lines : lines.slice(matchedLine + 1))
    .filter((line) => STACK_LINE.test(line))
    .slice(0, MAX_STACK_LINES)
    .join("\n")
    .slice(0, MAX_STACK_LENGTH);
  const type = typeof sample.type === "string" ? sample.type.trim() : "";
  const message = typeof sample.message === "string" && sample.message.trim()
    ? sample.message.trim().slice(0, 4000)
    : getFailureComparisonCandidates(sample)[0]?.slice(0, 4000) ?? "Original CI failure";
  const normalized = normalizeFailureSignature({ type, message, details: stackTrace }) ??
    normalizeFailureSignature({ message });

  return {
    signatureHash: createHash("sha256").update(normalized).digest("hex"),
    type: type.slice(0, 500),
    message,
    stackTrace,
  };
}
