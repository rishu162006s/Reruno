export function normalizeFailureSignature(sample) {
  const fields = [sample.type, sample.message, sample.details]
    .filter((value) => typeof value === "string" && value.trim())
    .map((value) => value
      .toLowerCase()
      .replace(/(?:[a-z]:)?[\\/][^\s():]+/gi, "<path>")
      .replace(/:\d+(?::\d+)?\b/g, ":<line>")
      .replace(/\b0x[0-9a-f]+\b/gi, "<address>")
      .replace(/\s+/g, " ")
      .trim());
  return fields.length ? fields.join("|") : null;
}

export function getFailureComparisonCandidates(sample) {
  const details = typeof sample.details === "string" ? sample.details.split(/\r?\n/) : [];
  return [sample.message, ...details]
    .filter((value) => typeof value === "string" && value.trim())
    .filter((value) => !/^\s*at\s+/.test(value));
}

export function matchesOriginalFailure(output, samples) {
  const normalizedOutput = normalizeFailureSignature({ message: output });
  if (!normalizedOutput) return false;
  for (const sample of samples) {
    const candidates = getFailureComparisonCandidates(sample);
    if (candidates.some((candidate) => {
      const normalizedCandidate = normalizeFailureSignature({ message: candidate });
      return normalizedCandidate && normalizedOutput.includes(normalizedCandidate);
    })) {
      return true;
    }
  }
  return false;
}
