#!/usr/bin/env node
// Reset or change Sysmate's sign-in password from the host, without signing in.
//   docker compose exec sysmate sysmate-passwd <new-password>
// The new password takes effect after Sysmate restarts (docker compose restart sysmate).
import { randomBytes, scrypt as scryptCallback } from "node:crypto";
import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

const scrypt = promisify(scryptCallback);
const KEY_LENGTH = 32;
const SCRYPT = { N: 2 ** 16, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };
const MIN_PASSWORD_LENGTH = 16;

// Read the new password from argv, or from stdin when piped (printf '%s' "$pw" | docker compose
// exec -T sysmate sysmate-passwd), so it need not appear in the process table or shell history.
const readStdin = async () => {
  if (process.stdin.isTTY) return undefined;
  let data = "";
  for await (const chunk of process.stdin) data += chunk;
  return data.replace(/\r?\n$/, "");
};
const next = process.argv[2] ?? (await readStdin());
if (!next || next.length < MIN_PASSWORD_LENGTH) {
  console.error(`Usage: sysmate-passwd <new-password (at least ${MIN_PASSWORD_LENGTH} characters)>  — or pipe it on stdin.`);
  process.exit(2);
}

const dir = process.env.SYSMATE_CONFIG_DIR;
if (!dir) {
  console.error("SYSMATE_CONFIG_DIR is not set. Run this inside the Sysmate container.");
  process.exit(1);
}

const salt = randomBytes(16);
const hash = await scrypt(next, salt, KEY_LENGTH, SCRYPT);
// `reset` tells Sysmate to apply this to the owner account at its next start, then delete the file.
const verifier = { salt: salt.toString("base64"), hash: hash.toString("base64"), reset: true };
const verifierPath = join(dir, "password.verifier.json");
writeFileSync(verifierPath, JSON.stringify(verifier), { mode: 0o600 });
chmodSync(verifierPath, 0o600);
// The seed file only held the original default; drop it so it cannot revive it.
rmSync(join(dir, "password"), { force: true });

console.log("Password saved. Restart Sysmate for it to take effect: docker compose restart sysmate");
