import { randomUUID } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { MAX_FILE_BYTES, type FileContent, type FileEntry, type FolderListing } from "@sysmate/contracts";
import { UserError } from "./errors.js";

const MAX_PATH_LENGTH = 1024;
const MAX_NAME_LENGTH = 255;
const MAX_ENTRIES = 1000;

const notFound = () => new UserError("not_found", "That file or folder no longer exists.");
const refused = () => new UserError("invalid_params", "That path is outside the workspace.");
const unsafeRoot = () => new UserError("invalid_params", "The workspace root cannot be a symbolic link.");

/**
 * All access to the workspace. Every path is relative, checked piece by piece, and resolved
 * through the real parent folder, so neither ".." nor a symlink can reach outside the root.
 * Final files open with O_NOFOLLOW, which closes the gap between checking and opening.
 */
export class WorkspaceFiles {
  private readonly root: string;

  constructor(root: string) {
    // Remove a trailing separator before lstat: `link/` would otherwise follow the link.
    this.root = resolve(root);
  }

  async ensureRoot(): Promise<void> {
    try {
      await this.safeRoot();
    } catch (error) {
      if (!(error instanceof UserError) || error.code !== "not_found") throw error;
      await fs.mkdir(this.root, { recursive: true, mode: 0o700 });
      await this.safeRoot();
    }
  }

  /** The configured root itself must be a real directory, not a link an archive or user swapped in. */
  private async safeRoot(): Promise<string> {
    const stat = await fs.lstat(this.root).catch((error: NodeJS.ErrnoException) => {
      throw error.code === "ENOENT" ? notFound() : error;
    });
    if (stat.isSymbolicLink()) throw unsafeRoot();
    if (!stat.isDirectory()) throw new UserError("invalid_params", "The workspace root must be a folder.");
    return fs.realpath(this.root);
  }

  private parts(path: unknown): string[] {
    if (typeof path !== "string" || path.length > MAX_PATH_LENGTH || path.includes("\0")) throw refused();
    if (path.startsWith("/") || path.includes("\\")) throw refused();
    const parts = path.split("/").filter((part) => part !== "" && part !== ".");
    if (parts.includes("..")) throw refused();
    return parts;
  }

  /** The real absolute folder, proven to be inside the root. */
  private async realFolder(parts: string[], knownRoot?: string): Promise<string> {
    const root = knownRoot ?? await this.safeRoot();
    let real: string;
    try {
      real = await fs.realpath(join(root, ...parts));
    } catch {
      throw notFound();
    }
    if (real !== root && !real.startsWith(root + sep)) throw refused();
    return real;
  }

  /** The target inside its real parent. The target itself is not followed. */
  private async target(path: unknown): Promise<string> {
    const parts = this.parts(path);
    const name = parts.pop();
    if (!name) throw refused();
    return join(await this.realFolder(parts), name);
  }

  async list(path: unknown): Promise<FolderListing> {
    const parts = this.parts(path);
    const root = await this.safeRoot();
    const folder = await this.realFolder(parts, root);
    let names: string[];
    try {
      names = await fs.readdir(folder);
    } catch {
      throw new UserError("invalid_params", "That folder could not be opened.");
    }
    const entries: FileEntry[] = [];
    for (const name of names.slice(0, MAX_ENTRIES)) {
      const full = join(folder, name);
      const stat = await fs.lstat(full).catch(() => undefined);
      if (!stat) continue;
      entries.push({
        name,
        path: relative(root, full),
        type: stat.isSymbolicLink() ? "link" : stat.isDirectory() ? "folder" : "file",
        size: stat.size,
        modified: stat.mtimeMs,
      });
    }
    entries.sort((a, b) => Number(b.type === "folder") - Number(a.type === "folder") || a.name.localeCompare(b.name));
    return { path: relative(root, folder), entries };
  }

