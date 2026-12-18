import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createDockerRerunExecutor, runCommand } from "./rerun-docker.mjs";

async function runChecked(command, args) {
  const result = await runCommand(command, args);
  if (result.timedOut || result.exitCode !== 0) {
    throw new Error(`${command} ${args[0]} failed: ${result.stderr}`);
  }
  return result;
}

test("local Docker builds cached npm dependencies and runs an exact-commit fixture", {
  skip: process.env.RERUN_DOCKER_INTEGRATION !== "1",
  timeout: 10 * 60 * 1000,
}, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "reruno-docker-integration-"));
  const installationId = crypto.randomInt(100_000_000_000, 200_000_000_000);
  const repositoryPath = path.join(root, "fixture-repo");
  await mkdir(path.join(repositoryPath, "test"), { recursive: true });
  await writeFile(path.join(repositoryPath, "package.json"), JSON.stringify({
    name: "reruno-docker-fixture",
    version: "1.0.0",
    scripts: { test: "node --test" },
  }));
  await writeFile(path.join(repositoryPath, "package-lock.json"), JSON.stringify({
    name: "reruno-docker-fixture",
    version: "1.0.0",
    lockfileVersion: 3,
    requires: true,
    packages: {
      "": { name: "reruno-docker-fixture", version: "1.0.0" },
    },
  }));
  await writeFile(path.join(repositoryPath, "test", "fixture.test.mjs"), [
    'import assert from "node:assert/strict";',
    'import test from "node:test";',
    'test("synthetic rerun succeeds", () => assert.equal(2 + 2, 4));',
    "",
  ].join("\n"));
  await runChecked("git", ["init", "-b", "main", repositoryPath]);
  await runChecked("git", ["-C", repositoryPath, "config", "user.email", "reruno-test@example.invalid"]);
  await runChecked("git", ["-C", repositoryPath, "config", "user.name", "Reruno Test"]);
  await runChecked("git", ["-C", repositoryPath, "add", "."]);
  await runChecked("git", ["-C", repositoryPath, "commit", "-m", "fixture"]);
  const commit = await runChecked("git", ["-C", repositoryPath, "rev-parse", "HEAD"]);
  const commitSha = commit.stdout.trim();
  let dockerBuilds = 0;
  const executor = await createDockerRerunExecutor({
    appId: "123",
    privateKey: "PRIVATE KEY",
    redisClient: { get: async () => "local-test-token", set: async () => {} },
    workDirectory: root,
    defaultNodeImage: "node:22-alpine",
    runCommandImpl: (command, args, options) => {
      if (command === "git" && args[0] === "clone") {
        return runCommand(command, [
          ...args.slice(0, -2),
          repositoryPath,
          args[args.length - 1],
        ], options);
      }
      if (command === "docker" && args[0] === "build") dockerBuilds += 1;
      return runCommand(command, args, options);
    },
  });
  let prepared;
  try {
    prepared = await executor.prepare({
      packetId: "d9428888-122b-5aa9-8c28-9a9e3b03b6d3",
      attemptNumber: 1,
      installationId,
      repositoryFullName: "owner/repository",
      commitSha,
      testName: "synthetic rerun succeeds",
    });
    const result = await executor.execute(prepared);
    assert.equal(prepared.commitSha, commitSha);
    assert.equal(result.status, "passed");
    assert.equal(result.exitCode, 0);
    assert.match(result.outputExcerpt, /synthetic rerun succeeds/);
    const imageCacheKey = prepared.metadata.imageCacheKey;
    const buildsAfterFirstRun = dockerBuilds;
    await executor.cleanup(prepared);
    prepared = await executor.prepare({
      packetId: "d9428888-122b-5aa9-8c28-9a9e3b03b6d3",
      attemptNumber: 2,
      installationId,
      repositoryFullName: "owner/repository",
      commitSha,
      testName: "synthetic rerun succeeds",
    });
    assert.equal(prepared.metadata.imageCacheKey, imageCacheKey);
    assert.equal(dockerBuilds, buildsAfterFirstRun);
    const cachedResult = await executor.execute(prepared);
    assert.equal(cachedResult.status, "passed");
  } finally {
    try {
      await executor.cleanup(prepared);
      if (prepared) {
        await runChecked("docker", [
          "rmi", "--force", prepared.imageName, prepared.metadata.dependencyImage,
        ]);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});
