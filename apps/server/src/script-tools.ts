import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Db } from "./db.js";
import { UserError } from "./errors.js";

const run = promisify(execFile);

/**
 * A custom tool backed by a local Python script. It runs in its own working folder with a
 * minimal environment, but as this user with normal file and network access: not a sandbox.
 * Every call therefore needs the owner's approval (see tools.ts).
 */
export type ScriptTool = {
  id: string;
  name: string;
  description: string;
  /** JSON parameters object: { properties, required }. */
  inputs: string;
  script: string;
  createdAt: number;
  updatedAt: number;
};

export type ScriptToolInfo = Pick<ScriptTool, "id" | "name" | "description">;

/** Tool names that would clash with Sysmate's own tools. */
const RESERVED = new Set([
  "files_list", "files_read", "files_search", "files_edit", "files_write", "files_delete", "files_mkdir",
  "create_note", "note_list", "note_read", "memory_search", "memory_save", "memory_list", "time_now",
  "home_brief", "goal_list", "routine_list", "routine_history", "routine_enable", "skill_read", "web_fetch",
  "browser_open", "browser_snapshot", "browser_read", "browser_screenshot", "browser_sign_in", "browser_totp", "browser_click", "browser_click_at", "browser_keys",
  "browser_type", "browser_scroll", "browser_wait", "browser_tabs",
]);

const NAME = /^[a-z][a-z0-9_]{0,63}$/;
const MAX_SCRIPT = 200_000;
const MAX_INPUTS = 8_000;
const MAX_DESC = 2_000;
const MAX_OUTPUT = 32_000;
const SCRIPT_TIMEOUT_MS = 30_000;

/**
 * Custom tools backed by local Python scripts, run in a sandbox folder.
 * Scripts are stored in the DB and mirrored to disk as `<id>.py`. The tool
 * registry reads a synchronous in-memory cache (loaded at startup, kept in
 * step on save/delete).
 */
export class ScriptTools {
  private readonly cache = new Map<string, ScriptTool>();
  private readonly byName = new Map<string, string>();

  constructor(
    private readonly db: Db,
    private readonly dir: string,
  ) {
    mkdirSync(join(this.dir, "sandbox"), { recursive: true });
    mkdirSync(join(this.dir, "tools"), { recursive: true });
  }

  /** Loads all script tools into memory. Call once at startup. */
  async load(): Promise<void> {
    const rows = await this.db.prepare("SELECT * FROM script_tools").all() as Record<string, string | number>[];
    this.cache.clear();
    this.byName.clear();
    for (const row of rows) {
      const tool = this.toTool(row);
      this.cache.set(tool.id, tool);
      this.byName.set(tool.name, tool.id);
    }
  }

  list(): ScriptToolInfo[] {
    return [...this.cache.values()]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(({ id, name, description }) => ({ id, name, description }));
  }

  tools(): ScriptTool[] {
    return [...this.cache.values()];
  }

  tool(name: string): ScriptTool | undefined {
    const id = this.byName.get(name);
    return id ? this.cache.get(id) : undefined;
  }

  get(id: string): ScriptTool | undefined {
    return this.cache.get(id);
  }

