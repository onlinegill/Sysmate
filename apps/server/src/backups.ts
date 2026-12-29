import { execFile } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import type { BackupInfo } from "@sysmate/contracts";
import type { Config } from "./config.js";
import { UserError } from "./errors.js";

const run = promisify(execFile);
const VALID_NAME = /^sysmate-\d{8}-\d{6}-\d{3}\.tar\.gz$/;
const DATABASE = "sysmate.dump";
const WORKSPACE_ROOTS = new Set(["workspace", "workspaces"]);

/** Connection details go in the environment, so a password never shows in a process list. */
function postgresEnvironment(url: string): NodeJS.ProcessEnv {
  const target = new URL(url);
  return {
    ...process.env,
    PGHOST: target.hostname,
    PGPORT: target.port || "5432",
    PGUSER: decodeURIComponent(target.username),
    PGPASSWORD: decodeURIComponent(target.password),
    PGDATABASE: target.pathname.slice(1),
  };
}

const stamp = (date: Date) =>
  date.toISOString().replace(/[-:]/g, "").replace("T", "-").replace(".", "-").replace("Z", "");

/** Missing roots are normal; a link or non-directory at a configured root is not. */
async function workspaceRootExists(path: string, message: string): Promise<boolean> {
  try {
    const stat = await fs.lstat(path);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new UserError("invalid_params", message);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

const RESTORE_ROOT_ERROR = "This backup contains an unsafe workspace root.";
const CONFIG_ROOT_ERROR = "A configured workspace root cannot be a symbolic link.";

/**
 * Backups hold the database and workspace. Secrets stay out, so keys and tokens are entered
 * again after a restore to a new machine.
 */
export class Backups {
  private readonly dir: string;
  private readonly pending: string;

  constructor(private readonly config: Config) {
    this.dir = join(config.dataDir, "backups");
    this.pending = join(config.dataDir, "restore-pending");
  }

  async list(): Promise<BackupInfo[]> {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const names = (await fs.readdir(this.dir)).filter((name) => VALID_NAME.test(name));
    const items = await Promise.all(
      names.map(async (name) => {
        const stat = await fs.stat(join(this.dir, name));
        return { name, size: stat.size, createdAt: stat.mtimeMs };
      }),
    );
    return items.sort((a, b) => b.createdAt - a.createdAt);
  }

  async create(): Promise<BackupInfo> {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const work = await fs.mkdtemp(join(this.dir, ".work-"));
    const name = `sysmate-${stamp(new Date())}.tar.gz`;
    try {
      // Nothing has written to a folder that does not exist yet. A configured root that is
      // itself a link is refused before dumping the database or archiving any workspace.
      const spaces: string[] = [];
      for (const root of WORKSPACE_ROOTS) {
        if (await workspaceRootExists(join(this.config.dataDir, root), CONFIG_ROOT_ERROR)) spaces.push(root);
      }
      // pg_dump works from one snapshot, so a busy database still gives a consistent copy.
      await run("pg_dump", ["--format=custom", "--no-owner", "--file", join(work, DATABASE)], { env: postgresEnvironment(this.config.databaseUrl) });
      await fs.chmod(join(work, DATABASE), 0o600);
      await run("tar", ["-czf", join(work, name), "-C", work, DATABASE, ...(spaces.length ? ["-C", this.config.dataDir, ...spaces] : [])]);
      await fs.chmod(join(work, name), 0o600);
      await fs.rename(join(work, name), join(this.dir, name));
    } finally {
      await fs.rm(work, { recursive: true, force: true });
    }
    return (await this.list()).find((item) => item.name === name) as BackupInfo;
  }

  /** The file's path, only for a name that matches what Sysmate itself creates. */
  path(name: unknown): string {
    if (typeof name !== "string" || !VALID_NAME.test(name) || name !== basename(name)) {
      throw new UserError("not_found", "That backup does not exist.");
    }
    const path = join(this.dir, name);
    if (!existsSync(path)) throw new UserError("not_found", "That backup does not exist.");
    return path;
  }

  async remove(name: unknown): Promise<void> {
    await fs.rm(this.path(name));
  }

  /** Unpacks and checks a backup. The swap happens at the next start, while nothing is open. */
  async stageRestore(name: unknown): Promise<void> {
    const archive = this.path(name);
    // Reject before unpacking any archive whose members could write outside the staging folder:
    // an absolute path or a `..` segment would let a tampered backup escape its sandbox.
    try {
      if (!(await isSafeArchive(archive))) throw new UserError("invalid_params", "This backup is not safe to restore.");
    } catch (error) {
      if (error instanceof UserError) throw error;
      throw new UserError("invalid_params", "This backup failed its integrity check.");
    }
    await fs.rm(this.pending, { recursive: true, force: true });
    await fs.mkdir(this.pending, { mode: 0o700 });
    await run("tar", ["-xzf", archive, "--no-same-owner", "-C", this.pending]);
    try {
      for (const root of WORKSPACE_ROOTS) {
        await workspaceRootExists(join(this.pending, root), RESTORE_ROOT_ERROR);
      }
    } catch (error) {
      await fs.rm(this.pending, { recursive: true, force: true });
      throw error;
    }
    // Lists the dump's contents, which fails on a damaged file.
    await run("pg_restore", ["--list", join(this.pending, DATABASE)]).catch(async () => {
      await fs.rm(this.pending, { recursive: true, force: true });
      throw new UserError("invalid_params", "This backup failed its integrity check.");
    });
  }
}

/** Runs before the database opens. Keeps the old data beside it until the next restore. */
export async function applyPendingRestore(config: Config): Promise<boolean> {
  const pending = join(config.dataDir, "restore-pending");
  if (!existsSync(join(pending, DATABASE))) return false;
  const spaces = join(config.dataDir, "workspaces");
  // Validate both sides before touching the database or moving any live workspace. This also
  // protects a pending folder that was changed after stageRestore() checked the archive.
  await workspaceRootExists(config.workspaceDir, CONFIG_ROOT_ERROR);
  await workspaceRootExists(spaces, CONFIG_ROOT_ERROR);
  const restoreWorkspace = await workspaceRootExists(join(pending, "workspace"), RESTORE_ROOT_ERROR);
  const restoreSpaces = await workspaceRootExists(join(pending, "workspaces"), RESTORE_ROOT_ERROR);
  const previous = join(config.dataDir, "before-restore");
  await fs.rm(previous, { recursive: true, force: true });
  await fs.mkdir(previous, { mode: 0o700 });
  const env = postgresEnvironment(config.databaseUrl);
  // The current data is dumped first, so a restore can be undone.
  await run("pg_dump", ["--format=custom", "--no-owner", "--file", join(previous, DATABASE)], { env });
  await run("pg_restore", ["--clean", "--if-exists", "--no-owner", "--single-transaction", "--dbname", env.PGDATABASE as string, join(pending, DATABASE)], { env });
  // Only replace a directory when the restored archive actually contains it. Moving the
  // live folder away when the backup has no member would leave the app without a workspace.
  if (restoreWorkspace) {
    await fs.rename(config.workspaceDir, join(previous, "workspace")).catch(() => undefined);
    await fs.rename(join(pending, "workspace"), config.workspaceDir).catch(() => undefined);
  }
  if (restoreSpaces) {
    await fs.rename(spaces, join(previous, "workspaces")).catch(() => undefined);
    await fs.rename(join(pending, "workspaces"), spaces).catch(() => undefined);
  }
  await fs.rm(pending, { recursive: true, force: true });
  return true;
}

/**
 * True when every member of a .tar.gz stays inside the folder it is unpacked into. Refused:
 * absolute paths, `..` segments, hard links and device files, and any member written through
 * a symlink the archive itself created (`link -> /etc`, then `link/passwd`). A symlink on its
 * own is allowed inside a workspace, since a workspace may hold one; the workspace reader
 * never follows it out. The workspace roots themselves must be real directories.
 */
export async function isSafeArchive(archive: string): Promise<boolean> {
  const [{ stdout: names }, { stdout: details }] = await Promise.all([
    run("tar", ["-tzf", archive], { maxBuffer: 64 * 1024 * 1024 }),
    run("tar", ["-tvzf", archive], { maxBuffer: 64 * 1024 * 1024 }),
  ]);
  const members = names.split("\n").filter((line) => line !== "");
  const types = details.split("\n").filter((line) => line !== "").map((line) => line[0] ?? "");
  // One line per member in both listings; a mismatch means a name we cannot read safely.
  if (members.length !== types.length) return false;
  const links: string[] = [];
  for (const [index, raw] of members.entries()) {
    const member = raw.replace(/\/+$/, "");
    if (member.startsWith("/") || /(^|\/)\.\.(\/|$)/.test(member)) return false;
    const type = types[index];
    if (type === "h" || type === "b" || type === "c" || type === "p") return false;
    if (type === "l") {
      const link = member.replace(/^(?:\.\/)+/, "");
      if (WORKSPACE_ROOTS.has(link)) return false;
      links.push(link);
    }
  }
  const clean = members.map((member) => member.replace(/^(?:\.\/)+/, ""));
  return !links.some((link) => clean.some((member) => member.startsWith(`${link}/`)));
}
