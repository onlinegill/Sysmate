import { chmodSync, mkdirSync, renameSync, statSync, writeFileSync } from "node:fs";

export function ensurePrivateDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

export function writePrivateFile(path: string, contents: string | Buffer): void {
  const temporary = `${path}.tmp-${process.pid}`;
  writeFileSync(temporary, contents, { mode: 0o600, flag: "wx" });
  renameSync(temporary, path);
}

export function assertOwnerOnly(path: string): void {
  if ((statSync(path).mode & 0o077) !== 0) {
    throw new Error(`${path} must not be readable by other users`);
  }
}
