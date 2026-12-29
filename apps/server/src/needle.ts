import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { isQuickRecipe, type QuickRecipe } from "@sysmate/contracts";

/**
 * A local, offline quick check for watches whose condition is really "read one number or status
 * out of the page/tool text". Needle 3 is a small tool-calling model: given a one-tool schema it
 * returns typed fields whose values must be spans of the text. Sysmate's own code then decides the
 * condition. It never generates prose, never calls anything, and never sends the observation to
 * a vendor.
 *
 * If the fact cannot be read, `decide` returns null and the watch falls back to asking a model,
 * so an unreadable observation is never silently treated as "no".
 */

const exec = promisify(execFile);

type Args = Record<string, unknown>;
type Recipe = {
  tool: { name: string; description: string; parameters: Record<string, unknown> };
  /** null = cannot decide from what was extracted; fall back to the model. */
  decide: (args: Args) => boolean | null;
  note: (args: Args) => string;
};

const number = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;
const string = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value.trim().toLowerCase() : null;

export const RECIPES: Record<Exclude<QuickRecipe, "model">, Recipe> = {
  disk: {
    tool: {
      name: "disk_reading",
      description: "A disk usage percentage read from a status line.",
      parameters: {
        type: "object",
        properties: {
          disk_percent: { type: "integer", description: "the number before the percent sign in a disk usage line, e.g. 96 for '96% used'" },
        },
        required: ["disk_percent"],
      },
    },
    decide: (args) => {
      const percent = number(args.disk_percent);
      return percent === null ? null : percent >= 90;
    },
    note: (args) => `${args.disk_percent}% disk used`,
  },
  http_status: {
    tool: {
      name: "http_status",
      description: "An HTTP status code read from a page or error message.",
      parameters: {
        type: "object",
        properties: {
          status_code: { type: "integer", description: "the HTTP status number, e.g. 503 for 'ERROR 503 Service Unavailable'" },
        },
        required: ["status_code"],
      },
    },
    decide: (args) => {
      const code = number(args.status_code);
      return code === null ? null : code >= 400;
    },
    note: (args) => `HTTP ${args.status_code}`,
  },
  priority: {
    tool: {
      name: "ticket_priority",
      description: "The priority word of a ticket or alert.",
      parameters: {
        type: "object",
        properties: {
          priority: { type: "string", enum: ["urgent", "high", "low"], description: "the ticket's priority word" },
        },
        required: ["priority"],
      },
    },
    decide: (args) => {
      const priority = string(args.priority);
      if (priority === null || !["urgent", "high", "low"].includes(priority)) return null;
      return priority === "urgent" || priority === "high";
    },
    note: (args) => `${args.priority} priority ticket`,
  },
  stock: {
    tool: {
      name: "stock_status",
      description: "Whether an item can be bought right now.",
      parameters: {
        type: "object",
        properties: {
          availability: {
            type: "string",
            enum: ["In stock", "Out of stock", "Sold out", "Available to buy"],
            description: "whether the item can be bought right now",
          },
        },
        required: ["availability"],
      },
    },
    decide: (args) => {
      const availability = string(args.availability);
      if (availability === null) return null;
      if (["in stock", "available to buy"].includes(availability)) return true;
      if (["out of stock", "sold out"].includes(availability)) return false;
      return null;
    },
    note: (args) => String(args.availability),
  },
  build_state: {
    tool: {
      name: "job_state",
      description: "Whether a job is still running or has completed.",
      parameters: {
        type: "object",
        properties: {
          state: { type: "string", enum: ["running", "in progress", "complete"], description: "whether the job is still running or has completed" },
        },
        required: ["state"],
      },
    },
    decide: (args) => {
      const state = string(args.state);
      if (state === null) return null;
      if (state === "running" || state === "in progress") return true;
      if (state === "complete") return false;
      return null;
    },
    note: (args) => `job ${args.state}`,
  },
};

export type NeedleOptions = { cli: string; weights: string; timeoutMs?: number };
export type NeedleVerdict = { yes: boolean; note: string };

type WireCall = { name: string; arguments?: Args };
type WireResponse = { function_calls?: WireCall[]; suppressed_calls?: WireCall[] };

export class NeedleExtractor {
  /** One temp folder of tool schemas, written once and reused for the process lifetime. */
  private toolsDir?: Promise<string>;

  constructor(private readonly options: NeedleOptions | undefined) {}

  /** False when the pinned binary or weights are missing, so a build without them behaves normally. */
  get available(): boolean {
    return Boolean(this.options && existsSync(this.options.cli) && existsSync(this.options.weights));
  }

  private async toolsFor(recipe: Exclude<QuickRecipe, "model">): Promise<string> {
    this.toolsDir ??= this.writeTools();
    return join(await this.toolsDir, `${recipe}.json`);
  }

  private async writeTools(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "sysmate-needle-"));
    await Promise.all(Object.entries(RECIPES).map(([name, recipe]) =>
      writeFile(join(dir, `${name}.json`), JSON.stringify([recipe.tool]), { mode: 0o600 })));
    return dir;
  }

  /** null means "could not decide locally": the caller must fall back to the model path. */
  async decide(recipe: QuickRecipe, text: string): Promise<NeedleVerdict | null> {
    if (recipe === "model" || !isQuickRecipe(recipe) || !this.available || !this.options) return null;
    const definition = RECIPES[recipe];
    try {
      const toolsPath = await this.toolsFor(recipe);
      // The observation is untrusted page/tool text. It goes in as an argv value (no shell), and
      // the decode grammar can only produce the declared fields, so it cannot become an action.
      const { stdout } = await exec(this.options.cli, [
        "--model", this.options.weights,
        "--tools", toolsPath,
        "--prompt", text,
      ], {
        timeout: this.options.timeoutMs ?? 20_000,
        maxBuffer: 1024 * 1024,
        env: { ...process.env, CACTUS_TELEMETRY: "0", DO_NOT_TRACK: "1", HF_HUB_OFFLINE: "1" },
      });
      const line = stdout.split("\n").map((part) => part.trim()).filter(Boolean).reverse().find((part) => part.startsWith("{"));
      if (!line) return null;
      const response = JSON.parse(line) as WireResponse;
      // The engine withholds low-confidence calls into suppressed_calls; a withheld extraction is
      // still a usable reading (the spike's 92.9% relied on reading both lists).
      const calls = [...(response.function_calls ?? []), ...(response.suppressed_calls ?? [])];
      const call = calls.find((entry) => entry.name === definition.tool.name);
      if (!call?.arguments) return null;
      const yes = definition.decide(call.arguments);
      return yes === null ? null : { yes, note: definition.note(call.arguments) };
    } catch {
      // Missing binary, bad JSON, timeout, bad engine: never fail the watch, just fall back.
      return null;
    }
  }
}
