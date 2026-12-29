import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { PERSONAL_PROFILE, type Profile } from "@sysmate/contracts";
import type { Config } from "./config.js";
import type { Db } from "./db.js";
import { UserError } from "./errors.js";
import { WorkspaceFiles } from "./workspace-files.js";

/** Each profile has its own folder. Personal keeps the original workspace path. */
export class ProfileSpaces {
  private readonly files_ = new Map<string, WorkspaceFiles>();
  private profiles: Profile[] = [];

  constructor(
    private readonly db: Db,
    private readonly config: Config,
  ) {}

  async load(): Promise<void> {
    const rows = (await this.db.prepare("SELECT * FROM profiles ORDER BY created_at").all()) as { id: string; name: string; created_at: number }[];
    this.profiles = rows.map((row) => ({ id: row.id, name: row.name, createdAt: row.created_at }));
  }

  list(): Profile[] {
    return this.profiles;
  }

  exists(id: unknown): id is string {
    return this.profiles.some((profile) => profile.id === id);
  }

  async create(name: unknown): Promise<Profile> {
    if (typeof name !== "string" || !name.trim() || name.length > 60) throw new UserError("invalid_params", "Enter a profile name.");
    const profile = { id: randomUUID(), name: name.trim(), createdAt: Date.now() };
    await this.db.prepare("INSERT INTO profiles (id, name, created_at) VALUES (?, ?, ?)").run(profile.id, profile.name, profile.createdAt);
    this.profiles.push(profile);
    return profile;
  }

  /** The id comes from the database, never from a request, so it can't form a path. */
  root(id: string): string {
    if (!this.exists(id)) throw new UserError("not_found", "That profile does not exist.");
    const root = id === PERSONAL_PROFILE ? this.config.workspaceDir : join(this.config.dataDir, "workspaces", id);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    return root;
  }

  files(id: string): WorkspaceFiles {
    let files = this.files_.get(id);
    if (!files) {
      files = new WorkspaceFiles(this.root(id));
      this.files_.set(id, files);
    }
    return files;
  }
}
