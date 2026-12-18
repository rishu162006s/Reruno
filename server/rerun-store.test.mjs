import assert from "node:assert/strict";
import test from "node:test";
import { selectUcb1Arm } from "./rerun-store.mjs";

test("UCB1 explores unobserved arms before using reward estimates", () => {
  assert.equal(selectUcb1Arm([
    { key: "cpu_low", attemptCount: 2, validCount: 0, rewardCount: 0 },
    { key: "cpu_high", attemptCount: 1, validCount: 0, rewardCount: 0 },
    { key: "timezone_utc", attemptCount: 0, validCount: 0, rewardCount: 0 },
  ]), "timezone_utc");
});

test("UCB1 favors the arm with repeated original-failure reproductions", () => {
  assert.equal(selectUcb1Arm([
    { key: "cpu_low", attemptCount: 4, validCount: 4, rewardCount: 4 },
    { key: "cpu_high", attemptCount: 4, validCount: 4, rewardCount: 0 },
  ]), "cpu_low");
});

test("resource-killed attempts do not create a reward observation", () => {
  assert.equal(selectUcb1Arm([
    { key: "cpu_low", attemptCount: 1, validCount: 0, rewardCount: 0 },
    { key: "cpu_high", attemptCount: 1, validCount: 1, rewardCount: 0 },
    { key: "timezone_utc", attemptCount: 1, validCount: 1, rewardCount: 1 },
  ]), "timezone_utc");
});
