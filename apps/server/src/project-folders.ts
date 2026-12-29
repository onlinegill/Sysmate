import { mkdirSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, sep } from "node:path";
import type { FolderBrowse } from "@sysmate/contracts";
import type { Config } from "./config.js";
import { UserError } from "./errors.js";

const MAX_PATH = 1024;
const MAX_FOLDERS = 500;
/** Folders in the owner's home that hold keys, logins or app state. */
const PRIVATE_NAMES = new Set([
  ".ssh", ".gnupg", ".config", ".local", ".aws", ".azure", ".kube", ".docker", ".claude", ".codex", ".cache", ".mozilla", ".pki",
]);

const inside = (path: string, root: string) => path === root || path.startsWith(root + sep);

/** Decides which folders a chat may work in. Everything here works on real paths. */
export class ProjectFolders {
  private readonly root: string;
  private readonly home: string;
  private readonly sysmateDirs: string[];

  constructor(config: Config) {
    this.root = realpathSync(config.projectRoot);
    this.home = realpathSync(homedir());
    this.sysmateDirs = [config.dataDir, config.configDir, config.webDir];
  }

  /** Why a real path can't be used, or nothing if it can. */
  private refusal(real: string): string | undefined {
    if (!inside(real, this.root)) return this.outside();
    if (real === this.root || real === this.home) return "Choose a folder inside this one, not the whole folder.";
    const relative = inside(real, this.home) ? real.slice(this.home.length + 1).split(sep) : [];
    // A project root set up inside one of these is the owner's explicit choice.
    const privateDir = relative[0] && PRIVATE_NAMES.has(relative[0]) ? join(this.home, relative[0]) : undefined;
    if (privateDir && !inside(this.root, privateDir)) return "That folder holds private keys or settings, so it can't be used.";
    if (this.sysmateDirs.some((dir) => inside(real, dir) || inside(dir, real))) return "That folder holds Sysmate's own data, so it can't be used.";
    return undefined;
  }

  private outside(): string {
    return `Project folders must be inside ${this.root}. To share another folder with Sysmate, change SYSMATE_PROJECTS_PATH.`;
  }

  /** A missing path outside the root gets the rule, not a vague "doesn't exist". */
  private missing(value: string): UserError {
    return new UserError("not_found", inside(value, this.root) ? "That folder doesn't exist." : this.outside());
  }

  private clean(path: unknown): string {
    if (typeof path !== "string" || !path.trim() || path.length > MAX_PATH || path.includes("\0")) {
      throw new UserError("invalid_params", "Enter a folder path.");
    }
    // In the Docker pack home is Sysmate's own, so ~ and a bare name both start at the project root.
    const value = path.trim().replace(/^~(?=\/|$)/, inside(this.root, this.home) ? this.home : this.root);
    return normalize(isAbsolute(value) ? value : join(this.root, value));
  }

  /** The real path of a usable folder. Links are followed first, so they can't get around the rules. */
  resolve(path: unknown): string {
    const value = this.clean(path);
    let real: string;
    try {
      real = realpathSync(value);
    } catch {
      throw this.missing(value);
    }
    if (!statSync(real).isDirectory()) throw new UserError("invalid_params", "That path is a file, not a folder.");
    const reason = this.refusal(real);
    if (reason) throw new UserError("invalid_params", reason);
    return real;
  }

  private resolveParent(path: string): string {
    try {
      return realpathSync(dirname(path));
    } catch {
      throw new UserError("not_found", "The folder above that one doesn't exist.");
    }
  }

  create(path: unknown): string {
    const value = this.clean(path);
    const target = join(this.resolveParent(value), basename(value));
    const reason = this.refusal(target);
    if (reason) throw new UserError("invalid_params", reason);
    try {
      mkdirSync(target, { mode: 0o755 });
    } catch {
      throw new UserError("invalid_params", "That folder could not be created.");
    }
    return this.resolve(target);
  }

  /** Whether the folder keeps its own AGENTS.md instructions for its chats. */
  contextFile(path: unknown): boolean {
    try {
      const root = this.resolve(path);
      const file = realpathSync(join(root, "AGENTS.md"));
      if (!(file === join(root, "AGENTS.md") || file.startsWith(root + sep))) return false;
      return statSync(file).isFile() && statSync(file).size <= 64 * 1024;
    } catch {
      return false;
    }
  }

  /** Subfolders to pick from. Private folders are left out of the list. */
  browse(path: unknown): FolderBrowse {
    const start = path === undefined || path === "" ? this.root : this.clean(path);
    let real: string;
    try {
      real = realpathSync(start);
    } catch {
      throw this.missing(start);
    }
    if (!inside(real, this.root)) throw new UserError("invalid_params", this.outside());
    const reason = this.refusal(real);
    if (real !== this.root && reason) throw new UserError("invalid_params", reason);
    const folders = readdirSync(real, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !this.refusal(join(real, entry.name)))
      .map((entry) => entry.name)
      .sort((a, b) => Number(a.startsWith(".")) - Number(b.startsWith(".")) || a.localeCompare(b))
      .slice(0, MAX_FOLDERS);
    return { root: this.root, path: real, parent: real === this.root ? null : dirname(real), folders, allowed: !reason, contextFile: this.contextFile(real) };
  }
}
