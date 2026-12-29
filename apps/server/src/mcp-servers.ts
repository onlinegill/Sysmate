import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { McpServerInfo, McpServerInput } from "@sysmate/contracts";
import type { Db } from "./db.js";
import { UserError } from "./errors.js";
import type { SecretStore } from "./secrets.js";
import { cleanEnvironment } from "./terminals.js";

const CONNECT_TIMEOUT_MS = 30_000;
const CALL_TIMEOUT_MS = 120_000;
const MAX_OUTPUT = 16_000;
const MAX_DESCRIPTION = 800;

type Row = {
  id: string; name: string; transport: "http" | "stdio"; url: string | null; command: string | null;
  args: string; enabled: number; created_at: number; updated_at: number;
};

export type McpTool = {
  name: string; serverId: string; serverName: string; remoteName: string;
  title: string; description: string; schema: Record<string, unknown>;
};

type Live = { client?: Client; tools: McpTool[]; error: string | null };

const secretName = (id: string) => `mcp.${id}`;
/** One add-on's keys, saved in Settings, Add-ons. Shared by every server that add-on ships. */
const addonKeysName = (addonId: string) => `addon.${addonId}.keys`;
/** The add-on a server belongs to, from the id the add-on store gives it ("addon-<id>-<n>"). */
const addonOf = (serverId: string) => /^addon-([a-z0-9][a-z0-9-]*)-\d+$/.exec(serverId)?.[1];

/** Lines of `Name: value` or `NAME=value`. These hold keys, so they stay in the encrypted store. */
function pairs(text: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const match = /^\s*([\w-]+)\s*[:=]\s*(.+?)\s*$/.exec(line);
    if (match?.[1] && match[2]) found[match[1]] = match[2];
  }
  return found;
}

/** Connects bots to the owner's MCP servers. A server that is down never stops Sysmate. */
export class McpServers {
  private readonly live = new Map<string, Live>();
  /** Monotonic counter per server id so a slow connect cannot resurrect a removed or reconnected server. */
  private readonly generation = new Map<string, number>();

  constructor(
    private readonly db: Db,
    private readonly secrets: SecretStore,
    private readonly workDir: string,
    private readonly extraPath?: string,
  ) {}

  private nextGeneration(id: string): number {
    const next = (this.generation.get(id) ?? 0) + 1;
    this.generation.set(id, next);
    return next;
  }

  private async rows(): Promise<Row[]> {
    return (await this.db.prepare("SELECT * FROM mcp_servers ORDER BY lower(name)").all()) as Row[];
  }

  private async row(id: unknown): Promise<Row> {
    const row = typeof id === "string" ? (await this.db.prepare("SELECT * FROM mcp_servers WHERE id = ?").get(id)) as Row | undefined : undefined;
    if (!row) throw new UserError("not_found", "That MCP server no longer exists.");
    return row;
  }

  private info(row: Row): McpServerInfo {
    const live = this.live.get(row.id);
    return {
      id: row.id, name: row.name, transport: row.transport, url: row.url, command: row.command,
      args: JSON.parse(row.args) as string[], enabled: row.enabled === 1,
      hasSecret: this.secrets.get(secretName(row.id)) !== undefined,
      status: row.enabled !== 1 ? "off" : live?.client ? "connected" : "failed",
      error: live?.error ?? null,
      tools: (live?.tools ?? []).map((tool) => tool.title),
    };
  }

  async list(): Promise<McpServerInfo[]> {
    return (await this.rows()).map((row) => this.info(row));
  }

  /** Connects in the background, so a slow server doesn't hold up the start. */
  async start(): Promise<void> {
    for (const row of await this.rows()) if (row.enabled === 1) void this.connect(row);
  }

  async stop(): Promise<void> {
    await Promise.all([...this.live.keys()].map((id) => this.disconnect(id)));
  }

  private async disconnect(id: string): Promise<void> {
    this.nextGeneration(id);
    const client = this.live.get(id)?.client;
    this.live.delete(id);
    await client?.close().catch(() => undefined);
  }

