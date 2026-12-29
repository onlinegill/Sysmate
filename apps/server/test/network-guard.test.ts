import assert from "node:assert/strict";
import { test } from "node:test";
import { isPrivateAddress } from "../src/network-guard.js";

test("private addresses are caught in every spelling", () => {
  for (const address of [
    "127.0.0.1", "10.1.2.3", "192.168.1.1", "169.254.169.254", "100.64.0.1", "::1", "fd00::1", "fe80::1%en0",
    "::ffff:127.0.0.1", "::ffff:7f00:1", "::FFFF:7F00:1", "0:0:0:0:0:ffff:c0a8:0001", "64:ff9b::7f00:1", "::7f00:1",
  ]) assert.equal(isPrivateAddress(address), true, address);
});

test("public addresses pass", () => {
  for (const address of ["8.8.8.8", "::ffff:808:808", "::ffff:8.8.8.8", "2001:4860:4860::8888"]) {
    assert.equal(isPrivateAddress(address), false, address);
  }
});
