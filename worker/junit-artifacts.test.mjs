import assert from "node:assert/strict";
import Yazl from "yazl";
import { test } from "node:test";
import { downloadJunitReports } from "./junit-artifacts.mjs";

const metadata = {
  deliveryId: "delivery-8001",
  repository: { fullName: "owner/project" },
  run: { id: 8001 },
};

async function makeZip(entries) {
  const zip = new Yazl.ZipFile();
  for (const [fileName, content] of entries) {
    zip.addBuffer(Buffer.from(content), fileName);
  }
  zip.end();
  const chunks = [];
  for await (const chunk of zip.outputStream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function jsonResponse(body) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

test("downloads workflow artifacts and extracts only valid JUnit XML reports", async () => {
  const xml = `<?xml version="1.0"?><testsuites><testsuite name="unit">
    <testcase classname="sample.Math" name="passes" time="0.02"/>
    <testcase classname="sample.Math" name="fails" time="0.1">
      <failure type="AssertionError" message="expected value">stack trace</failure>
    </testcase>
  </testsuite></testsuites>`;
  const archive = await makeZip([
    ["reports/junit.xml", xml],
    ["coverage/coverage.xml", "<coverage/>"],
    ["readme.txt", "not XML"],
  ]);
  const calls = [];
  const fetchImpl = async (input, options) => {
    const url = new URL(input);
    calls.push({ url, options });
    if (url.pathname === "/repos/owner/project/actions/runs/8001/artifacts") {
      return jsonResponse({
        artifacts: [
          { id: 34, name: "test-results", size_in_bytes: archive.length, expired: false },
          { id: 35, name: "old-results", size_in_bytes: 10, expired: true },
        ],
      });
    }
    if (url.pathname === "/repos/owner/project/actions/artifacts/34/zip") {
      return new Response(archive, {
        status: 200,
        headers: { "Content-Type": "application/zip" },
      });
    }
    throw new Error(`Unexpected artifact request: ${url}`);
  };

  const result = await downloadJunitReports({
    metadata,
    token: "installation-token",
    fetchImpl,
    apiBase: "https://api.github.test",
    logger: { warn() {} },
  });

  assert.equal(result.reportStatus, "available");
  assert.equal(result.artifactsScanned, 1);
  assert.equal(result.xmlCandidates, 2);
  assert.equal(result.reports.length, 1);
  assert.equal(result.reports[0].fileName, "reports/junit.xml");
  assert.equal(result.reports[0].artifactName, "test-results");
  assert.deepEqual(result.reports[0].summary, {
    total: 2,
    passed: 1,
    failed: 1,
    skipped: 0,
    errors: 0,
    durationMs: 120,
  });
  assert.equal(calls[0].options.headers.Authorization, "Bearer installation-token");
  assert.equal(calls[1].options.headers.Authorization, "Bearer installation-token");
});

test("records missing reports without treating unrelated artifacts as JUnit", async () => {
  const archive = await makeZip([["data.xml", "<coverage/>"]]);
  const fetchImpl = async (input) => {
    const url = new URL(input);
    if (url.pathname.endsWith("/artifacts")) {
      return jsonResponse({
        artifacts: [{ id: 36, name: "coverage", size_in_bytes: archive.length, expired: false }],
      });
    }
    return new Response(archive, { status: 200 });
  };

  const result = await downloadJunitReports({
    metadata,
    token: "token",
    fetchImpl,
    apiBase: "https://api.github.test",
    logger: { warn() {} },
  });

  assert.equal(result.reportStatus, "missing");
  assert.deepEqual(result.reports, []);
});
