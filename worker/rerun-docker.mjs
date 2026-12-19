import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getInstallationToken } from "./github-app-auth.mjs";
import { inspectNpmProject, resolveNodeImage } from "./npm-rerun-project.mjs";
import { matchesOriginalFailure } from "../server/failure-signature.mjs";
import { extractFailureEvidence } from "./failure-evidence.mjs";
import { collectSourceContext } from "./source-context.mjs";

const OUTPUT_LIMIT = 128 * 1024;
const SHA_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const RESOURCE_LIMIT_PATTERN = /resource temporarily unavailable|eagain|too many processes|pids limit|cannot fork/i;

function appendTail(current, value) {
  const next = current + value;
  return next.length > OUTPUT_LIMIT ? next.slice(-OUTPUT_LIMIT) : next;
}

export function runCommand(command, args, {
  cwd,
  env = process.env,
  signal,
  timeoutMs,
  onTimeout,
  onAbort,
} = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const error = new Error("Rerun lease was lost.");
      error.name = "AbortError";
      reject(error);
      return;
    }
    const startedAt = Date.now();
    let stdout = "";
    let stderr = "";
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let timer;
    let child;

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    };
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(result);
    };
    const kill = () => {
      if (child && child.exitCode === null) child.kill();
    };
    const abort = () => {
      aborted = true;
      void Promise.resolve(onAbort?.()).then(kill, (error) => {
        stderr = appendTail(stderr, `\nCancellation error: ${error.message}`);
        kill();
      });
    };

    try {
      child = spawn(command, args, {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      finish(error);
      return;
    }
    signal?.addEventListener("abort", abort, { once: true });
    child.stdout.on("data", (chunk) => {
      const value = chunk.toString();
      stdoutTruncated ||= stdout.length + value.length > OUTPUT_LIMIT;
      stdout = appendTail(stdout, value);
    });
    child.stderr.on("data", (chunk) => {
      const value = chunk.toString();
      stderrTruncated ||= stderr.length + value.length > OUTPUT_LIMIT;
      stderr = appendTail(stderr, value);
    });
    child.on("error", (error) => finish(error));
    child.on("close", (code) => {
      if (aborted) {
        const error = new Error("Rerun lease was lost while a command was running.");
        error.name = "AbortError";
        finish(error);
        return;
      }
      finish(null, {
        exitCode: timedOut ? null : code,
        stdout,
        stderr,
        stdoutTruncated,
        stderrTruncated,
        timedOut,
        durationMs: Date.now() - startedAt,
      });
    });
    if (signal?.aborted) abort();
    if (Number.isSafeInteger(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        void Promise.resolve(onTimeout?.()).then(kill, (error) => {
          stderr = appendTail(stderr, `\nTimeout cleanup error: ${error.message}`);
          kill();
        });
      }, timeoutMs);
    }
  });
}

function commandFailure(command, result, secrets = []) {
  const message = `${command} failed with exit code ${result.exitCode}.`;
  const error = new Error(message);
  error.output = secrets.reduce((output, secret) => output.replaceAll(secret, "[REDACTED]"),
    `${result.stdout}\n${result.stderr}`).trim();
  return error;
}

function safeRepositoryName(value) {
  if (typeof value !== "string" ||
      !/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(value)) {
    throw new Error("The stored repository name is invalid.");
  }
  return value;
}

function imageTag(value) {
  return `reruno/${value}`;
}

function safeContextPath(relativePath) {
  const components = relativePath.split(path.sep);
  if (components.some((part) =>
    part === ".git" ||
    part === "node_modules" ||
    part === ".npm" ||
    part === ".secrets" ||
    part === ".npmrc" ||
    part === ".dockerignore" ||
    part === ".git-credentials" ||
    part === ".env" ||
    part.startsWith(".env."),
  )) return false;
  return true;
}

