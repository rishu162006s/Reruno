import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";

const MAX_LOCKFILE_BYTES = 8 * 1024 * 1024;
const MAX_LOCKED_PACKAGES = 20_000;

function packageNameFromLocation(location) {
  const marker = "node_modules/";
  const index = location.lastIndexOf(marker);
  const nameParts = location.slice(index + marker.length).split("/");
  return nameParts[0]?.startsWith("@")
    ? nameParts.slice(0, 2).join("/")
    : nameParts[0];
}

function collectV1Dependencies(dependencies, parentPath = "") {
  const collected = [];
  for (const [name, dependency] of Object.entries(dependencies ?? {})) {
    const location = parentPath
      ? `${parentPath}/node_modules/${name}`
      : `node_modules/${name}`;
    if (typeof dependency.version === "string") {
      collected.push({
        location,
        name,
        version: dependency.version,
        integrity: dependency.integrity ?? null,
      });
    }
    collected.push(...collectV1Dependencies(dependency.dependencies, location));
  }
  return collected;
}

function assertCredentialFreeResolvedUrls(lockfile) {
  const pending = [lockfile];
  while (pending.length) {
    const value = pending.pop();
    if (!value || typeof value !== "object") continue;
    for (const [key, nested] of Object.entries(value)) {
      if (key === "resolved" && typeof nested === "string" && /^https?:/i.test(nested)) {
        const url = new URL(nested);
        const hasSensitiveQuery = [...url.searchParams.keys()]
          .some((name) => /(token|password|secret|auth|credential|api.?key)/i.test(name));
        if (url.username || url.password || hasSensitiveQuery) {
          throw new Error("Lockfile URLs must not contain embedded credentials.");
        }
      } else if (nested && typeof nested === "object") {
        pending.push(nested);
      }
    }
  }
}

export function getLockedDependencies(lockfile) {
  let dependencies;
  if (lockfile.packages && typeof lockfile.packages === "object") {
    dependencies = Object.entries(lockfile.packages)
      .filter(([location, value]) => location && typeof value?.version === "string")
      .map(([location, value]) => ({
        location,
        name: value.name ?? packageNameFromLocation(location),
        version: value.version,
        integrity: value.integrity ?? null,
      }));
  } else {
    dependencies = collectV1Dependencies(lockfile.dependencies);
  }
  if (dependencies.length > MAX_LOCKED_PACKAGES) {
    throw new Error(`The npm lockfile contains more than ${MAX_LOCKED_PACKAGES} packages.`);
  }
  return dependencies;
}

function escapeTestPattern(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function getNpmTestCommand(packageJson, testName, { concurrency } = {}) {
  const script = packageJson.scripts?.test;
  if (typeof script !== "string" || !script.trim()) {
    throw new Error("The project must define an npm test script.");
  }
  const pattern = escapeTestPattern(testName);
  if (/\bvitest\b/i.test(script)) {
    const args = ["test", "--", "--run", "-t", pattern];
    if (concurrency) args.push("--maxWorkers", String(concurrency));
    return { args, scope: "targeted", runner: "vitest" };
  }
  if (/\bjest\b/i.test(script)) {
    const args = ["test", "--"];
    if (concurrency) args.push("--maxWorkers", String(concurrency));
    else args.push("--runInBand");
    args.push("--testNamePattern", escapeTestPattern(testName.trim()));
    return { args, scope: "targeted", runner: "jest" };
  }
  if (/\bmocha\b/i.test(script)) {
    return { args: ["test", "--", "--grep", pattern], scope: "targeted", runner: "mocha" };
  }
  if (/^\s*(?:node|node\.exe)\s+--test\b/i.test(script) && !/[;&|]/.test(script)) {
    const args = ["test", "--", `--test-name-pattern=${pattern}`];
    if (concurrency) args.push(`--test-concurrency=${concurrency}`);
    return { args, scope: "targeted", runner: "node-test" };
  }
  return { args: ["test"], scope: "full_suite", runner: "unknown" };
}

export async function inspectNpmProject(repositoryPath) {
  const packagePath = path.join(repositoryPath, "package.json");
  const packageJsonContent = await readFile(packagePath);
  const packageJson = JSON.parse(packageJsonContent.toString("utf8"));
  let selectedLockfile = null;
  for (const name of ["npm-shrinkwrap.json", "package-lock.json"]) {
    try {
      selectedLockfile = { name, content: await readFile(path.join(repositoryPath, name)) };
      break;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  if (!selectedLockfile) {
    throw new Error("A package-lock.json or npm-shrinkwrap.json is required for reproducible reruns.");
  }
  if (selectedLockfile.content.byteLength > MAX_LOCKFILE_BYTES) {
    throw new Error(`The npm lockfile exceeds the ${MAX_LOCKFILE_BYTES}-byte limit.`);
  }
  const lockfile = JSON.parse(selectedLockfile.content.toString("utf8"));
  if (!Number.isInteger(lockfile.lockfileVersion) || lockfile.lockfileVersion < 1) {
    throw new Error("The npm lockfile version is missing or unsupported.");
  }
  assertCredentialFreeResolvedUrls(lockfile);
  const dependencies = getLockedDependencies(lockfile);
  if (typeof packageJson.scripts?.test !== "string" || !packageJson.scripts.test.trim()) {
    throw new Error("The project must define an npm test script.");
  }
  return {
    packageJson,
    lockfile: selectedLockfile.content,
    lockfileName: selectedLockfile.name,
    lockfileSha256: createHash("sha256").update(selectedLockfile.content).digest("hex"),
    dependencies,
    testScript: packageJson.scripts.test,
    packageJsonSha256: createHash("sha256").update(packageJsonContent).digest("hex"),
    testCommandFor: (testName, options) => getNpmTestCommand(packageJson, testName, options),
  };
}

export async function resolveNodeImage(packageJson, repositoryPath, defaultNodeImage) {
  for (const fileName of [".nvmrc", ".node-version"]) {
    try {
      const version = (await readFile(path.join(repositoryPath, fileName), "utf8")).trim();
      if (/^v?\d+(?:\.\d+){0,2}$/.test(version)) {
        return `node:${version.replace(/^v/, "")}-bookworm`;
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  const engine = packageJson.engines?.node;
  if (typeof engine === "string") {
    const match = engine.match(/(?:^|[^\d])v?(\d+)/);
    if (match) return `node:${match[1]}-bookworm`;
  }
  return defaultNodeImage;
}
