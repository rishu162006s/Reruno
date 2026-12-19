import assert from "node:assert/strict";
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createDockerRerunExecutor, runCommand } from "./rerun-docker.mjs";

const commitSha = "a".repeat(40);
const packetId = "d9428888-122b-5aa9-8c28-9a9e3b03b6d3";

function createDockerMock({
  state = { ExitCode: 0, OOMKilled: false, Error: "" },
  logs = "1 test passed\n",
  packageJson,
  packageLock,
} = {}) {
  const calls = [];
  const builtImages = new Set();
  return {
    calls,
    builtImages,
    runCommandImpl: async (command, args, options = {}) => {
      calls.push({ command, args, options });
      if (command === "git" && args[0] === "clone") {
        const repoPath = args[args.length - 1];
        await mkdir(repoPath, { recursive: true });
        await writeFile(path.join(repoPath, "package.json"), JSON.stringify(packageJson ?? {
          name: "fixture",
          scripts: { test: "vitest run" },
          devDependencies: { vitest: "3.2.4" },
        }));
        await writeFile(path.join(repoPath, "package-lock.json"), JSON.stringify(packageLock ?? {
          name: "fixture",
          lockfileVersion: 3,
          packages: {
            "": { name: "fixture" },
            "node_modules/vitest": { version: "3.2.4", integrity: "sha512-test" },
          },
        }));
        await writeFile(path.join(repoPath, ".nvmrc"), "20\n");
        await writeFile(path.join(repoPath, ".env"), "SECRET=not-for-image");
        await writeFile(path.join(repoPath, ".npmrc"), "//registry.npmjs.org/:_authToken=not-for-image");
        await writeFile(path.join(repoPath, ".dockerignore"), "*");
        await mkdir(path.join(repoPath, ".secrets"));
        await writeFile(path.join(repoPath, ".secrets", "key.pem"), "not-for-image");
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      }
      if (command === "docker" && args[0] === "ps") {
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      }
      if (command === "docker" && args[0] === "rm") {
        return { exitCode: 0, stdout: "removed\n", stderr: "", timedOut: false };
      }
      if (command === "docker" && args[0] === "inspect") {
        return {
          exitCode: 0,
          stdout: `${JSON.stringify(state)}\n`,
          stderr: "",
          timedOut: false,
        };
      }
      if (command === "docker" && args[0] === "logs") {
        return { exitCode: 0, stdout: logs, stderr: "", timedOut: false };
      }
      if (command === "git" && ["fetch", "checkout"].includes(args[2])) {
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      }
      if (command === "git" && args[2] === "rev-parse") {
        return { exitCode: 0, stdout: `${commitSha}\n`, stderr: "", timedOut: false };
      }
      if (command === "docker" && args[0] === "image" && args[1] === "inspect") {
        if (args[1] && args.includes("--format={{index .RepoDigests 0}}")) {
          return {
            exitCode: 0,
            stdout: `node@sha256:${"b".repeat(64)}\n`,
            stderr: "",
            timedOut: false,
          };
        }
        const image = args[args.length - 1];
        return builtImages.has(image)
          ? { exitCode: 0, stdout: "sha256:image\n", stderr: "", timedOut: false }
          : { exitCode: 1, stdout: "", stderr: "Error: no such image", timedOut: false };
      }
      if (command === "docker" && args[0] === "run" && args.includes("--entrypoint")) {
        const executable = args[args.indexOf("--entrypoint") + 1];
        return {
          exitCode: 0,
          stdout: executable === "node" ? "v20.0.0\n" : "10.5.0\n",
          stderr: "",
          timedOut: false,
        };
      }
      if (command === "docker" && args[0] === "build") {
        const tag = args[args.indexOf("--tag") + 1];
        const context = args[args.length - 1];
        if (tag.startsWith("reruno/run:")) {
          await assert.rejects(access(path.join(context, ".env")));
          await assert.rejects(access(path.join(context, ".npmrc")));
          await assert.rejects(access(path.join(context, ".dockerignore")));
          await assert.rejects(access(path.join(context, ".secrets")));
          assert.equal(
            await readFile(path.join(context, "package.json"), "utf8").then(JSON.parse).then((pkg) => pkg.name),
            packageJson?.name ?? "fixture",
          );
          assert.match(await readFile(path.join(context, "Dockerfile"), "utf8"), /reruno-timer-delay\.cjs/);
          assert.match(await readFile(path.join(context, ".reruno-timer-delay.cjs"), "utf8"), /RERUNO_TIMER_DELAY_MS/);
        }
        builtImages.add(tag);
        return { exitCode: 0, stdout: "built\n", stderr: "", timedOut: false };
      }
      if (command === "docker" && args[0] === "run") {
        return { exitCode: state.ExitCode, stdout: logs, stderr: "", timedOut: false };
      }
      if (command === "docker" && args[0] === "pull") {
        return { exitCode: 0, stdout: "pulled\n", stderr: "", timedOut: false };
      }
      throw new Error(`Unexpected mocked command: ${command} ${args.join(" ")}`);
    },
  };
}

