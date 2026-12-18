import assert from "node:assert/strict";
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createDockerRerunExecutor } from "./rerun-docker.mjs";

const commitSha = "a".repeat(40);
const packetId = "d9428888-122b-5aa9-8c28-9a9e3b03b6d3";

function createDockerMock() {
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
        await writeFile(path.join(repoPath, "package.json"), JSON.stringify({
          name: "fixture",
          scripts: { test: "vitest run" },
          devDependencies: { vitest: "3.2.4" },
        }));
        await writeFile(path.join(repoPath, "package-lock.json"), JSON.stringify({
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
          assert.equal(await readFile(path.join(context, "package.json"), "utf8").then(JSON.parse).then((pkg) => pkg.name), "fixture");
        }
        builtImages.add(tag);
        return { exitCode: 0, stdout: "built\n", stderr: "", timedOut: false };
      }
      if (command === "docker" && args[0] === "run") {
        return { exitCode: 0, stdout: "1 test passed\n", stderr: "", timedOut: false };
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
    const outcome = await executor.execute(prepared);
    assert.equal(outcome.status, "passed");
    assert.equal(outcome.exitCode, 0);
    const testArgs = docker.calls.find((call) =>
      call.command === "docker" && call.args[0] === "run" && !call.args.includes("--entrypoint"),
    ).args;
    assert.ok(testArgs.includes("--network"));
    assert.equal(testArgs[testArgs.indexOf("--network") + 1], "none");
    assert.equal(testArgs.includes("--volume"), false);
    await executor.cleanup(prepared);

    await executor.prepare(context);
    assert.equal(docker.calls.filter((call) =>
      call.command === "docker" && call.args[0] === "build",
    ).length, 2);
  } finally {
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
