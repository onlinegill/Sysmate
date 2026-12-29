import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { Backups, isSafeArchive } from "../src/backups.js";
import { loadConfig } from "../src/config.js";

describe("Backup archive check", () => {
  const root = mkdtempSync(join(tmpdir(), "sysmate-archive-"));
  after(() => rmSync(root, { recursive: true, force: true }));
  let count = 0;

  /** Builds a .tar.gz from a folder laid out by `setup`, with tar's own member order. */
  const archive = (setup: (dir: string) => void, members = ["."]): string => {
    count += 1;
    const dir = join(root, `src-${count}`);
    mkdirSync(dir);
    setup(dir);
    const file = join(root, `a-${count}.tar.gz`);
    execFileSync("tar", ["-czf", file, "-C", dir, ...members]);
    return file;
  };

  test("an ordinary backup, symlink included, is safe", async () => {
    const file = archive((dir) => {
      mkdirSync(join(dir, "workspace"));
      writeFileSync(join(dir, "workspace", "note.md"), "hi");
      symlinkSync("note.md", join(dir, "workspace", "alias.md"));
      writeFileSync(join(dir, "sysmate.dump"), "x");
    });
    assert.equal(await isSafeArchive(file), true);
  });

  test("a member written through an archived symlink is refused", async () => {
    // tar stores the link itself, then the second -C adds a file under the same name as a folder.
    const first = join(root, "through-a");
    const second = join(root, "through-b");
    mkdirSync(first);
    mkdirSync(join(second, "escape"), { recursive: true });
    symlinkSync("/tmp", join(first, "escape"));
    writeFileSync(join(second, "escape", "owned.txt"), "x");
    const file = join(root, "through.tar.gz");
    execFileSync("tar", ["-czf", file, "-C", first, "escape", "-C", second, "escape/owned.txt"]);
    assert.equal(await isSafeArchive(file), false);
  });

  test("a hard link is refused", async () => {
    const file = archive((dir) => {
      writeFileSync(join(dir, "a.txt"), "x");
      execFileSync("ln", [join(dir, "a.txt"), join(dir, "b.txt")]);
    });
    assert.equal(await isSafeArchive(file), false);
  });

  test("workspace roots that are symlinks are refused", async () => {
    for (const rootName of ["workspace", "workspaces"]) {
      const file = archive((dir) => {
        mkdirSync(join(dir, "outside"));
        symlinkSync("outside", join(dir, rootName));
        writeFileSync(join(dir, "sysmate.dump"), "x");
      });
      assert.equal(await isSafeArchive(file), false, rootName);
    }
  });

  test("backup creation refuses a configured workspace root that is a symlink", async () => {
    const dataDir = join(root, "linked-data");
    const target = join(root, "linked-target");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(target);
    symlinkSync(target, join(dataDir, "workspace"));
    const backups = new Backups(loadConfig({
      SYSMATE_DATA_DIR: dataDir,
      SYSMATE_CONFIG_DIR: join(root, "config"),
      SYSMATE_WEB_DIR: join(root, "web"),
      SYSMATE_DATABASE_URL: "postgres://postgres@127.0.0.1:1/unavailable",
    }));
    await assert.rejects(backups.create(), /symbolic link/);
  });
});