test("checks out the exact commit, caches images, and runs tests without network", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "reruno-docker-test-"));
  const redisClient = { get: async () => "fake-installation-token", set: async () => {} };
  const docker = createDockerMock();
  const executor = await createDockerRerunExecutor({
    appId: "123",
    privateKey: "PRIVATE KEY",
    redisClient,
    workDirectory: root,
    runCommandImpl: docker.runCommandImpl,
  });
  const context = {
    packetId,
    attemptNumber: 1,
    installationId: 456,
    repositoryFullName: "owner/repository",
    commitSha,
    testName: "should be stable",
  };
  let metadata;
  try {
    const prepared = await executor.prepare(context, {
      onPrepared: async (value) => { metadata = value; },
    });
    assert.equal(prepared.commitSha, commitSha);
    assert.equal(prepared.testScope, "targeted");
    assert.ok(docker.calls
      .filter((call) => call.command === "docker")
      .every((call) => !JSON.stringify(call).includes("fake-installation-token")));
    assert.deepEqual(metadata.dependencies.map(({ name, version }) => ({ name, version })), [
      { name: "vitest", version: "3.2.4" },
    ]);
    assert.equal(metadata.nodeVersion, "v20.0.0");
    assert.ok(prepared.availablePerturbationArms.includes("concurrency_serial"));
    assert.ok(prepared.availablePerturbationArms.includes("order_shuffled"));
    assert.ok(prepared.availablePerturbationArms.includes("timer_delay"));
    const timezoneConfig = executor.configure(prepared, "timezone_pacific");
    assert.equal(timezoneConfig.environment.TZ, "America/Los_Angeles");
    assert.equal(timezoneConfig.readOnlyRootFilesystem, true);
    const serialConfig = executor.configure(prepared, "concurrency_serial");
    assert.ok(serialConfig.testArgs.includes("--maxWorkers"));
    assert.ok(serialConfig.testArgs.includes("1"));
    const shuffledConfig = executor.configure(prepared, "order_shuffled");
    assert.ok(shuffledConfig.testArgs.includes("--sequence.shuffle"));
    assert.ok(shuffledConfig.testArgs.includes("--sequence.seed=1"));
    const timerConfig = executor.configure(prepared, "timer_delay");
    assert.equal(timerConfig.environment.RERUNO_TIMER_DELAY_MS, "50");
    assert.equal(timerConfig.environment.NODE_OPTIONS, "--require=/opt/reruno-timer-delay.cjs");
    const outcome = await executor.execute(prepared);
    assert.equal(outcome.status, "passed");
    assert.equal(outcome.exitCode, 0);
    const testArgs = docker.calls.find((call) =>
      call.command === "docker" && call.args[0] === "run" && !call.args.includes("--entrypoint"),
    ).args;
    assert.ok(testArgs.includes("--network"));
    assert.equal(testArgs[testArgs.indexOf("--network") + 1], "none");
    assert.equal(testArgs.includes("--volume"), false);
    assert.ok(testArgs.includes("--read-only"));
    assert.ok(testArgs.includes("--user"));
    assert.equal(testArgs[testArgs.indexOf("--user") + 1], "node");
    assert.ok(testArgs.includes("--cap-drop"));
    assert.equal(testArgs[testArgs.indexOf("--cap-drop") + 1], "ALL");
    assert.ok(testArgs.includes("--security-opt"));
    assert.equal(testArgs[testArgs.indexOf("--security-opt") + 1], "no-new-privileges");
    assert.equal(testArgs.includes("--rm"), false);
    assert.equal(testArgs[testArgs.indexOf("--memory-swap") + 1], "2g");
    assert.ok(testArgs.includes("/tmp:rw,noexec,nosuid,nodev,size=256m,mode=1777"));
    await executor.cleanup(prepared);

    await executor.prepare(context);
    assert.equal(docker.calls.filter((call) =>
      call.command === "docker" && call.args[0] === "build",
    ).length, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("routes Jest JUnit output to writable tmpfs and preserves reporter filename and sandbox", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "reruno-docker-jest-"));
  const docker = createDockerMock({
    packageJson: {
      name: "jest-fixture",
      scripts: { test: "jest --ci --runInBand --reporters=default --reporters=jest-junit" },
      devDependencies: { jest: "29.7.0", "jest-junit": "16.0.0" },
      "jest-junit": { outputDirectory: "reports", outputName: "custom-junit.xml" },
    },
    packageLock: {
      name: "jest-fixture",
      lockfileVersion: 3,
      packages: {
        "": { name: "jest-fixture" },
        "node_modules/jest": { version: "29.7.0" },
        "node_modules/jest-junit": { version: "16.0.0" },
      },
    },
  });
  const executor = await createDockerRerunExecutor({
    appId: "123",
    privateKey: "PRIVATE KEY",
    redisClient: { get: async () => "fake-token", set: async () => {} },
    workDirectory: root,
    runCommandImpl: docker.runCommandImpl,
  });
  let prepared;
  try {
    prepared = await executor.prepare({
      packetId,
      attemptNumber: 1,
      installationId: 456,
      repositoryFullName: "owner/repository",
      commitSha,
      testName: " intermittent test - Reruno detection ",
    });
    assert.equal(prepared.testRunner, "jest");
    assert.equal(prepared.testArgs.at(-1), "intermittent test - Reruno detection");
    const base = executor.configure(prepared);
    assert.equal(base.environment.JEST_JUNIT_OUTPUT_DIR, "/tmp/reruno-reports");
    assert.equal(Object.hasOwn(base.environment, "JEST_JUNIT_OUTPUT_NAME"), false);
    for (const arm of ["timezone_utc", "timezone_pacific", "timer_delay"]) {
      assert.equal(executor.configure(prepared, arm).environment.JEST_JUNIT_OUTPUT_DIR, "/tmp/reruno-reports");
    }

    const outcome = await executor.execute(prepared);
    assert.equal(outcome.status, "passed");
    const args = docker.calls.find((call) =>
      call.command === "docker" && call.args[0] === "run" && !call.args.includes("--entrypoint"),
    ).args;
    assert.ok(args.includes("JEST_JUNIT_OUTPUT_DIR=/tmp/reruno-reports"));
    assert.ok(args.includes("--read-only"));
    assert.ok(args.includes("/tmp:rw,noexec,nosuid,nodev,size=256m,mode=1777"));
    assert.ok(args.includes("--network"));
    assert.equal(args[args.indexOf("--network") + 1], "none");
    assert.ok(args.includes("--user"));
    assert.equal(args[args.indexOf("--user") + 1], "node");
    assert.ok(args.includes("--cap-drop"));
    assert.equal(args[args.indexOf("--cap-drop") + 1], "ALL");
    assert.ok(args.includes("--security-opt"));
    assert.equal(args[args.indexOf("--security-opt") + 1], "no-new-privileges");
  } finally {
    await executor.cleanup(prepared);
    await rm(root, { recursive: true, force: true });
  }
});

