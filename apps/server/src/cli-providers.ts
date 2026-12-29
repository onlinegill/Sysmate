import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import type { ProviderStatus } from "@sysmate/contracts";
import { ModelError, type ModelEvent, type ModelMessage } from "./model-client.js";
import { writePrivateFile } from "./files.js";
import type { BridgeAccess } from "./mcp-bridge.js";
import { cleanEnvironment } from "./terminals.js";

const run = promisify(execFile);

type Provider = {
  command: string;
  label: string;
  models: string[];
  statusArgs: string[];
  signIn: string;
  /** A CLI's own tools stay off, so its only tools are Sysmate's, through the approval gate. */
  args: (model: string, bridge: BridgeAccess, configFile: string) => string[];
  parse: (line: Record<string, any>) => ModelEvent | undefined;
  /** The private config file's contents. Defaults to the Claude-style `mcpServers` file. */
  config?: (bridge: BridgeAccess) => unknown;
  /** Extra environment, such as where the CLI finds that config file. */
  env?: (configFile: string) => Record<string, string>;
};

/**
 * OpenCode's free models, tried in this order by the "opencode:free" model. Only the ones whose
 * provider keeps no data and does not train on it, because bots read customers' tickets.
 */
export const OPENCODE_FREE_MODELS = ["deepseek-v4.1-flash-free", "hy4-flash-free"];

/** OpenCode with every built-in tool off and denied: Sysmate's tools, through the bridge, are all it has. */
const openCodeConfig = (bridge: BridgeAccess) => ({
  $schema: "https://opencode.ai/config.json",
  share: "disabled",
  autoupdate: false,
  mcp: { sysmate: { type: "remote", url: bridge.url, headers: { Authorization: `Bearer ${bridge.token}` }, enabled: true } },
  tools: { "*": false, "sysmate_*": true },
  permission: { "*": "deny", "sysmate_*": "allow" },
});

const PROVIDERS: Record<string, Provider> = {
  "claude-code": {
    command: "claude",
    label: "Claude Code",
    models: ["sonnet", "opus"],
    statusArgs: ["auth", "status", "--json"],
    signIn: "claude",
    args: (model, _bridge, configFile) => [
      "-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
      "--tools", "", "--strict-mcp-config", "--mcp-config", configFile, "--allowedTools", "mcp__sysmate",
      "--no-session-persistence", "--setting-sources", "project", "--model", model,
    ],
    parse: (line) => {
      const delta = line.type === "stream_event" ? line.event?.delta : undefined;
      if (delta?.type === "text_delta" && delta.text) return { type: "text", text: delta.text };
      if (line.type === "result") {
        if (line.is_error) throw new ModelError("Claude Code could not reply. Run `claude` in a Sysmate terminal to sign in.");
        return {
          type: "done", toolCalls: [],
          inputTokens: line.usage?.input_tokens ?? null,
          outputTokens: line.usage?.output_tokens ?? null,
        };
      }
      return undefined;
    },
  },
  codex: {
    command: "codex",
    label: "Codex",
    models: ["default"],
    statusArgs: ["login", "status"],
    signIn: "codex login --device-auth",
    args: (model, bridge) => [
      "exec", "--json", "--sandbox", "read-only", "--skip-git-repo-check", "--ephemeral",
      "-c", "features.shell_tool=false", "-c", "web_search=\"disabled\"",
      "-c", `mcp_servers.sysmate.url="${bridge.url}"`, "-c", 'mcp_servers.sysmate.bearer_token_env_var="SYSMATE_MCP_TOKEN"',
      ...(model === "default" ? [] : ["--model", model]), "-",
    ],
    parse: (line) => {
      if (line.type === "item.completed" && line.item?.type === "agent_message" && line.item.text) {
        return { type: "text", text: line.item.text };
      }
      if (line.type === "turn.completed") {
        return {
          type: "done", toolCalls: [],
          inputTokens: line.usage?.input_tokens ?? null,
          outputTokens: line.usage?.output_tokens ?? null,
        };
      }
      if (line.type === "turn.failed" || line.type === "error") {
        throw new ModelError("Codex could not reply. Run `codex` in a Sysmate terminal to sign in.");
      }
      return undefined;
    },
  },
  opencode: {
    command: "opencode",
    label: "OpenCode",
    // "free" walks OPENCODE_FREE_MODELS, then Sysmate's other models (see ChatEngine). The rest are
    // the same free models one at a time.
    models: ["free", ...OPENCODE_FREE_MODELS],
    statusArgs: ["--version"],
    signIn: "opencode",
    // The prompt arrives on stdin, never on the command line. --standalone keeps each reply in its
    // own private server, so one chat never sees another's session.
    args: (model) => ["run", "--standalone", "--format", "json", "-m", `opencode/${model === "free" ? OPENCODE_FREE_MODELS[0] : model}`],
    config: openCodeConfig,
    env: (configFile) => ({ OPENCODE_CONFIG: configFile, OPENCODE_DISABLE_AUTOUPDATE: "1" }),
    parse: (line) => {
      const part = line.part ?? {};
      if (line.type === "text" && typeof part.text === "string" && part.text) return { type: "text", text: part.text };
      // A step that ends in tool calls is followed by another step; only the last one finishes the reply.
      if (line.type === "step_finish" && part.reason !== "tool-calls") {
        return {
          type: "done", toolCalls: [],
          inputTokens: part.tokens?.input ?? null,
          outputTokens: part.tokens?.output ?? null,
        };
      }
      if (line.type === "error") {
        const kind = String(line.error?.type ?? "");
        throw new ModelError(kind === "provider.free-limit"
          ? "OpenCode's free usage limit is reached for now."
          : `OpenCode could not reply${line.error?.message ? `: ${String(line.error.message).slice(0, 200)}` : "."}`);
      }
      return undefined;
    },
  },
};

