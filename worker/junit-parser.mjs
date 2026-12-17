import { SaxesParser } from "saxes";

const MAX_TEST_CASES = 100_000;
const MAX_FAILURE_TEXT = 16_000;

function parseDuration(value) {
  if (typeof value !== "string" || !/^\d+(?:\.\d+)?$/.test(value)) return null;
  const milliseconds = Number(value) * 1000;
  return Number.isSafeInteger(Math.round(milliseconds)) ? Math.round(milliseconds) : null;
}

function summarize(testCases, suiteDurations) {
  const measuredDurations = testCases
    .map((testCase) => testCase.durationMs)
    .filter((duration) => duration !== null);
  return {
    total: testCases.length,
    passed: testCases.filter((testCase) => testCase.status === "passed").length,
    failed: testCases.filter((testCase) => testCase.status === "failed").length,
    skipped: testCases.filter((testCase) => testCase.status === "skipped").length,
    errors: testCases.filter((testCase) => testCase.failureKind === "error").length,
    durationMs: measuredDurations.length
      ? measuredDurations.reduce((total, duration) => total + duration, 0)
      : suiteDurations.length
        ? suiteDurations.reduce((total, duration) => total + duration, 0)
        : null,
  };
}

export function parseJunitXml(xml) {
  const testCases = [];
  const suiteNames = [];
  const suiteDurations = [];
  let hasJUnitElement = false;
  let activeCase = null;
  let activeFailureTag = null;
  let parseError = null;

  const parser = new SaxesParser();
  parser.on("doctype", () => {
    throw new Error("JUnit XML must not contain a DOCTYPE declaration.");
  });
  parser.on("error", (error) => {
    parseError = error;
  });
  parser.on("opentag", (tag) => {
    const name = tag.name.toLowerCase();
    const attributes = tag.attributes;

    if (name === "testsuite") {
      hasJUnitElement = true;
      suiteNames.push(attributes.name ?? null);
      const duration = parseDuration(attributes.time);
      if (duration !== null) suiteDurations.push(duration);
    } else if (name === "testcase") {
      hasJUnitElement = true;
      if (testCases.length >= MAX_TEST_CASES) {
        throw new Error(`JUnit report exceeds the ${MAX_TEST_CASES} test-case limit.`);
      }
      activeCase = {
        suiteName: suiteNames[suiteNames.length - 1] ?? null,
        className: attributes.classname ?? null,
        name: attributes.name ?? "(unnamed test)",
        status: "passed",
        durationMs: parseDuration(attributes.time),
        failureKind: null,
        failureType: null,
        failureMessage: null,
        failureDetails: "",
      };
    } else if (activeCase && (name === "failure" || name === "error")) {
      activeCase.status = "failed";
      activeCase.failureKind = name;
      activeCase.failureType = attributes.type ?? null;
      activeCase.failureMessage = attributes.message ?? null;
      activeFailureTag = name;
    } else if (activeCase && name === "skipped" && activeCase.status !== "failed") {
      activeCase.status = "skipped";
    }
  });
  parser.on("text", (text) => {
    if (activeCase && activeFailureTag &&
        activeCase.failureDetails.length < MAX_FAILURE_TEXT) {
      activeCase.failureDetails += text.slice(0, MAX_FAILURE_TEXT - activeCase.failureDetails.length);
    }
  });
  parser.on("cdata", (text) => {
    if (activeCase && activeFailureTag &&
        activeCase.failureDetails.length < MAX_FAILURE_TEXT) {
      activeCase.failureDetails += text.slice(0, MAX_FAILURE_TEXT - activeCase.failureDetails.length);
    }
  });
  parser.on("closetag", (tag) => {
    const name = tag.name.toLowerCase();
    if (name === "failure" || name === "error") {
      activeFailureTag = null;
    } else if (name === "testcase" && activeCase) {
      testCases.push(activeCase);
      activeCase = null;
    } else if (name === "testsuite") {
      suiteNames.pop();
    }
  });

  try {
    parser.write(xml).close();
  } catch (error) {
    throw parseError ?? error;
  }
  if (parseError) throw parseError;
  if (!hasJUnitElement) {
    return { isJunit: false, testCases: [], summary: summarize([], []) };
  }
  return {
    isJunit: true,
    testCases,
    summary: summarize(testCases, suiteDurations),
  };
}