  /** Names of the keys the owner saved for an add-on in Settings. Never their values. */
  addonKeyNames(addonId: string): string[] {
    return Object.keys(pairs(this.secrets.get(addonKeysName(addonId)) ?? ""));
  }

  /**
   * Saves (or, with no value, removes) one of an add-on's keys and restarts its running servers
   * so they pick it up. The keys live apart from the servers, so turning the add-on off and on
   * again keeps them.
   */
  async setAddonKey(addonId: string, name: string, value: string | undefined): Promise<void> {
    if (/[\r\n\0]/.test(name) || (value !== undefined && /[\r\n\0]/.test(value))) {
      throw new UserError("invalid_params", "Keys must be single-line values.");
    }
    const keys = pairs(this.secrets.get(addonKeysName(addonId)) ?? "");
    if (value === undefined) delete keys[name];
    else keys[name] = value;
    const lines = Object.entries(keys).map(([key, saved]) => `${key}=${saved}`).join("\n");
    if (lines) this.secrets.set(addonKeysName(addonId), lines);
    else this.secrets.delete(addonKeysName(addonId));
    for (const row of await this.rows()) {
      if (addonOf(row.id) === addonId && row.enabled === 1) await this.connect(row).catch(() => undefined);
    }
  }

  private transport(row: Row) {
    const secret = pairs(this.secrets.get(secretName(row.id)) ?? "");
    // An add-on's own server also gets the keys saved for that add-on in Settings, Add-ons.
    const addonId = addonOf(row.id);
    const addonKeys = addonId ? pairs(this.secrets.get(addonKeysName(addonId)) ?? "") : {};
    if (row.transport === "http") {
      return new StreamableHTTPClientTransport(new URL(row.url as string), { requestInit: { headers: { ...secret, ...addonKeys } } });
    }
    mkdirSync(this.workDir, { recursive: true, mode: 0o700 });
    return new StdioClientTransport({
      command: row.command as string,
      args: JSON.parse(row.args) as string[],
      env: { ...cleanEnvironment(this.extraPath), ...secret, ...addonKeys },
      cwd: this.workDir,
      stderr: "ignore",
    });
  }

  private async connect(row: Row): Promise<void> {
    await this.disconnect(row.id);
    const gen = this.nextGeneration(row.id);
    const client = new Client({ name: "sysmate", version: "1.0.0" });
    try {
      await client.connect(this.transport(row), { timeout: CONNECT_TIMEOUT_MS });
      if (this.generation.get(row.id) !== gen) {
        await client.close().catch(() => undefined);
        return;
      }
      const { tools } = await client.listTools(undefined, { timeout: CONNECT_TIMEOUT_MS });
      if (this.generation.get(row.id) !== gen) {
        await client.close().catch(() => undefined);
        return;
      }
      const prefix = `mcp_${row.id.slice(0, 8)}_`;
      this.live.set(row.id, {
        client,
        error: null,
        tools: tools.map((tool) => ({
          name: `${prefix}${tool.name.replace(/[^\w-]/g, "_")}`.slice(0, 64),
          serverId: row.id, serverName: row.name, remoteName: tool.name,
          title: tool.title ?? tool.annotations?.title ?? tool.name,
          description: `From the MCP server ${row.name}. ${(tool.description ?? "").slice(0, MAX_DESCRIPTION)}`,
          schema: tool.inputSchema,
        })),
      });
    } catch (failure) {
      await client.close().catch(() => undefined);
      if (this.generation.get(row.id) !== gen) return;
      this.live.set(row.id, { tools: [], error: `Could not connect: ${(failure as Error).message}`.slice(0, 300) });
    }
  }

