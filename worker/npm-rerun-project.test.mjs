import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  getLockedDependencies,
  getNpmTestCommand,
  inspectNpmProject,
  resolveNodeImage,
} from "./npm-rerun-project.mjs";

test("records exact locked dependency versions from npm lockfile v3", () => {
  const dependencies = getLockedDependencies({
    packages: {
      "": { name: "fixture" },
      "node_modules/left-pad": { version: "1.3.0", integrity: "sha512-test" },
      "node_modules/@scope/pkg": { version: "2.4.1" },
    },
  });
  assert.deepEqual(dependencies, [
    {
      location: "node_modules/left-pad",
      name: "left-pad",
      version: "1.3.0",
      integrity: "sha512-test",
    },
    {
      location: "node_modules/@scope/pkg",
      name: "@scope/pkg",
      version: "2.4.1",
      integrity: null,
    },
  ]);
});

test("selects targeted test commands only for recognized test runners", () => {
  assert.deepEqual(
    getNpmTestCommand({ scripts: { test: "vitest run" } }, "suite should pass"),
    { args: ["test", "--", "--run", "-t", "suite should pass"], scope: "targeted", runner: "vitest" },
  );
  assert.deepEqual(
    getNpmTestCommand({ scripts: { test: "jest" } }, "case [1]"),
    {
      args: ["test", "--", "--runInBand", "--testNamePattern", "case \\[1\\]"],
      scope: "targeted",
      runner: "jest",
    },
  );
  assert.deepEqual(
    getNpmTestCommand({ scripts: { test: "jest" } }, "  intermittent   test - Reruno detection  "),
    {
      args: ["test", "--", "--runInBand", "--testNamePattern", "intermittent   test - Reruno detection"],
      scope: "targeted",
      runner: "jest",
    },
  );
  assert.deepEqual(
    getNpmTestCommand({ scripts: { test: "vitest run" } }, "  case  ").args,
    ["test", "--", "--run", "-t", "  case  "],
  );
  assert.deepEqual(
    getNpmTestCommand({ scripts: { test: "mocha" } }, "  case  ").args,
    ["test", "--", "--grep", "  case  "],
  );
  assert.deepEqual(
    getNpmTestCommand({ scripts: { test: "node --test" } }, "node test", { concurrency: 4 }),
    {
      args: ["test", "--", "--test-name-pattern=node test", "--test-concurrency=4"],
      scope: "targeted",
      runner: "node-test",
    },
  );
  assert.deepEqual(
    getNpmTestCommand({ scripts: { test: "jest" } }, "case", { concurrency: 4 }),
    {
      args: ["test", "--", "--maxWorkers", "4", "--testNamePattern", "case"],
      scope: "targeted",
      runner: "jest",
    },
  );
  assert.deepEqual(
    getNpmTestCommand({ scripts: { test: "custom-runner" } }, "case"),
    { args: ["test"], scope: "full_suite", runner: "unknown" },
  );
});

test("requires a lockfile and test script for reproducible project inspection", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "reruno-npm-project-"));
  try {
    await writeFile(path.join(root, "package.json"), JSON.stringify({
      name: "fixture",
      scripts: { test: "node --test" },
    }));
    await assert.rejects(inspectNpmProject(root), /package-lock\.json/);
    await writeFile(path.join(root, "package-lock.json"), JSON.stringify({
      lockfileVersion: 3,
      packages: {},
    }));
    const project = await inspectNpmProject(root);
    assert.equal(project.lockfileName, "package-lock.json");
    assert.match(project.lockfileSha256, /^[a-f0-9]{64}$/);
    await writeFile(path.join(root, "package.json"), JSON.stringify({ name: "fixture" }));
    await assert.rejects(inspectNpmProject(root), /npm test script/);
    await writeFile(path.join(root, "package.json"), JSON.stringify({
      name: "fixture",
      scripts: { test: "node --test" },
    }));
    await writeFile(path.join(root, "package-lock.json"), JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "node_modules/private": {
          version: "1.0.0",
          resolved: "https://registry.example/private.tgz?token=credential",
        },
      },
    }));
    await assert.rejects(inspectNpmProject(root), /embedded credentials/);
    assert.equal(project.testCommandFor("an example").scope, "targeted");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("prefers an exact runtime file and otherwise uses the package engine major", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "reruno-node-version-"));
  try {
    assert.equal(
      await resolveNodeImage({ engines: { node: ">=18 <22" } }, root, "node:22-bookworm"),
      "node:18-bookworm",
    );
    await writeFile(path.join(root, ".nvmrc"), "v20.12.2\n");
    assert.equal(
      await resolveNodeImage({ engines: { node: ">=18" } }, root, "node:22-bookworm"),
      "node:20.12.2-bookworm",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
