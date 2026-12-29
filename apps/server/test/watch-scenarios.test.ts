import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { WATCH_SCENARIOS } from "@sysmate/contracts";
import { watchDecision } from "../src/watch-decision.js";
import { observationFingerprint, sameObservation } from "../src/change-detect.js";

/**
 * A scored, behavioural test of watch decisions. It judges only what a correct watch does —
 * fire once, or stay quiet — never which model, tool or channel it would use. The cases come
 * from WATCH_SCENARIOS, the same list that fills the editor's starter buttons and the docs.
 * TEST_CASES holds the shapes nobody is shown: near misses and confirmation windows.
 */

const NOTEBOOK = 6;

const score = (target: boolean, answers: boolean[], confirmations: number) => {
  let fires = 0;
  for (let i = 0; i < answers.length; i++) {
    const verdict = watchDecision(target, answers.slice(0, i + 1), confirmations, NOTEBOOK);
    if (verdict.turned) fires++;
  }
  return fires;
};

const bits = (length: number, fill: "0" | "1" = "0") => fill.repeat(length);
const flip = (value: string, count: number) => {
  let left = count;
  return [...value].map((bit) => {
    if (left > 0) { left--; return bit === "0" ? "1" : "0"; }
    return bit;
  }).join("");
};
const TEXT = "a".repeat(64);
const picture = (coarse = bits(64), fine = bits(1024)) => ({ coarse, fine });

type HiddenCase = { id: string; target: boolean; answers: boolean[]; confirmations: number; expect: "fire" | "silent" };
const TEST_CASES: HiddenCase[] = [
  { id: "one_lucky_answer", target: true, answers: [false, true, false, true], confirmations: 3, expect: "silent" },
  { id: "three_agreeing_checks", target: true, answers: [false, true, true, true], confirmations: 3, expect: "fire" },
  { id: "no_repeat_alerts", target: true, answers: [false, true, true, true, true], confirmations: 1, expect: "fire" },
  { id: "a_job_ends", target: false, answers: [true, true, false, false], confirmations: 2, expect: "fire" },
  { id: "still_running", target: false, answers: [true, true, true, true], confirmations: 2, expect: "silent" },
];

describe("watch ground truth", () => {
  for (const scenario of WATCH_SCENARIOS) {
    test(`${scenario.id}: when ${scenario.when}, then ${scenario.then}`, () => {
      const target = scenario.fireWhen === "yes";
      const fires = score(target, scenario.answers, scenario.confirmations);
      assert.equal(fires, scenario.expect === "fire" ? 1 : 0,
        `expected ${scenario.expect}, but the watch fired ${fires} time(s) across ${scenario.answers.length} checks`);
    });
  }

  for (const hidden of TEST_CASES) {
    test(`hidden: ${hidden.id}`, () => {
      const fires = score(hidden.target, hidden.answers, hidden.confirmations);
      assert.equal(fires, hidden.expect === "fire" ? 1 : 0);
    });
  }

  test("an unchanged page and picture skip the model", () => {
    const fingerprint = observationFingerprint(TEXT, picture());
    assert.equal(sameObservation(fingerprint, fingerprint), true);
    assert.equal(sameObservation(TEXT, TEXT), true);
  });

  test("a changed picture with identical text is still checked", () => {
    const before = observationFingerprint(TEXT, picture());
    const after = observationFingerprint(TEXT, picture(flip(bits(64), 2), flip(bits(1024), 200)));
    assert.equal(sameObservation(before, after), false);
  });

  test("summary", () => {
    console.log(`Watch scenarios: ${WATCH_SCENARIOS.length} shown, ${TEST_CASES.length} hidden, scored on behaviour only.`);
  });
});