  private validate(input: McpServerInput): {
    name: string; transport: "http" | "stdio"; url: string | null; command: string | null; args: string[]; enabled: number;
  } {
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!name || name.length > 60) throw new UserError("invalid_params", "Give the server a name of up to 60 characters.");
    const transport = input.transport === "stdio" ? "stdio" : "http";
    const url = transport === "http" ? String(input.url ?? "").trim() : null;
    const command = transport === "stdio" ? String(input.command ?? "").trim() : null;
    if (transport === "http" && !/^https?:\/\/[^\s]+$/i.test(url ?? "")) throw new UserError("invalid_params", "Enter the server's full address, starting with https://.");
    if (transport === "stdio" && !command) throw new UserError("invalid_params", "Enter the command that starts the server.");
    const args = transport === "stdio" && Array.isArray(input.args) ? input.args.filter((item) => typeof item === "string" && item) : [];
    return { name, transport, url, command, args, enabled: input.enabled === false ? 0 : 1 };
  }

  private async store(
    id: string,
    fields: { name: string; transport: "http" | "stdio"; url: string | null; command: string | null; args: string[]; enabled: number },
    secret?: string,
  ): Promise<McpServerInfo> {
    const now = Date.now();
    await this.db.prepare(
      `INSERT INTO mcp_servers (id, name, transport, url, command, args, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET name = excluded.name, transport = excluded.transport, url = excluded.url,
         command = excluded.command, args = excluded.args, enabled = excluded.enabled, updated_at = excluded.updated_at`,
    ).run(id, fields.name, fields.transport, fields.url, fields.command, JSON.stringify(fields.args), fields.enabled, now, now);
    // Left empty on an edit, the saved keys stay.
    if (typeof secret === "string" && secret.trim()) this.secrets.set(secretName(id), secret.trim());
    const row = await this.row(id);
    if (fields.enabled) await this.connect(row);
    else await this.disconnect(id);
    return this.info(row);
  }

  async save(input: McpServerInput): Promise<McpServerInfo> {
    const fields = this.validate(input);
    const id = input.id ? (await this.row(input.id)).id : randomUUID().replaceAll("-", "");
    return this.store(id, fields, input.secret);
  }

  /** Stores a server under a fixed id, so the feature that owns it can find and remove it again. */
  async register(id: string, input: Omit<McpServerInput, "id">): Promise<McpServerInfo> {
    return this.store(id, this.validate(input), input.secret);
  }

  async reconnect(id: unknown): Promise<McpServerInfo> {
    const row = await this.row(id);
    if (row.enabled === 1) await this.connect(row);
    return this.info(row);
  }

  async remove(id: unknown): Promise<McpServerInfo[]> {
    const row = await this.row(id);
    await this.disconnect(row.id);
    await this.db.prepare("DELETE FROM mcp_servers WHERE id = ?").run(row.id);
    this.secrets.delete(secretName(row.id));
    return this.list();
  }

  tools(): McpTool[] {
    return [...this.live.values()].flatMap((live) => live.tools);
  }

  tool(name: string): McpTool | undefined {
    return this.tools().find((tool) => tool.name === name);
  }

  async call(tool: McpTool, input: Record<string, unknown>, maxOutput = MAX_OUTPUT): Promise<string> {
    const client = this.live.get(tool.serverId)?.client;
    if (!client) return `The MCP server ${tool.serverName} is not connected.`;
    try {
      const result = await client.callTool({ name: tool.remoteName, arguments: input }, undefined, { timeout: CALL_TIMEOUT_MS });
      const parts = Array.isArray(result.content) ? result.content as { type: string; text?: string }[] : [];
      const structured = (result as { structuredContent?: unknown }).structuredContent;
      const text = parts.map((part) => (part.type === "text" ? part.text : `[${part.type} result]`)).join("\n")
        || (structured !== undefined ? JSON.stringify(structured) : "Done.");
      return (result.isError ? `The tool reported an error: ${text}` : text).slice(0, maxOutput);
    } catch (failure) {
      return `The MCP server ${tool.serverName} could not finish that: ${(failure as Error).message}`.slice(0, 500);
    }
  }
}