export async function createDockerRerunExecutor({
  appId,
  privateKey,
  redisClient,
  apiBase = "https://api.github.com",
  dockerCommand = "docker",
  defaultNodeImage = "node:22-bookworm",
  platform = "linux/amd64",
  buildTimeoutMs = 10 * 60 * 1000,
  testTimeoutMs = 10 * 60 * 1000,
  memoryLimit = "2g",
  cpuLimit = "2",
  pidsLimit = 256,
  workDirectory = os.tmpdir(),
  runCommandImpl = runCommand,
}) {
  if (!appId || !privateKey || !redisClient) {
    throw new Error("GitHub App credentials and Redis are required for rerun checkouts.");
  }
  if (!/^node:[A-Za-z0-9_.-]+$/.test(defaultNodeImage)) {
    throw new Error("RERUN_NODE_IMAGE must be a versioned official Node image tag.");
  }

  async function command(args, options = {}) {
    const result = await runCommandImpl(dockerCommand, args, options);
    if (result.timedOut) throw new Error(`Docker command timed out: docker ${args[0]}.`);
    if (result.exitCode !== 0) {
      throw commandFailure(`docker ${args[0]}`, result);
    }
    return result;
  }

  async function imageExists(tag, signal) {
    const result = await runCommandImpl(
      dockerCommand,
      ["image", "inspect", "--format={{.Id}}", tag],
      { signal, timeoutMs: 30_000 },
    );
    if (result.exitCode === 0) return true;
    if (/no such image|not found/i.test(`${result.stdout}\n${result.stderr}`)) return false;
    throw commandFailure("docker image inspect", result);
  }

  async function stopStaleContainers(packetId, signal) {
    const prefix = `reruno-${packetId.replace(/-/g, "")}-attempt-`;
    const result = await runCommandImpl(
      dockerCommand,
      ["ps", "--all", "--quiet", "--filter", `name=${prefix}`],
      { signal, timeoutMs: 30_000 },
    );
    if (result.exitCode !== 0) throw commandFailure("docker ps", result);
    const containerIds = result.stdout.trim().split(/\s+/).filter(Boolean);
    if (containerIds.length) {
      await command(["rm", "--force", ...containerIds], { signal, timeoutMs: 30_000 });
    }
  }

  async function prepare(context, { signal, onPrepared } = {}) {
    if (!SHA_PATTERN.test(context.commitSha ?? "")) {
      throw new Error("The stored workflow commit is invalid.");
    }
    const repositoryFullName = safeRepositoryName(context.repositoryFullName);
    if (!Number.isSafeInteger(context.attemptNumber) || context.attemptNumber < 1) {
      throw new Error("The rerun attempt number is invalid.");
    }
    if (typeof context.testName !== "string" || !context.testName.trim()) {
      const error = new Error("The stored JUnit report does not identify a test name.");
      error.code = "RERUN_UNSUPPORTED";
      throw error;
    }
    await stopStaleContainers(context.packetId, signal);

    const temporaryRoot = await mkdtemp(path.join(workDirectory, "reruno-rerun-"));
    const repositoryPath = path.join(temporaryRoot, "repository");
    const dependencyContext = path.join(temporaryRoot, "dependency-context");
    const sourceContext = path.join(temporaryRoot, "source-context");
    await mkdir(dependencyContext);
    await mkdir(sourceContext);
    let prepared;
    try {
      const tokenResult = await getInstallationToken({
        installationId: context.installationId,
        appId,
        privateKey,
        redisClient,
        apiBase,
      });
      const tokenHeader = `AUTHORIZATION: basic ${Buffer.from(
        `x-access-token:${tokenResult.token}`,
      ).toString("base64")}`;
      const credential = tokenHeader.slice("AUTHORIZATION: basic ".length);
      const gitSecrets = [tokenResult.token, credential, tokenHeader];
      const gitEnv = {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
        GIT_CONFIG_VALUE_0: tokenHeader,
      };
      const repositoryUrl = `https://github.com/${repositoryFullName}.git`;
      const clone = await runCommandImpl("git", [
        "clone",
        "--filter=blob:none",
        "--no-checkout",
        "--depth",
        "1",
        repositoryUrl,
        repositoryPath,
      ], { env: gitEnv, signal, timeoutMs: buildTimeoutMs });
      if (clone.exitCode !== 0) throw commandFailure("git clone", clone, gitSecrets);
      const fetch = await runCommandImpl("git", [
        "-C", repositoryPath, "fetch", "--depth", "1", "origin", context.commitSha,
      ], { env: gitEnv, signal, timeoutMs: buildTimeoutMs });
      if (fetch.exitCode !== 0) throw commandFailure("git fetch", fetch, gitSecrets);
      const checkout = await runCommandImpl("git", [
        "-C", repositoryPath, "checkout", "--detach", context.commitSha,
      ], { env: gitEnv, signal, timeoutMs: buildTimeoutMs });
      if (checkout.exitCode !== 0) throw commandFailure("git checkout", checkout, gitSecrets);
      const head = await runCommandImpl("git", [
        "-C", repositoryPath, "rev-parse", "HEAD",
      ], { env: gitEnv, signal, timeoutMs: 30_000 });
      if (head.exitCode !== 0) throw commandFailure("git rev-parse", head, gitSecrets);
      if (head.stdout.trim().toLowerCase() !== context.commitSha.toLowerCase()) {
        throw new Error("The checkout does not match the stored workflow commit.");
      }
      await rm(path.join(repositoryPath, ".git"), { recursive: true, force: true });

      const project = await inspectNpmProject(repositoryPath);
      const testCommand = project.testCommandFor(context.testName);
      const nodeImage = await resolveNodeImage(project.packageJson, repositoryPath, defaultNodeImage);
      if (!/^node:[A-Za-z0-9_.-]+$/.test(nodeImage)) {
        throw new Error("The repository requests an unsupported Node runtime.");
      }
      const pull = await runCommandImpl(
        dockerCommand,
        ["pull", "--platform", platform, nodeImage],
        { signal, timeoutMs: buildTimeoutMs },
      );
      if (pull.exitCode !== 0) throw commandFailure("docker pull", pull);
      const digestResult = await command([
        "image", "inspect", "--format={{index .RepoDigests 0}}", nodeImage,
      ], { signal, timeoutMs: 30_000 });
      const baseDigest = digestResult.stdout.trim();
      if (!/^.+@sha256:[a-f0-9]{64}$/i.test(baseDigest)) {
        throw new Error("Docker did not return an immutable Node base-image digest.");
      }
      const nodeVersionResult = await command([
        "run", "--rm", "--platform", platform, "--network", "none",
        "--entrypoint", "node", nodeImage, "--version",
      ], { signal, timeoutMs: 30_000 });
      const npmVersionResult = await command([
        "run", "--rm", "--platform", platform, "--network", "none",
        "--entrypoint", "npm", nodeImage, "--version",
      ], { signal, timeoutMs: 30_000 });
      const nodeVersion = nodeVersionResult.stdout.trim();
      const npmVersion = npmVersionResult.stdout.trim();
      const imageCacheKey = createHash("sha256")
        .update([
          String(context.installationId),
          project.lockfileSha256,
          project.packageJsonSha256,
          baseDigest,
          platform,
          nodeVersion,
          npmVersion,
        ].join("\n"))
        .digest("hex");
      const dependencyImage = imageTag(`deps:${imageCacheKey}`);
      if (!await imageExists(dependencyImage, signal)) {
        await writeFile(path.join(dependencyContext, "package.json"),
          await readFile(path.join(repositoryPath, "package.json")));
        await writeFile(path.join(dependencyContext, project.lockfileName), project.lockfile);
        await writeFile(path.join(dependencyContext, "Dockerfile"), [
          `FROM ${baseDigest} AS base`,
          "FROM base AS dependencies",
          "WORKDIR /workspace",
          "COPY --chown=node:node package.json ./",
          `COPY --chown=node:node ${project.lockfileName} ./`,
          "RUN chown node:node /workspace",
          "USER node",
          "RUN npm ci --ignore-scripts --no-audit --no-fund && mkdir -p node_modules",
          "FROM base",
          "WORKDIR /workspace",
          "COPY --from=dependencies --chown=node:node /workspace/node_modules ./node_modules",
          "RUN chown node:node /workspace",
          "USER node",
          "",
        ].join("\n"));
        const build = await runCommandImpl(dockerCommand, [
          "build",
          "--platform", platform,
          "--network", "default",
          "--memory", memoryLimit,
          "--tag", dependencyImage,
          "--file", path.join(dependencyContext, "Dockerfile"),
          dependencyContext,
        ], { signal, timeoutMs: buildTimeoutMs });
        if (build.timedOut) throw new Error("Dependency image build timed out.");
        if (build.exitCode !== 0) throw commandFailure("dependency image build", build);
      }

      await cp(repositoryPath, sourceContext, {
        recursive: true,
        filter: (source) => {
          const relative = path.relative(repositoryPath, source);
          return relative === "" || safeContextPath(relative);
        },
      });
      const finalImageKey = createHash("sha256")
        .update(`reruno-executor-v2\n${context.installationId}\n${repositoryFullName}\n${context.commitSha}\n${imageCacheKey}`)
        .digest("hex");
      const runImage = imageTag(`run:${finalImageKey}`);
      if (!await imageExists(runImage, signal)) {
        await writeFile(path.join(sourceContext, ".reruno-timer-delay.cjs"), [
          "const delay = Number(process.env.RERUNO_TIMER_DELAY_MS);",
          "if (Number.isFinite(delay) && delay > 0) {",
          "  for (const name of ['setTimeout', 'setInterval']) {",
          "    const original = globalThis[name];",
          "    globalThis[name] = function (callback, milliseconds, ...args) {",
          "      const duration = Number(milliseconds);",
          "      return original.call(this, callback, (Number.isFinite(duration) ? duration : 0) + delay, ...args);",
          "    };",
          "  }",
          "}",
          "",
        ].join("\n"));
        await writeFile(path.join(sourceContext, "Dockerfile"), [
          `FROM ${dependencyImage}`,
          "WORKDIR /workspace",
          "COPY --chown=node:node . /workspace",
          "COPY --chown=node:node .reruno-timer-delay.cjs /opt/reruno-timer-delay.cjs",
          "RUN chown node:node /workspace",
          "USER node",
          "RUN npm rebuild --no-audit --no-fund && \\",
          "  npm run preinstall --if-present && \\",
          "  npm run install --if-present && \\",
          "  npm run postinstall --if-present && \\",
          "  npm run prepare --if-present",
          "",
        ].join("\n"));
        const build = await runCommandImpl(dockerCommand, [
          "build",
          "--platform", platform,
          "--network", "default",
          "--memory", memoryLimit,
          "--tag", runImage,
          "--file", path.join(sourceContext, "Dockerfile"),
          sourceContext,
        ], { signal, timeoutMs: buildTimeoutMs });
        if (build.timedOut) throw new Error("Rerun image build timed out.");
        if (build.exitCode !== 0) throw commandFailure("rerun image build", build);
      }

      const baseCpu = Number(cpuLimit);
      const availablePerturbationArms = [
        ...(Math.max(0.25, baseCpu / 2) !== baseCpu ? ["cpu_low"] : []),
        ...(Math.min(8, baseCpu * 1.5) !== baseCpu ? ["cpu_high"] : []),
        "timezone_utc",
        "timezone_pacific",
        ...(testCommand.runner === "vitest" ||
          testCommand.runner === "jest" ||
          testCommand.runner === "node-test"
          ? ["concurrency_serial", "concurrency_parallel"]
          : []),
        ...(testCommand.runner === "vitest" || testCommand.runner === "jest"
          ? ["order_shuffled"]
          : []),
        "timer_delay",
      ];
      prepared = {
        temporaryRoot,
        repositoryPath,
        imageName: runImage,
        containerName: `reruno-${context.packetId.replace(/-/g, "")}-attempt-${context.attemptNumber}`,
        repositoryFullName,
        commitSha: context.commitSha,
        testName: context.testName,
        attemptNumber: context.attemptNumber,
        testArgs: testCommand.args,
        testRunner: testCommand.runner,
        failureSamples: context.failureSamples ?? [],
        testCommand: `npm ${testCommand.args.join(" ")}`,
        testScope: testCommand.scope,
        availablePerturbationArms,
        metadata: {
          repositoryFullName,
          commitSha: context.commitSha,
          testName: context.testName,
          testCommand: `npm ${testCommand.args.join(" ")}`,
          lockfileName: project.lockfileName,
          lockfileSha256: project.lockfileSha256,
          packageJsonSha256: project.packageJsonSha256,
          imageCacheKey,
          dependencyImage,
          nodeVersion,
          npmVersion,
          dependencies: project.dependencies,
        },
      };
      await onPrepared?.(prepared.metadata);
      return prepared;
    } catch (error) {
      await rm(temporaryRoot, { recursive: true, force: true });
      throw error;
    }
  }

  function configure(prepared, perturbationArm = null) {
    let runCpuLimit = cpuLimit;
    let environment = prepared.testRunner === "jest"
      ? { JEST_JUNIT_OUTPUT_DIR: "/tmp/reruno-reports" }
      : {};
    let testArgs = prepared.testArgs;
    if (perturbationArm === "cpu_low") {
      runCpuLimit = String(Math.max(0.25, Number(cpuLimit) / 2));
    } else if (perturbationArm === "cpu_high") {
      runCpuLimit = String(Math.min(8, Number(cpuLimit) * 1.5));
    } else if (perturbationArm === "timezone_utc") {
      environment = { ...environment, TZ: "UTC", LANG: "C.UTF-8", LC_ALL: "C.UTF-8" };
    } else if (perturbationArm === "timezone_pacific") {
      environment = {
        ...environment,
        TZ: "America/Los_Angeles",
        LANG: "en_US.UTF-8",
        LC_ALL: "en_US.UTF-8",
      };
    } else if (perturbationArm === "concurrency_serial" ||
        perturbationArm === "concurrency_parallel") {
      const concurrency = perturbationArm === "concurrency_serial" ? 1 : 4;
      testArgs = prepared.testArgs.filter((argument) =>
        argument !== "--runInBand" &&
        !argument.startsWith("--test-concurrency=") &&
        argument !== "--maxWorkers",
      );
      if (prepared.testRunner === "node-test") {
        testArgs.push(`--test-concurrency=${concurrency}`);
      } else {
        testArgs.push("--maxWorkers", String(concurrency));
      }
    } else if (perturbationArm === "order_shuffled") {
      const seed = prepared.attemptNumber;
      if (prepared.testRunner === "vitest") {
        testArgs = [...prepared.testArgs, "--sequence.shuffle", `--sequence.seed=${seed}`];
      } else if (prepared.testRunner === "jest") {
        testArgs = [
          ...prepared.testArgs.filter((argument) => argument !== "--runInBand"),
          "--randomize",
          `--seed=${seed}`,
        ];
      } else {
        throw new Error("The selected test runner does not support test-order perturbation.");
      }
    } else if (perturbationArm === "timer_delay") {
      environment = {
        ...environment,
        RERUNO_TIMER_DELAY_MS: "50",
        NODE_OPTIONS: "--require=/opt/reruno-timer-delay.cjs",
      };
    } else if (perturbationArm !== null) {
      throw new Error(`Unsupported rerun perturbation arm: ${perturbationArm}.`);
    }

    return {
      perturbationArm,
      cpuLimit: runCpuLimit,
      environment,
      testArgs,
      testCommand: `npm ${testArgs.join(" ")}`,
      memoryLimit,
      pidsLimit,
      network: "none",
      readOnlyRootFilesystem: true,
    };
  }

  async function execute(prepared, { signal, executionConfig = configure(prepared) } = {}) {
    const args = [
      "run",
      "--platform", platform,
      "--name", prepared.containerName,
      "--network", "none",
      "--memory", memoryLimit,
      "--memory-swap", memoryLimit,
      "--cpus", executionConfig.cpuLimit,
      "--pids-limit", String(pidsLimit),
      "--cap-drop", "ALL",
      "--security-opt", "no-new-privileges",
      "--user", "node",
      "--read-only",
      "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=256m,mode=1777",
      "--workdir", "/workspace",
      "--env", "CI=true",
      "--env", "NODE_ENV=test",
      "--env", "HOME=/tmp",
      "--env", "TMPDIR=/tmp",
      "--env", `RERUNO_TEST_NAME=${prepared.testName}`,
      ...Object.entries(executionConfig.environment)
        .flatMap(([name, value]) => ["--env", `${name}=${value}`]),
      prepared.imageName,
      "npm",
      ...executionConfig.testArgs,
    ];
    const startedAt = Date.now();
    const result = await runCommandImpl(dockerCommand, args, {
      signal,
      timeoutMs: testTimeoutMs,
      onTimeout: async () => {
        await runCommandImpl(dockerCommand, [
          "stop", "--time", "2", prepared.containerName,
        ], { timeoutMs: 10_000 });
      },
      onAbort: async () => {
        await runCommandImpl(dockerCommand, [
          "stop", "--time", "2", prepared.containerName,
        ], { timeoutMs: 10_000 });
      },
    });
    const inspection = await runCommandImpl(dockerCommand, [
      "inspect",
      "--format={{json .State}}",
      prepared.containerName,
    ], { signal, timeoutMs: 30_000 });
    if (inspection.exitCode !== 0) {
      const error = commandFailure("docker inspect", inspection);
      error.code = "RERUN_INFRASTRUCTURE";
      throw error;
    }
    let state;
    try {
      state = JSON.parse(inspection.stdout);
    } catch (error) {
      const invalidState = new Error("Docker returned invalid container state metadata.");
      invalidState.code = "RERUN_INFRASTRUCTURE";
      invalidState.cause = error;
      throw invalidState;
    }
    const logs = await runCommandImpl(dockerCommand, [
      "logs", "--timestamps", prepared.containerName,
    ], { signal, timeoutMs: 30_000 });
    if (logs.exitCode !== 0) {
      const error = commandFailure("docker logs", logs);
      error.code = "RERUN_INFRASTRUCTURE";
      throw error;
    }
    const outputExcerpt = `${logs.stdout}\n${logs.stderr}`.trim() ||
      `${result.stdout}\n${result.stderr}`.trim();
    const oomKilled = state.OOMKilled === true;
    const timedOut = result.timedOut === true;
    const resourceLimited = !oomKilled && !timedOut && result.exitCode !== 0 &&
      RESOURCE_LIMIT_PATTERN.test(`${outputExcerpt}\n${state.Error ?? ""}`);
    const status = oomKilled
      ? "oom_killed"
      : timedOut
        ? "timed_out"
        : resourceLimited
          ? "resource_limited"
          : result.exitCode === 0
            ? "passed"
            : "failed";
    const reproducedOriginalFailure = status === "failed" &&
      matchesOriginalFailure(outputExcerpt, prepared.failureSamples);
    const failureEvidence = reproducedOriginalFailure
      ? extractFailureEvidence(outputExcerpt, prepared.failureSamples)
      : null;
    return {
      status,
      exitCode: Number.isInteger(state.ExitCode) ? state.ExitCode : result.exitCode,
      durationMs: Date.now() - startedAt,
      outputExcerpt,
      outputTruncated: logs.stdoutTruncated === true || logs.stderrTruncated === true ||
        (outputExcerpt === `${result.stdout}\n${result.stderr}`.trim() &&
          (result.stdoutTruncated === true || result.stderrTruncated === true)),
      killedByLimit: oomKilled || timedOut || resourceLimited,
      killReason: oomKilled ? "memory" : timedOut ? "timeout" :
        resourceLimited ? "process_limit" : null,
      reproducedOriginalFailure,
      failureEvidence,
      sourceContexts: failureEvidence
        ? await collectSourceContext(failureEvidence.stackTrace, prepared.repositoryPath)
        : [],
      executionConfig,
      testCommand: executionConfig.testCommand,
      errorMessage: oomKilled
        ? "The container was killed by the memory limit."
        : timedOut
          ? "Rerun exceeded its configured timeout."
          : resourceLimited
            ? "The test process was constrained by a process/resource limit."
            : null,
    };
  }

  async function cleanup(prepared) {
    try {
      if (prepared?.containerName) {
        const result = await runCommandImpl(dockerCommand, [
          "rm", "--force", prepared.containerName,
        ], { timeoutMs: 30_000 });
        if (result.exitCode !== 0 &&
            !/no such container|cannot remove/i.test(`${result.stdout}\n${result.stderr}`)) {
          throw commandFailure("docker rm", result);
        }
      }
    } finally {
      if (prepared?.temporaryRoot) {
        await rm(prepared.temporaryRoot, { recursive: true, force: true });
      }
    }
  }

  return { prepare, configure, execute, cleanup };
}
