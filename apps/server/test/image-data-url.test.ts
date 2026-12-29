import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { imageDataUrl } from "../src/model-client.js";

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe("imageDataUrl", () => {
  test("labels a PNG screenshot as PNG, so the model server can decode it", () => {
    const png = Buffer.concat([PNG_MAGIC, Buffer.from([1, 2, 3, 4])]);
    const url = imageDataUrl(png);
    assert.ok(url.startsWith("data:image/png;base64,"));
    assert.equal(Buffer.from(url.split(",")[1] ?? "", "base64").equals(png), true);
  });

  test("labels a JPEG screenshot as JPEG", () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]);
    const url = imageDataUrl(jpeg);
    assert.ok(url.startsWith("data:image/jpeg;base64,"));
    assert.equal(Buffer.from(url.split(",")[1] ?? "", "base64").equals(jpeg), true);
  });

  test("short or unknown bytes fall back to JPEG rather than throwing", () => {
    assert.ok(imageDataUrl(Buffer.alloc(0)).startsWith("data:image/jpeg;base64,"));
    assert.ok(imageDataUrl(Buffer.from("hello")).startsWith("data:image/jpeg;base64,"));
  });
});
