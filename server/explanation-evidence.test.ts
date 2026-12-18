import { describe, expect, it } from "vitest";
import { MongoClient } from "mongodb";
import {
  buildExplanationEvidence,
  createExplanationEvidenceStore,
  redactExplanationSecrets,
  type CampaignExplanationContext,
  type ExecutionEvidenceDocument,
} from "./explanation-evidence";

const campaign: CampaignExplanationContext = {
  testName: "should not race",
  outcome: "flaky",
  outcomeReason: "mixed_matching_failures_and_passes",
  confidence: "confirmed",
  suspectedCause: null,
  confirmedCause: "shared_state",
  validRuns: 3,
  passedRuns: 1,
  reproducedRuns: 2,
};

function execution(overrides: Partial<ExecutionEvidenceDocument> = {}): ExecutionEvidenceDocument {
  return {
    packetId: "d9428888-122b-5aa9-8c28-9a9e3b03b6d3",
    executionId: "e27832f2-4ee3-4f82-a4de-3b9ab2057c38",
    attemptNumber: 1,
    repositoryFullName: "owner/repository",
    commitSha: "a".repeat(40),
    testName: campaign.testName,
    stage: "baseline",
    status: "failed",
    durationMs: 120,
    killedByLimit: false,
    reproducedOriginalFailure: true,
    perturbationArm: null,
    testCommand: "npm test",
    outputExcerpt: "AssertionError: expected 1 to equal 2\nat test (test/example.test.js:4:2)",
    failureEvidence: {
      signatureHash: "a".repeat(64),
      type: "AssertionError",
      message: "expected 1 to equal 2",
      stackTrace: "at test (/workspace/test/example.test.js:4:2)",
    },
    sourceContexts: [{
      evidenceId: "source-1",
      filePath: "test/example.test.js",
      line: 4,
      column: 2,
      startLine: 1,
      endLine: 7,
      source: "1: const shared = {};\n4: expect(shared.value).toBe(2);",
    }],
    environment: { TZ: "UTC", nodeVersion: "v22.1.0" },
    createdAt: new Date("2026-01-01T00:00:00Z"),
    ...overrides,
  };
}

describe("buildExplanationEvidence", () => {
  it("deduplicates stack clusters, adds source and pass/fail evidence, and labels confidence", () => {
    const records = [
      execution(),
      execution({
        attemptNumber: 2,
        executionId: "f27832f2-4ee3-4f82-a4de-3b9ab2057c38",
        outputExcerpt: "1 test passed\nno failures",
        status: "passed",
        reproducedOriginalFailure: false,
        failureEvidence: null,
      }),
      execution({
        attemptNumber: 3,
        executionId: "a27832f2-4ee3-4f82-a4de-3b9ab2057c38",
      }),
    ];
    const result = buildExplanationEvidence(records, campaign);

    expect(result.evidence.confidence).toBe("confirmed");
    expect(result.evidence.testSource).toMatchObject({
      filePath: "test/example.test.js",
    });
    expect(result.evidence.failureClusters).toHaveLength(1);
    expect(result.evidence.failureClusters[0]).toMatchObject({ occurrences: 2 });
    expect(result.evidence.passFailDiff).toMatchObject({
      failureOnly: expect.arrayContaining(["AssertionError: expected 1 to equal 2"]),
      passOnly: expect.arrayContaining(["1 test passed"]),
    });
    expect(result.evidenceIds).toContain("stack-1");
    expect(result.evidenceIds).toContain("source-1");
  });

  it("trims verbose logs to the token budget without dropping source or stack evidence", () => {
    const large = execution({
      outputExcerpt: "noisy output ".repeat(1200),
      sourceContexts: [{
        evidenceId: "source-1",
        filePath: "test/example.test.js",
        line: 4,
        column: 2,
        startLine: 1,
        endLine: 31,
        source: Array.from({ length: 31 }, (_, index) =>
          `${index + 1}: expect(shared.value).toBe(${index + 1});`).join("\n"),
      }],
      failureEvidence: {
        signatureHash: "b".repeat(64),
        type: "AssertionError",
        message: "expected 1 to equal 2",
        stackTrace: "at test (/workspace/test/example.test.js:4:2)\n".repeat(80),
      },
    });
    const result = buildExplanationEvidence([large], campaign, 1500);

    expect(result.tokenEstimate).toBeLessThanOrEqual(1500);
    expect(result.evidence.testSource).not.toBeNull();
    expect(result.evidence.failureClusters[0].stackTrace).toContain("example.test.js");
    expect(JSON.stringify(result.evidence)).not.toContain("noisy output");
  });
});

it("redacts provider tokens and key-value secrets", () => {
  const result = redactExplanationSecrets(
    "HUGGINGFACEHUB_API_TOKEN=hf_abcdefghijklmnopqrstuvwxyz123456 password: hunter2 AKIA1234567890ABCDEF",
  );
  expect(result).not.toContain("hf_abcdefghijklmnopqrstuvwxyz123456");
  expect(result).not.toContain("hunter2");
  expect(result).not.toContain("AKIA1234567890ABCDEF");
});

it("redacts secret environment values and database URL credentials", () => {
  const result = buildExplanationEvidence([
    execution({
      environment: {
        HUGGINGFACEHUB_API_TOKEN: "hf_abcdefghijklmnopqrstuvwxyz123456",
        DATABASE_URL: "postgres://reruno:database-password@localhost/reruno",
        TZ: "UTC",
      },
    }),
  ], campaign);

  expect(JSON.stringify(result.evidence)).not.toContain("hf_abcdefghijklmnopqrstuvwxyz123456");
  expect(JSON.stringify(result.evidence)).not.toContain("database-password");
  expect(result.evidence.environment[0]).toMatchObject({
    HUGGINGFACEHUB_API_TOKEN: "[REDACTED]",
    DATABASE_URL: "[REDACTED]",
    TZ: "UTC",
  });
});

const mongoUri = process.env.MONGODB_URI;
describe.skipIf(!mongoUri)("MongoDB explanation evidence store", () => {
  it("persists execution evidence and caches validated explanations", async () => {
    const client = new MongoClient(mongoUri!, { serverSelectionTimeoutMS: 5000 });
    const db = client.db(`reruno_test_${Date.now()}`);
    try {
      await client.connect();
      const store = createExplanationEvidenceStore(db);
      await store.ensureIndexes();
      await store.recordExecution(execution());
      const collected = await store.collect(
        "d9428888-122b-5aa9-8c28-9a9e3b03b6d3",
        campaign,
      );
      expect(collected.evidence.testName).toBe(campaign.testName);
      expect(collected.evidenceIds).toContain("stack-1");

      const explanation = {
        causeCategory: "shared_state" as const,
        explanation: "Shared state produced a matching failure in reruns.",
        evidenceCited: ["stack-1"],
        suggestedFix: "Reset shared state between tests.",
        confidence: "confirmed" as const,
      };
      await store.saveExplanation(
        "d9428888-122b-5aa9-8c28-9a9e3b03b6d3",
        "c".repeat(64),
        explanation,
      );
      expect(await store.getCached(
        "d9428888-122b-5aa9-8c28-9a9e3b03b6d3",
        "c".repeat(64),
      )).toEqual(explanation);
    } finally {
      await db.dropDatabase();
      await client.close();
    }
  });
});
