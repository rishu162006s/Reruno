import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { collectSourceContext, redactSecrets } from "./source-context.mjs";

test("reads bounded source around stack locations and redacts secret assignments", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "reruno-source-context-"));
  try {
    await mkdir(path.join(root, "test"));
    const sourcePath = path.join(root, "test", "flaky.test.js");
    await writeFile(sourcePath, [
      "const value = 'safe';",
      "const apiKey = 'sk-secret-value-that-is-long-enough';",
      "expect(value).toBe('safe');",
    ].join("\n"));

    const [context] = await collectSourceContext(
      `    at run (/workspace/test/flaky.test.js:2:7)`,
      root,
    );
    assert.equal(context.filePath, "test/flaky.test.js");
    assert.equal(context.line, 2);
    assert.match(context.source, /apiKey = '\[REDACTED\]'/i);
    assert.doesNotMatch(context.source, /sk-secret-value/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("does not read paths outside the checked-out repository", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "reruno-source-context-"));
  try {
    const contexts = await collectSourceContext(
      "    at run (/workspace/../../outside.js:1:1)",
      root,
    );
    assert.deepEqual(contexts, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("redacts common provider token formats and key-value secrets", () => {
  const redacted = redactSecrets(
    "HUGGINGFACEHUB_API_TOKEN=hf_abcdefghijklmnopqrstuvwxyz123456 and api_key: sample-secret",
  );
  assert.doesNotMatch(redacted, /hf_abcdefghijklmnopqrstuvwxyz123456|sample-secret/);
});
