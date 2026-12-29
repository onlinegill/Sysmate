import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { observationFingerprint, sameObservation, type ImageHashes } from "../src/change-detect.js";

const TEXT = "a".repeat(64); // sha256-shaped, but any opaque text hash works here.
const bits = (length: number, fill: "0" | "1" = "0") => fill.repeat(length);
const flip = (value: string, count: number): string => {
  let left = count;
  let out = "";
  for (const bit of value) {
    if (left > 0) { out += bit === "0" ? "1" : "0"; left--; }
    else out += bit;
  }
  return out;
};
const picture = (coarse = bits(64), fine = bits(1024)): ImageHashes => ({ coarse, fine });

describe("observation fingerprint", () => {
  test("text-only fingerprints match exactly and differ when the text changes", () => {
    assert.equal(observationFingerprint(TEXT), TEXT);
    assert.equal(sameObservation(TEXT, TEXT), true);
    assert.equal(sameObservation(TEXT, "b".repeat(64)), false);
    assert.equal(sameObservation(null, TEXT), false);
  });

  test("an unchanged picture is skipped", () => {
    const current = observationFingerprint(TEXT, picture());
    assert.equal(sameObservation(current, current), true);
  });

  test("small compression noise is still the same picture", () => {
    const previous = observationFingerprint(TEXT, picture());
    const noisy = observationFingerprint(TEXT, picture(flip(bits(64), 5), flip(bits(1024), 80)));
    assert.equal(sameObservation(previous, noisy), true);
  });

  test("a real visual change is not skipped, even when the text is identical", () => {
    const previous = observationFingerprint(TEXT, picture());
    // The coarse hash is within tolerance, but the fine one saw the small UI change.
    const changed = observationFingerprint(TEXT, picture(flip(bits(64), 2), flip(bits(1024), 200)));
    assert.equal(sameObservation(previous, changed), false);
    // A large coarse change fails on its own.
    assert.equal(sameObservation(previous, observationFingerprint(TEXT, picture(flip(bits(64), 20), bits(1024)))), false);
  });

  test("a picture appearing or disappearing always counts as a change", () => {
    const withPicture = observationFingerprint(TEXT, picture());
    assert.equal(sameObservation(TEXT, withPicture), false);
    assert.equal(sameObservation(withPicture, TEXT), false);
  });

  test("fingerprints written before picture hashing still work as text-only", () => {
    const legacy = "9".repeat(64);
    assert.equal(sameObservation(legacy, legacy), true);
    assert.equal(sameObservation(legacy, observationFingerprint(legacy, picture())), false);
  });

  test("malformed hashes are treated as changed, never as unchanged", () => {
    assert.equal(sameObservation(`${TEXT}:short:bad`, observationFingerprint(TEXT, picture())), false);
    assert.equal(sameObservation(`${TEXT}:${bits(64)}:${bits(1024, "1")}`, `${TEXT}:${bits(64)}:bad`), false);
  });

  test("invalid image hashes fall back to a text-only fingerprint", () => {
    assert.equal(observationFingerprint(TEXT, { coarse: "nope", fine: bits(1024) }), TEXT);
  });
});