  async save(input: Record<string, unknown>): Promise<ScriptTool> {
    const id = typeof input.id === "string" ? input.id : undefined;
    const name = typeof input.name === "string" ? input.name.trim().toLowerCase() : "";
    if (!NAME.test(name)) throw new UserError("invalid_params", "Use a short lowercase name: letters, digits and underscores, starting with a letter.");
    if (RESERVED.has(name) || name.startsWith("mcp_")) throw new UserError("invalid_params", "That name is reserved by Sysmate.");
    const description = typeof input.description === "string" ? input.description.trim() : "";
    if (!description || description.length > MAX_DESC) throw new UserError("invalid_params", "Add a one-line description of what the tool does.");
    const inputs = typeof input.inputs === "string" ? input.inputs.trim() : "";
    let parsedInputs: { properties?: unknown; required?: unknown };
    try {
      parsedInputs = JSON.parse(inputs || "{}") as { properties?: unknown; required?: unknown };
    } catch {
      throw new UserError("invalid_params", "Inputs must be valid JSON.");
    }
    if (inputs.length > MAX_INPUTS || typeof parsedInputs.properties !== "object" || parsedInputs.properties === null) {
      throw new UserError("invalid_params", "Inputs must be an object with a \"properties\" map.");
    }
    const script = typeof input.script === "string" ? input.script : "";
    if (!script.trim() || script.length > MAX_SCRIPT) throw new UserError("invalid_params", "Add a Python script (up to 200k characters).");
    const existing = id ? this.cache.get(id) : undefined;
    for (const tool of this.cache.values()) {
      if (tool.name === name && tool.id !== id) throw new UserError("invalid_params", "A tool with that name already exists.");
    }

    const savedId = existing?.id ?? randomUUID();
    const now = Date.now();
    await this.db
      .prepare(
        `INSERT INTO script_tools (id, profile_id, name, description, inputs, script, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET name = excluded.name, description = excluded.description,
           inputs = excluded.inputs, script = excluded.script, updated_at = excluded.updated_at`,
      )
      .run(savedId, "personal", name, description, JSON.stringify(parsedInputs), script, existing?.createdAt ?? now, now);

    const tool: ScriptTool = {
      id: savedId,
      name,
      description,
      inputs: JSON.stringify(parsedInputs),
      script,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    // Persist the script to disk so the sandboxed runner executes this exact copy.
    writeFileSync(join(this.dir, "tools", `${savedId}.py`), script, { mode: 0o600 });
    this.cache.set(savedId, tool);
    this.byName.set(name, savedId);
    return tool;
  }

  async delete(id: string): Promise<void> {
    if ((await this.db.prepare("DELETE FROM script_tools WHERE id = ?").run(id)).changes === 0) {
      throw new UserError("not_found", "That tool does not exist.");
    }
    const tool = this.cache.get(id);
    if (tool) this.byName.delete(tool.name);
    this.cache.delete(id);
    // The on-disk copy is what runs, so it goes with the row rather than lingering.
    rmSync(join(this.dir, "tools", `${id}.py`), { force: true });
  }

  /** Runs the tool's script in the sandbox with the given args as JSON on `--input`. */
  async run(id: string, args: unknown): Promise<string> {
    const tool = this.cache.get(id);
    if (!tool) throw new UserError("not_found", "That tool no longer exists.");
    const scriptPath = join(this.dir, "tools", `${id}.py`);
    const input = JSON.stringify(args ?? {});
    try {
      const { stdout, stderr } = await run("python3", [scriptPath, "--input", input], {
        cwd: join(this.dir, "sandbox"),
        timeout: SCRIPT_TIMEOUT_MS,
        maxBuffer: MAX_OUTPUT * 2,
        env: {
          PATH: "/usr/bin:/bin:/usr/local/bin",
          LANG: "C.UTF-8",
          TMPDIR: join(this.dir, "sandbox"),
        },
        killSignal: "SIGKILL",
      });
      const text = `${stdout}${stderr ? `\n[stderr]\n${stderr}` : ""}`.trim();
      return text ? text.slice(0, MAX_OUTPUT) : "(no output)";
    } catch (failure) {
      const error = failure as { stderr?: string; killed?: boolean; message?: string };
      if (error.killed) throw new UserError("unavailable", "The script was stopped after 30 seconds.");
      const detail = error.stderr?.trim() || error.message || "The script failed.";
      throw new UserError("unavailable", `The script failed:\n${detail.slice(0, 4_000)}`);
    }
  }

  private toTool(row: Record<string, string | number>): ScriptTool {
    return {
      id: String(row.id),
      name: String(row.name),
      description: String(row.description),
      inputs: String(row.inputs),
      script: String(row.script),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }
}