test("bounds command output and reports whether it was truncated", async () => {
  const result = await runCommand(process.execPath, [
    "-e",
    "process.stdout.write('x'.repeat(140000))",
  ]);
  assert.equal(result.stdout.length, 128 * 1024);
  assert.equal(result.stdoutTruncated, true);
  assert.equal(result.stderrTruncated, false);
});

test("records an OOM kill as a sandbox limit outcome rather than a test failure", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "reruno-docker-oom-"));
  const docker = createDockerMock({
    state: { ExitCode: 137, OOMKilled: true, Error: "" },
    logs: "container killed\n",
  });
  const executor = await createDockerRerunExecutor({
    appId: "123",
    privateKey: "PRIVATE KEY",
    redisClient: { get: async () => "fake-token", set: async () => {} },
    workDirectory: root,
    runCommandImpl: docker.runCommandImpl,
  });
  let prepared;
  try {
    prepared = await executor.prepare({
      packetId,
      attemptNumber: 1,
      installationId: 456,
      repositoryFullName: "owner/repository",
      commitSha,
      testName: "should be stable",
    });
    const outcome = await executor.execute(prepared);
    assert.equal(outcome.status, "oom_killed");
    assert.equal(outcome.killedByLimit, true);
    assert.equal(outcome.killReason, "memory");
    assert.equal(outcome.reproducedOriginalFailure, false);
    assert.match(outcome.outputExcerpt, /container killed/);
  } finally {
    await executor.cleanup(prepared);
    await rm(root, { recursive: true, force: true });
  }
});

