import assert from "node:assert/strict";
import { test } from "node:test";
import { parseJunitXml } from "./junit-parser.mjs";

test("parses nested JUnit suites, counts results, and retains failure details", () => {
  const xml = `<?xml version="1.0"?>
    <testsuites>
      <testsuite name="unit" time="1.4">
        <testcase classname="math.Add" name="adds" time="0.1"/>
        <testcase classname="math.Add" name="rejects mismatch" time="0.3">
          <failure type="AssertionError" message="expected 2">line 12</failure>
        </testcase>
        <testcase classname="math.Add" name="database unavailable" time="0.4">
          <error type="ConnectionError" message="connection refused">line 20</error>
        </testcase>
        <testsuite name="nested">
          <testcase classname="math.Subtract" name="not supported"><skipped/></testcase>
        </testsuite>
      </testsuite>
    </testsuites>`;

  const report = parseJunitXml(xml);

  assert.equal(report.isJunit, true);
  assert.deepEqual(report.summary, {
    total: 4,
    passed: 1,
    failed: 2,
    skipped: 1,
    errors: 1,
    durationMs: 800,
  });
  assert.deepEqual(report.testCases[1], {
    suiteName: "unit",
    className: "math.Add",
    name: "rejects mismatch",
    status: "failed",
    durationMs: 300,
    failureKind: "failure",
    failureType: "AssertionError",
    failureMessage: "expected 2",
    failureDetails: "line 12",
  });
  assert.equal(report.testCases[3].suiteName, "nested");
});

test("recognizes an empty JUnit suite and ignores unrelated well-formed XML", () => {
  assert.deepEqual(parseJunitXml("<testsuite name=\"empty\" tests=\"0\"/>").summary, {
    total: 0,
    passed: 0,
    failed: 0,
    skipped: 0,
    errors: 0,
    durationMs: null,
  });
  assert.equal(parseJunitXml("<coverage/>").isJunit, false);
});

test("rejects malformed XML and documents with a DOCTYPE", () => {
  assert.throws(() => parseJunitXml("<testsuite><testcase></testsuite>"), /matching close tag|unexpected close tag/i);
  assert.throws(
    () => parseJunitXml("<!DOCTYPE testsuite [<!ENTITY x SYSTEM 'file:///secret'>]><testsuite>&x;</testsuite>"),
    /DOCTYPE declaration/,
  );
});
