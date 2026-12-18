import assert from "node:assert/strict";
import test from "node:test";
import { createRerunProcessor } from "./rerun-processor.mjs";

const packetId = "d9428888-122b-5aa9-8c28-9a9e3b03b6d3";

function createStore(overrides = {}) {
  const calls = { lease: [], renew: [], environment: [], completion: [] };
  const store = {
    tryStartLease: async (...args) => {
      calls.lease.push(args);
      return {
        status: "claimed",
        executionId: "e27832f2-4ee3-4f82-a4de-3b9ab2057c38",
        attemptNumber: 1,
        context: { packetId },
      };
    },
    renewLease: async (...args) => {
      calls.renew.push(args);
      return true;
    },
    saveEnvironment: async (...args) => calls.environment.push(args),
    completeExecution: async (result) => calls.completion.push(result),
    ...overrides,
  };
  return { store, calls };
}

function createExecutor(overrides = {}) {
  const calls = { prepare: 0, execute: 0, cleanup: [] };
  const executor = {
    prepare: async (_context, options) => {
      calls.prepare += 1;
      await options.onPrepared({ lockfileSha256: "abc" });
      return { imageName: "reruno/run:test" };
    },
    execute: async () => {
      calls.execute += 1;
      return {
        status: "passed",
        exitCode: 0,
        durationMs: 125,
        outputExcerpt: "1 test passed",
        errorMessage: null,
      };
    },
    cleanup: async (prepared) => calls.cleanup.push(prepared),
    ...overrides,
  };
  return { executor, calls };
}

test("claims a lease, records environment and persists an execution result", async () => {
  const { store, calls: storeCalls } = createStore();
  const { executor, calls: executorCalls } = createExecutor();
  const processJob = createRerunProcessor({
    rerunStore: store,
    executor,
    workerId: "worker-1",
    leaseDurationMs: 10_000,
    logger: { error() {} },
  });
  const result = await processJob({ data: { packet: { packet_id: packetId } } });

  assert.equal(result.status, "passed");
  assert.equal(result.attemptNumber, 1);
  assert.equal(storeCalls.lease[0][0], packetId);
  assert.equal(storeCalls.environment[0][1], "worker-1");
  assert.equal(storeCalls.completion[0].status, "passed");
  assert.equal(storeCalls.completion[0].exitCode, 0);
  assert.equal(executorCalls.prepare, 1);
  assert.equal(executorCalls.execute, 1);
  assert.equal(executorCalls.cleanup[0].imageName, "reruno/run:test");
});

test("does not execute a job whose database lease is already held", async () => {
  const { store, calls } = createStore({
    tryStartLease: async (...args) => {
      calls.lease.push(args);
      return { status: "busy" };
    },
  });
  const { executor, calls: executorCalls } = createExecutor();
  const processJob = createRerunProcessor({
    rerunStore: store,
    executor,
    workerId: "worker-2",
    leaseDurationMs: 10_000,
  });
  const result = await processJob({ data: { packet: { packet_id: packetId } } });

  assert.equal(result.status, "busy");
  assert.equal(executorCalls.prepare, 0);
  assert.equal(calls.completion.length, 0);
});

test("persists unsupported projects as terminal rerun outcomes", async () => {
  const { store, calls } = createStore();
  const { executor, calls: executorCalls } = createExecutor({
    prepare: async () => {
      const error = new Error("Missing package lock.");
      error.code = "RERUN_UNSUPPORTED";
      throw error;
    },
  });
  const processJob = createRerunProcessor({
    rerunStore: store,
    executor,
    workerId: "worker-3",
    leaseDurationMs: 10_000,
    logger: { error() {} },
  });

  const result = await processJob({ data: { packet: { packet_id: packetId } } });
  assert.equal(result.status, "unsupported");
  assert.equal(calls.completion[0].status, "unsupported");
  assert.match(calls.completion[0].errorMessage, /package lock/);
  assert.deepEqual(executorCalls.cleanup, [undefined]);
});

test("persists stack evidence only with its matching original failure result", async () => {
  const { store, calls } = createStore();
  const evidence = {
    signatureHash: "a".repeat(64),
    type: "AssertionError",
    message: "expected 2 to equal 3",
    stackTrace: "at test (test.js:1:2)",
  };
  const { executor } = createExecutor({
    execute: async () => ({
      status: "failed",
      exitCode: 1,
      durationMs: 125,
      outputExcerpt: "AssertionError: expected 2 to equal 3",
      reproducedOriginalFailure: true,
      failureEvidence: evidence,
    }),
  });
  const processJob = createRerunProcessor({
    rerunStore: store,
    executor,
    workerId: "worker-evidence",
    leaseDurationMs: 10_000,
  });

  await processJob({ data: { packet: { packet_id: packetId } } });
  assert.equal(calls.completion[0].failureEvidence, evidence);
});