test("records whether a failed attempt reproduced the original JUnit message", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "reruno-docker-signature-"));
  const docker = createDockerMock({
    state: { ExitCode: 1, OOMKilled: false, Error: "" },
    logs: "AssertionError: expected 2 to equal 3\n",
  });
  const executor = await createDockerRerunExecutor({
    appId: "123",
    privateKey: "PRIVATE KEY",
    redisClient: { get: async () => "fake-token", set: async () => {} },
    workDirectory: root,
    runCommandImpl: docker.runCommandImpl,
  });
  let prepared;
  try {
    prepared = await executor.prepare({
      packetId,
      attemptNumber: 1,
      installationId: 456,
      repositoryFullName: "owner/repository",
      commitSha,
      testName: "should be stable",
      failureSamples: [{
        type: "AssertionError",
        message: "expected 2 to equal 3",
        details: "AssertionError: expected 2 to equal 3",
      }],
    });
    const outcome = await executor.execute(prepared);
    assert.equal(outcome.status, "failed");
    assert.equal(outcome.reproducedOriginalFailure, true);
    assert.match(outcome.failureEvidence.signatureHash, /^[a-f0-9]{64}$/);
    assert.equal(outcome.failureEvidence.message, "expected 2 to equal 3");
  } finally {
    await executor.cleanup(prepared);
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects a checkout whose HEAD differs from the workflow commit", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "reruno-docker-sha-"));
  const docker = createDockerMock();
  const runCommandImpl = async (command, args, options) => {
    if (command === "git" && args[2] === "rev-parse") {
      return { exitCode: 0, stdout: `${"c".repeat(40)}\n`, stderr: "", timedOut: false };
    }
    return docker.runCommandImpl(command, args, options);
  };
  const executor = await createDockerRerunExecutor({
    appId: "123",
    privateKey: "PRIVATE KEY",
    redisClient: { get: async () => "fake-token", set: async () => {} },
    workDirectory: root,
    runCommandImpl,
  });
  try {
    await assert.rejects(executor.prepare({
      packetId,
      attemptNumber: 1,
      installationId: 456,
      repositoryFullName: "owner/repository",
      commitSha,
      testName: "test",
    }), /does not match the stored workflow commit/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