const flatten = (messages: ModelMessage[]) =>
  messages
    .map((message) => `${message.role.toUpperCase()}:\n${message.content}`)
    .join("\n\n");

const READY_CACHE_MS = 30_000;

export class CliProviders {
  /** Until the first check answers, nothing counts as signed in: a new install has no accounts. */
  private notReady = new Set<string>(Object.keys(PROVIDERS));
  private checkedAt = 0;

  constructor(
    private readonly cliDir: string | undefined,
    private readonly workDir: string,
  ) {
    // Asked at start, so the answer is there before the first browser opens.
    if (cliDir) this.signedOut();
  }

  private available(provider: Provider): boolean {
    return Boolean(this.cliDir && existsSync(join(this.cliDir, provider.command)));
  }

  models(): string[] {
    return Object.entries(PROVIDERS).flatMap(([id, provider]) =>
      this.available(provider) ? provider.models.map((model) => `${id}:${model}`) : [],
    );
  }

  /** CLIs known to be signed out. Checked in the background, so the model list never waits on a CLI. */
  signedOut(): Set<string> {
    if (Date.now() - this.checkedAt > READY_CACHE_MS) {
      this.checkedAt = Date.now();
      void this.statuses().then((statuses) => {
        this.notReady = new Set(statuses.filter((status) => !status.ready).map((status) => status.id));
      });
    }
    return this.notReady;
  }

  /** Asks each CLI whether it is signed in. A nonzero exit means it isn't. */
  async statuses(): Promise<ProviderStatus[]> {
    return Promise.all(
      Object.entries(PROVIDERS).map(async ([id, provider]): Promise<ProviderStatus> => {
        const installed = this.available(provider);
        let ready = false;
        if (installed) {
          ready = await run(join(this.cliDir as string, provider.command), provider.statusArgs, {
            env: cleanEnvironment(this.cliDir),
            timeout: 10_000,
          }).then(({ stdout }) => !/"loggedIn":\s*false/.test(stdout), () => false);
        }
        return { id, label: provider.label, kind: "cli", installed, ready, signInCommand: provider.signIn };
      }),
    );
  }

  handles(model: string): boolean {
    return Object.hasOwn(PROVIDERS, model.split(":", 1)[0] ?? "");
  }

  async *stream(target: string, messages: ModelMessage[], signal: AbortSignal, bridge: BridgeAccess): AsyncGenerator<ModelEvent> {
    const [id = "", model = ""] = target.split(":", 2);
    const provider = PROVIDERS[id] as Provider;
    if (!this.available(provider)) throw new ModelError(`${provider.label} is not installed on this host.`);

    // An empty folder, so a CLI has no project to read even if a tool stayed on.
    mkdirSync(this.workDir, { recursive: true, mode: 0o700 });
    // In a private file, because a command line is visible to every process on the host.
    const configFile = join(this.workDir, `.mcp-${bridge.token.slice(0, 12)}.json`);
    writePrivateFile(configFile, JSON.stringify(provider.config?.(bridge) ?? {
      mcpServers: { sysmate: { type: "http", url: bridge.url, headers: { Authorization: `Bearer ${bridge.token}` } } },
    }));
    const child = spawn(join(this.cliDir as string, provider.command), provider.args(model, bridge, configFile), {
      cwd: this.workDir,
      env: { ...cleanEnvironment(this.cliDir), SYSMATE_MCP_TOKEN: bridge.token, ...provider.env?.(configFile) },
      stdio: ["pipe", "pipe", "ignore"],
      signal,
    });
    child.on("error", () => undefined);
    child.stdin.on("error", () => undefined);
    child.stdin.end(flatten(messages));

    try {
      const exited = new Promise<number | null>((resolve) => child.on("close", resolve));
      let finished = false;
      for await (const line of createInterface({ input: child.stdout })) {
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        const event = provider.parse(parsed);
        if (event) {
          finished = event.type === "done";
          yield event;
        }
      }
      await exited;
      if (signal.aborted) throw new ModelError("Stopped.");
      if (!finished) throw new ModelError(`${provider.label} could not reply. Run \`${provider.command}\` in a Sysmate terminal to sign in.`);
    } finally {
      // Also runs when the engine stops reading at the final event.
      rmSync(configFile, { force: true });
    }
  }
}
