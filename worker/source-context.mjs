import { realpath, readFile } from "node:fs/promises";
import path from "node:path";

const MAX_SOURCE_REFERENCES = 4;
const CONTEXT_LINES = 15;
const SOURCE_EXTENSION = /\.(?:[cm]?[jt]sx?|py)$/i;

export function redactSecrets(value) {
  if (typeof value !== "string") return "";
  return value
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|hf_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g, "[REDACTED]")
    .replace(/((?:authorization|token|secret|password|api[_-]?key|private[_-]?key|credential)\s*[:=]\s*)(["'`]?)[^\s"'`,;}\]]+\2/gi, "$1[REDACTED]")
    .replace(/^(\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY|CREDENTIAL)[A-Za-z0-9_]*\s*=).*/gim, "$1[REDACTED]");
}

function stackLocation(line) {
  const parenthesized = line.match(/\((.+)\)$/);
  const location = (parenthesized?.[1] ?? line.replace(/^\s*at\s+/, "")).trim();
  const match = location.match(/^(.*):(\d+):(\d+)\)?$/);
  if (!match) return null;
  return { path: match[1], line: Number(match[2]), column: Number(match[3]) };
}

function resolveStackPath(rawPath, repositoryRoot) {
  let sourcePath = rawPath;
  if (sourcePath.startsWith("file://")) {
    try {
      sourcePath = decodeURIComponent(new URL(sourcePath).pathname);
      if (/^\/[A-Za-z]:\//.test(sourcePath)) sourcePath = sourcePath.slice(1);
    } catch {
      return null;
    }
  }
  if (sourcePath.startsWith("/workspace/")) {
    sourcePath = path.join(repositoryRoot, sourcePath.slice("/workspace/".length));
  } else if (!path.isAbsolute(sourcePath)) {
    sourcePath = path.resolve(repositoryRoot, sourcePath);
  }
  const relativePath = path.relative(repositoryRoot, sourcePath);
  if (!relativePath || relativePath.startsWith(`..${path.sep}`) ||
      relativePath === ".." || path.isAbsolute(relativePath) ||
      relativePath.split(path.sep).includes("node_modules") ||
      !SOURCE_EXTENSION.test(relativePath)) {
    return null;
  }
  return { sourcePath, relativePath };
}

export async function collectSourceContext(stackTrace, repositoryRoot) {
  if (typeof stackTrace !== "string" || !stackTrace.trim() ||
      typeof repositoryRoot !== "string" || !repositoryRoot.trim()) {
    return [];
  }
  let root;
  try {
    root = await realpath(repositoryRoot);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return [];
    throw error;
  }
  const seen = new Set();
  const contexts = [];

  for (const line of stackTrace.split(/\r?\n/)) {
    const location = stackLocation(line);
    if (!location || !Number.isSafeInteger(location.line) || location.line < 1) continue;
    const resolved = resolveStackPath(location.path, root);
    if (!resolved || seen.has(resolved.relativePath)) continue;
    seen.add(resolved.relativePath);

    try {
      const actualPath = await realpath(resolved.sourcePath);
      const actualRelative = path.relative(root, actualPath);
      if (actualRelative.startsWith(`..${path.sep}`) || actualRelative === ".." ||
          path.isAbsolute(actualRelative)) continue;
      const sourceLines = (await readFile(actualPath, "utf8")).split(/\r?\n/);
      const start = Math.max(1, location.line - CONTEXT_LINES);
      const end = Math.min(sourceLines.length, location.line + CONTEXT_LINES);
      contexts.push({
        filePath: actualRelative.split(path.sep).join("/"),
        line: location.line,
        column: location.column,
        startLine: start,
        endLine: end,
        source: redactSecrets(sourceLines
          .slice(start - 1, end)
          .map((sourceLine, index) => `${start + index}: ${sourceLine}`)
          .join("\n")),
      });
      if (contexts.length >= MAX_SOURCE_REFERENCES) break;
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "EACCES" && error.code !== "ENOTDIR") {
        throw error;
      }
    }
  }
  return contexts.map((context, index) => ({
    evidenceId: `source-${index + 1}`,
    ...context,
  }));
}