  async read(path: unknown): Promise<FileContent> {
    const full = await this.target(path);
    const handle = await fs.open(full, constants.O_RDONLY | constants.O_NOFOLLOW).catch((error: NodeJS.ErrnoException) => {
      throw error.code === "ENOENT" ? notFound() : new UserError("invalid_params", "Links and special files cannot be opened.");
    });
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) throw new UserError("invalid_params", "Only text files can be opened.");
      if (stat.size > MAX_FILE_BYTES) throw new UserError("limit", "This file is larger than 2 MB, so it can't be edited here.");
      const bytes = await handle.readFile();
      if (bytes.includes(0)) throw new UserError("invalid_params", "This looks like a binary file, so it can't be edited here.");
      return { path: path as string, content: bytes.toString("utf8"), modified: stat.mtimeMs };
    } finally {
      await handle.close();
    }
  }

  /** The raw bytes, for spreadsheets. Same path and link rules as read(); the
   *  cap is the same one, so the reader never handles a huge file. */
  async readBuffer(path: unknown): Promise<Buffer> {
    const full = await this.target(path);
    const handle = await fs.open(full, constants.O_RDONLY | constants.O_NOFOLLOW).catch((error: NodeJS.ErrnoException) => {
      throw error.code === "ENOENT" ? notFound() : new UserError("invalid_params", "Links and special files cannot be opened.");
    });
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) throw new UserError("invalid_params", "Only files can be read.");
      if (stat.size > MAX_FILE_BYTES) throw new UserError("limit", "This file is larger than 2 MB, so it can't be read here.");
      return await handle.readFile();
    } finally {
      await handle.close();
    }
  }

  /** `expectedModified` stops a save from overwriting a change made elsewhere. */
  async write(path: unknown, content: unknown, expectedModified: unknown): Promise<FileContent> {
    if (typeof content !== "string" || Buffer.byteLength(content) > MAX_FILE_BYTES) {
      throw new UserError("limit", "Files can be up to 2 MB.");
    }
    const full = await this.target(path);
    const stat = await fs.lstat(full).catch(() => {
      throw notFound();
    });
    if (!stat.isFile()) throw new UserError("invalid_params", "Only regular files can be saved.");
    if (stat.mtimeMs !== expectedModified) {
      throw new UserError("conflict", "This file changed since you opened it. Reopen it to see the latest version.");
    }
    // Replacing the name, not writing through it, so a link swapped in here is never followed.
    const temporary = join(dirname(full), `.sysmate-${randomUUID()}.tmp`);
    await fs.writeFile(temporary, content, { flag: "wx", mode: stat.mode & 0o777 });
    await fs.rename(temporary, full).catch(async (error) => {
      await fs.rm(temporary, { force: true });
      throw error;
    });
    return { path: path as string, content, modified: (await fs.lstat(full)).mtimeMs };
  }

  async create(folder: unknown, name: unknown): Promise<FileContent> {
    if (typeof name !== "string" || !name.trim() || name.length > MAX_NAME_LENGTH || name !== basename(name) || name === "." || name === "..") {
      throw new UserError("invalid_params", "Enter a file name without slashes.");
    }
    const parts = this.parts(folder);
    const full = join(await this.realFolder(parts), name);
    const handle = await fs
      .open(full, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
      .catch((error: NodeJS.ErrnoException) => {
        throw error.code === "EEXIST"
          ? new UserError("conflict", "A file with that name already exists.")
          : new UserError("invalid_params", "That file could not be created.");
      });
    const { mtimeMs } = await handle.stat();
    await handle.close();
    return { path: [...parts, name].join("/"), content: "", modified: mtimeMs };
  }

  /** Makes a folder and any missing parents, checking each step for links out of the root. */
  async mkdir(path: unknown): Promise<void> {
    const parts = this.parts(path);
    for (let depth = 1; depth <= parts.length; depth += 1) {
      const parent = await this.realFolder(parts.slice(0, depth - 1));
      await fs.mkdir(join(parent, parts[depth - 1] as string)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw new UserError("invalid_params", "That folder could not be created.");
      });
    }
    await this.realFolder(parts);
  }

  /** Lists files under a folder for an overview, skipping build output. */
  async tree(path: unknown, limit: number, skip: Set<string>): Promise<string[]> {
    const lines: string[] = [];
    const walk = async (folder: string): Promise<void> => {
      const { entries } = await this.list(folder);
      for (const entry of entries) {
        if (lines.length >= limit) return;
        if (entry.type === "folder" && skip.has(entry.name)) continue;
        lines.push(entry.type === "folder" ? `${entry.path}/` : entry.path);
        if (entry.type === "folder") await walk(entry.path);
      }
    };
    await walk(typeof path === "string" ? path : "");
    return lines;
  }

  /** The real root, for tools that run a process there. */
  rootPath(): Promise<string> {
    return this.safeRoot();
  }

  /** Creates the file if needed, then replaces its content. For approved agent writes. */
  async put(path: string, content: string): Promise<void> {
    const parts = this.parts(path);
    const name = parts.pop();
    if (!name) throw refused();
    const folder = parts.join("/");
    await this.mkdir(folder);
    await fs.lstat(await this.target(path)).catch(() => this.create(folder, name));
    await this.write(path, content, (await fs.lstat(await this.target(path))).mtimeMs);
  }

  async remove(path: unknown): Promise<void> {
    const full = await this.target(path);
    const stat = await fs.lstat(full).catch(() => {
      throw notFound();
    });
    if (stat.isDirectory()) {
      await fs.rmdir(full).catch(() => {
        throw new UserError("invalid_params", "Only empty folders can be deleted.");
      });
    } else {
      await fs.unlink(full);
    }
  }
}