test("stores bounded source evidence for the local explanation path", async () => {
  const { store } = createStore({
    tryStartLease: async () => ({
      status: "claimed",
      executionId: "e27832f2-4ee3-4f82-a4de-3b9ab2057c38",
      attemptNumber: 2,
      context: {
        packetId,
        repositoryFullName: "owner/repository",
        commitSha: "a".repeat(40),
        testName: "should be stable",
        stage: "baseline",
        originalFailureFingerprint: "a".repeat(64),
      },
    }),
  });
  const records = [];
  const { executor } = createExecutor({
    prepare: async (_context, options) => {
      await options.onPrepared({ nodeVersion: "v22.1.0", npmVersion: "10.8.0" });
      return { testCommand: "npm test", metadata: { nodeVersion: "v22.1.0" } };
    },
    execute: async () => ({
      status: "failed",
      exitCode: 1,
      durationMs: 125,
      outputExcerpt: "AssertionError: expected 2 to equal 3",
      reproducedOriginalFailure: true,
      failureEvidence: {
        signatureHash: "a".repeat(64),
        type: "AssertionError",
        message: "expected 2 to equal 3",
        stackTrace: "at test (/workspace/test/example.test.js:4:2)",
      },
      sourceContexts: [{
        evidenceId: "source-1",
        filePath: "test/example.test.js",
        line: 4,
        column: 2,
        startLine: 1,
        endLine: 7,
        source: "4: expect(actual).toBe(expected);",
      }],
      executionConfig: {
        perturbationArm: null,
        cpuLimit: "2",
        environment: { TZ: "UTC" },
      },
    }),
  });
  const processJob = createRerunProcessor({
    rerunStore: store,
    explanationStore: {
      recordExecution: async (record) => records.push(record),
    },
    executor,
    workerId: "worker-evidence",
    leaseDurationMs: 10_000,
  });

  await processJob({ data: { packet: { packet_id: packetId } } });
  assert.equal(records.length, 1);
  assert.equal(records[0].packetId, packetId);
  assert.equal(records[0].sourceContexts[0].filePath, "test/example.test.js");
  assert.equal(records[0].environment.TZ, "UTC");
});

test("persists the selected UCB1 arm before executing a perturbation", async () => {
  const calls = { selected: [], config: [], executedWith: null, completion: [] };
  const { store } = createStore({
    tryStartLease: async () => ({
      status: "claimed",
      executionId: "e27832f2-4ee3-4f82-a4de-3b9ab2057c38",
      attemptNumber: 51,
      context: {
        packetId,
        stage: "perturbation",
        originalFailureFingerprint: "a".repeat(64),
      },
    }),
    selectPerturbationArm: async (selection) => {
      calls.selected.push(selection);
      return "timezone_utc";
    },
    saveExecutionConfig: async (...args) => calls.config.push(args),
    completeExecution: async (result) => calls.completion.push(result),
  });
  const executor = {
    prepare: async (_context, options) => {
      await options.onPrepared({ testCommand: "npm test" });
      return { availablePerturbationArms: ["timezone_utc"] };
    },
    configure: (_prepared, arm) => ({
      perturbationArm: arm,
      environment: { TZ: "UTC" },
      testCommand: "npm test -- timezone",
    }),
    execute: async (_prepared, options) => {
      calls.executedWith = options.executionConfig;
      return {
        status: "passed",
        exitCode: 0,
        durationMs: 100,
        outputExcerpt: "1 test passed",
      };
    },
    cleanup: async () => {},
  };
  const processJob = createRerunProcessor({
    rerunStore: store,
    executor,
    workerId: "worker-bandit",
    leaseDurationMs: 10_000,
  });

  await processJob({ data: { packet: { packet_id: packetId } } });
  assert.equal(calls.selected[0].availableArms[0], "timezone_utc");
  assert.equal(calls.config[0][2].perturbationArm, "timezone_utc");
  assert.equal(calls.executedWith.environment.TZ, "UTC");
  assert.equal(calls.completion[0].status, "passed");
});

test("aborts without persisting a result if the worker loses its lease", async () => {
  const { store, calls } = createStore({
    tryStartLease: async () => ({
      status: "claimed",
      executionId: "e27832f2-4ee3-4f82-a4de-3b9ab2057c38",
      attemptNumber: 1,
      context: { packetId },
    }),
    renewLease: async () => false,
  });
  const { executor, calls: executorCalls } = createExecutor({
    prepare: async (_context, options) => {
      const waitForAbort = new Promise((resolve) => {
        options.signal.addEventListener("abort", resolve, { once: true });
      });
      await waitForAbort;
      const error = new Error("Lease lost.");
      error.name = "AbortError";
      throw error;
    },
  });
  const processJob = createRerunProcessor({
    rerunStore: store,
    executor,
    workerId: "worker-4",
    leaseDurationMs: 10_000,
    logger: { error() {} },
  });
  const resultPromise = processJob({ data: { packet: { packet_id: packetId } } });
  const rejection = assert.rejects(resultPromise, { name: "AbortError" });
  await new Promise((resolve) => setTimeout(resolve, 3_500));
  await rejection;
  assert.equal(calls.completion.length, 0);
  assert.equal(executorCalls.execute, 0);
});
