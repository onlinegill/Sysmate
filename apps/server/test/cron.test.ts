import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Cron, CronError, isTimeZone } from "../src/cron.js";

const at = (value: string) => Date.parse(value);
const next = (cron: string, after: string, zone = "UTC") => {
  const time = new Cron(cron).next(at(after), zone);
  return time === null ? null : new Date(time).toISOString();
};

describe("Cron", () => {
  test("finds the next match, strictly after the given time", () => {
    assert.equal(next("0 9 * * *", "2026-11-02T08:00:00Z"), "2026-11-02T09:00:00.000Z");
    assert.equal(next("0 9 * * *", "2026-11-02T09:00:00Z"), "2026-11-03T09:00:00.000Z");
    assert.equal(next("*/15 * * * *", "2026-11-02T09:01:00Z"), "2026-11-02T09:15:00.000Z");
  });

  test("handles weekday ranges and Sunday as 0 or 7", () => {
    assert.equal(next("0 9 * * 1-5", "2026-10-30T10:00:00Z"), "2026-11-02T09:00:00.000Z"); // Friday to Monday.
    assert.equal(next("0 9 * * 0", "2026-10-30T10:00:00Z"), "2026-11-01T09:00:00.000Z");
    assert.equal(next("0 9 * * 7", "2026-10-30T10:00:00Z"), "2026-11-01T09:00:00.000Z");
  });

  test("evaluates wall-clock time in the zone, across a clock change", () => {
    // US clocks go back on 2026-11-01, so 9 AM Chicago moves from 14:00 to 15:00 UTC.
    assert.equal(next("0 9 * * *", "2026-10-31T12:00:00Z", "America/Chicago"), "2026-10-31T14:00:00.000Z");
    assert.equal(next("0 9 * * *", "2026-11-01T00:00:00Z", "America/Chicago"), "2026-11-01T15:00:00.000Z");
  });

  test("handles half-hour zones and rare dates", () => {
    assert.equal(next("30 9 * * *", "2026-11-02T00:00:00Z", "Asia/Kolkata"), "2026-11-02T04:00:00.000Z");
    assert.equal(next("0 0 29 2 *", "2026-11-02T00:00:00Z"), "2028-02-29T00:00:00.000Z");
  });

  test("day of month and weekday match either way when both are set", () => {
    assert.equal(next("0 0 15 * 1", "2026-11-03T00:00:00Z"), "2026-11-09T00:00:00.000Z");
  });

  test("a date that never comes gives no next run", () => {
    assert.equal(next("0 0 31 2 *", "2026-11-02T00:00:00Z"), null);
  });

  test("bad schedules are refused", () => {
    for (const value of ["", "* * * *", "60 * * * *", "* 24 * * *", "* * 0 * *", "* * * 13 *", "* * * * 8", "a * * * *", "*/0 * * * *", "5-1 * * * *"]) {
      assert.throws(() => new Cron(value), CronError, value);
    }
  });

  test("time zones are checked", () => {
    assert.equal(isTimeZone("America/Chicago"), true);
    assert.equal(isTimeZone("Mars/Olympus"), false);
  });
});
