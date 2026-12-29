import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { AddonInfo, TodaySource } from "@sysmate/contracts";
import type { ToolProfiles } from "./tool-profiles.js";
import { UserError } from "./errors.js";
import type { McpServers } from "./mcp-servers.js";
import type { SettingsStore } from "./settings.js";
import type { SkillStore } from "./skills.js";

const ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const here = dirname(fileURLToPath(import.meta.url));
/** A page asks for a whole list at once, more than a bot's reply would hold. */
const PAGE_OUTPUT = 400_000;
const SCAN_REUSE_MS = 5_000;

/**
 * Add-ons that ship with Sysmate sit next to the server build, the way the web bundle does:
 * `apps/server/addons`, which both `src/` (tsx dev) and `dist/` (built) sit one level under.
 * The owner's own add-ons go in `<SYSMATE_CONFIG_DIR>/addons`, the folder that also holds the
 * config the owner edits. On an id clash the owner's copy wins.
 */
export const bundledAddonsDir = (): string => resolve(here, "..", "addons");

export type AddonServer = {
  name: string;
  transport: "http" | "stdio";
  url: string;
  command: string;
  args: string[];
};

export type AddonManifest = {
  id: string;
  name: string;
  description: string;
  dir: string;
  mcpServers: AddonServer[];
  skill?: { name: string; description: string; body: string };
  /** One HTML file inside the add-on folder, shown as a page in Sysmate. */
  page?: { title: string; file: string; icon?: string };
  /**
   * Tools of the add-on's own servers that only read. The owner put this folder on their own
   * disk, so its word counts where a server's claims about itself would not: these run without
   * an approval prompt. Everything else an add-on's servers offer still asks.
   */
  readOnlyTools: string[];
  /**
   * Tools only the add-on's own page may call, as the owner clicking. Bots never see them, not
   * even with Always allow, so an action the owner must check by eye stays the owner's.
   */
  pageOnlyTools: string[];
  /**
   * Tools that ask the owner every time, even for a bot or chat set to Always allow, or an
   * automation that runs without asking: commands on a real server, for example.
   */
  alwaysAskTools: string[];
  /**
   * Profile ids where this add-on is available. Absent means every profile. Keeps a page (and
   * its tools) out of profiles it does not belong to, such as a work-only ticket page.
   */
  profiles?: string[];
  /** One of its read-only tools that answers the Today board with a TodayFeed as JSON. */
  today?: string;
  /**
   * Keys the add-on's servers need, such as an API key. The owner types them in Settings,
   * Add-ons; they are kept encrypted and handed to the add-on's servers as environment
   * variables, so no key has to sit in the add-on folder.
   */
  keys: AddonKeySpec[];
};

type AddonKeySpec = { name: string; label: string; hint?: string };

const KEY_NAME = /^[A-Z][A-Z0-9_]{1,63}$/;
/** Names that would change how a server starts or where it runs, not just give it a key. */
const RESERVED_KEY = /^(PATH|HOME|USER|LOGNAME|SHELL|TERM|LANG|TZ|PWD|TMPDIR|LC_\w*|NODE_\w*|LD_\w*|DYLD_\w*|PYTHON\w*|SYSMATE_\w*|SSL_\w*)$/;
const MAX_KEY_LENGTH = 8_192;

function parseKeys(value: unknown): AddonKeySpec[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const key = entry as Record<string, unknown>;
    const name = text(key.name);
    if (!KEY_NAME.test(name) || RESERVED_KEY.test(name) || seen.has(name)) return [];
    seen.add(name);
    const hint = text(key.hint).slice(0, 200);
    return [{ name, label: (text(key.label) || name).slice(0, 80), ...(hint ? { hint } : {}) }];
  }).slice(0, 16);
}

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** A small JSON-Schema subset check: page calls must match the tool's advertised shape. */
function validToolInput(schema: unknown, input: Record<string, unknown>): boolean {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return true;
  const spec = schema as { type?: unknown; required?: unknown; properties?: unknown };
  if (spec.type !== undefined && spec.type !== "object") return false;
  if (JSON.stringify(input).length > 64_000) return false;
  if (Array.isArray(spec.required) && spec.required.some((key) => typeof key === "string" && input[key] === undefined)) return false;
  if (!spec.properties || typeof spec.properties !== "object" || Array.isArray(spec.properties)) return true;
  for (const [key, raw] of Object.entries(spec.properties as Record<string, unknown>)) {
    if (input[key] === undefined || !raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const type = (raw as { type?: unknown }).type;
    const value = input[key];
    const ok = type === "string" ? typeof value === "string"
      : type === "number" ? typeof value === "number" && Number.isFinite(value)
      : type === "integer" ? typeof value === "number" && Number.isInteger(value)
      : type === "boolean" ? typeof value === "boolean"
      : type === "array" ? Array.isArray(value)
      : type === "object" ? value !== null && typeof value === "object" && !Array.isArray(value)
      : true;
    if (!ok) return false;
  }
  return true;
}

/** `${dir}` stands for the add-on's own folder, so a stdio server can point at its own script. */
const expand = (value: unknown, dir: string): string => text(value).replaceAll("${dir}", dir);

function parseSkill(dir: string, folder: unknown, fallback: AddonManifest): AddonManifest["skill"] {
  if (folder && typeof folder === "object" && !Array.isArray(folder)) {
    const inline = folder as Record<string, unknown>;
    const name = text(inline.name).slice(0, 80);
    const body = text(inline.body).slice(0, 16_000);
    if (!name || !body) return undefined;
    return { name, description: text(inline.description).slice(0, 500) || fallback.description, body };
  }
  const name = text(folder);
  if (!name || !ID.test(name)) return undefined;
  const file = join(dir, name, "SKILL.md");
  if (!existsSync(file)) return undefined;
  const body = readFileSync(file, "utf8");
  const head = /^---\n([\s\S]*?)\n---\n?/.exec(body);
  const field = (key: string) => new RegExp(`^${key}:\\s*(.*)$`, "m").exec(head?.[1] ?? "")?.[1]?.trim() ?? "";
  return {
    name: field("name") || fallback.name,
    description: field("description") || fallback.description,
    body: head ? body.slice(head[0].length) : body,
  };
}

const TOOL_NAME = /^[\w-]{1,64}$/;
const MAX_PAGE_BYTES = 2 * 1024 * 1024;
/** How long an add-on page's token lasts without use. Each call from the page moves it on. */
const PAGE_TOKEN_TTL_MS = 60 * 60_000;

/** The page file must be an .html file that really sits inside the add-on folder. */
function parsePage(dir: string, value: unknown, fallbackTitle: string): AddonManifest["page"] {
  if (!value || typeof value !== "object") return undefined;
  const page = value as Record<string, unknown>;
  const relativeFile = text(page.file) || "page/index.html";
  if (!/\.html$/i.test(relativeFile) || isAbsolute(relativeFile) || relativeFile.split(/[\\/]/).includes("..")) return undefined;
  const file = join(dir, relativeFile);
  try {
    const real = realpathSync(file);
    const root = realpathSync(dir);
    if (!real.startsWith(root + sep) || !statSync(real).isFile()) return undefined;
  } catch {
    return undefined;
  }
  const icon = text(page.icon);
  return { title: (text(page.title) || fallbackTitle).slice(0, 40), file, ...(/^[a-z][a-z-]{0,23}$/.test(icon) ? { icon } : {}) };
}

/** Returns undefined for a folder that is not a valid add-on, so one bad folder cannot stop the scan. */
function parseManifest(dir: string, folder: string): AddonManifest | undefined {
  const addonDir = join(dir, folder);
  const manifest = join(addonDir, "addon.json");
  if (!existsSync(manifest)) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(manifest, "utf8")) as unknown;
  } catch {
    return undefined;
  }
  if (!raw || typeof raw !== "object") return undefined;
  const value = raw as Record<string, unknown>;
  const id = text(value.id) || folder;
  if (!ID.test(id)) return undefined;
  const parsed: AddonManifest = {
    id,
    name: text(value.name) || id,
    description: text(value.description),
    dir: addonDir,
    mcpServers: Array.isArray(value.mcpServers)
      ? value.mcpServers.flatMap((entry) => {
          if (!entry || typeof entry !== "object") return [];
          const server = entry as Record<string, unknown>;
          const name = text(server.name);
          if (!name) return [];
          const transport = server.transport === "stdio" ? "stdio" : "http";
          return [{
            name,
            transport,
            url: text(server.url),
            command: expand(server.command, addonDir),
            args: Array.isArray(server.args) ? server.args.map((arg) => expand(arg, addonDir)).filter((arg) => arg) : [],
          }];
        })
      : [],
    readOnlyTools: Array.isArray(value.readOnlyTools)
      ? value.readOnlyTools.filter((name): name is string => typeof name === "string" && TOOL_NAME.test(name))
      : [],
    pageOnlyTools: Array.isArray(value.pageOnlyTools)
      ? value.pageOnlyTools.filter((name): name is string => typeof name === "string" && TOOL_NAME.test(name))
      : [],
    alwaysAskTools: Array.isArray(value.alwaysAskTools)
      ? value.alwaysAskTools.filter((name): name is string => typeof name === "string" && TOOL_NAME.test(name))
      : [],
    keys: parseKeys(value.keys),
  };
  parsed.skill = parseSkill(addonDir, value.skill, parsed);
  parsed.page = parsePage(addonDir, value.page, parsed.name);
  // Only a tool the owner already marked read-only: Today calls it without asking.
  const today = text(value.today);
  if (TOOL_NAME.test(today) && parsed.readOnlyTools.includes(today) && !parsed.alwaysAskTools.includes(today)) parsed.today = today;
  const rawProfiles = Array.isArray(value.profiles) ? value.profiles.filter((p): p is string => typeof p === "string") : [];
  if (rawProfiles.length) parsed.profiles = [...new Set(rawProfiles)];
  return parsed;
}

/**
 * Add-ons are folders on disk, like skills. Switching one on registers what it ships —
 * its MCP servers and its skill — and switching it off removes them again. Which ones are
 * on lives in the `sysmate.addons.enabled` setting.
 */
export class AddonStore {
  constructor(
    private readonly settings: SettingsStore,
    private readonly mcpServers: McpServers,
    private readonly skills: SkillStore,
    private readonly dirs: () => string[],
    private readonly profileIds: () => string[],
    private readonly access: ToolProfiles,
  ) {}

  private cached?: { at: number; manifests: AddonManifest[] };
  /** Short-lived capabilities issued to a loaded add-on document, never accepted from bots. */
  private readonly pageTokens = new Map<string, { id: string; profileId?: string; expiresAt: number }>();

  /**
   * Reads the add-on folders. Approval checks ask on every tool listing, so a scan is reused
   * for a few seconds; an edited manifest still takes effect almost at once.
   */
  scan(fresh = false): AddonManifest[] {
    const now = Date.now();
    if (!fresh && this.cached && now - this.cached.at < SCAN_REUSE_MS) return this.cached.manifests;
    const manifests = this.readFolders();
    this.cached = { at: now, manifests };
    return manifests;
  }

  private readFolders(): AddonManifest[] {
    const found = new Map<string, AddonManifest>();
    for (const dir of this.dirs()) {
      let entries: string[] = [];
      try {
        entries = readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
      } catch {
        continue;
      }
      for (const folder of entries) {
        const manifest = parseManifest(dir, folder);
        if (manifest) found.set(manifest.id, manifest);
      }
    }
    return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  private enabledIds(): Set<string> {
    try {
      const parsed = JSON.parse(this.settings.all()["sysmate.addons.enabled"]) as unknown;
      return new Set(Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : []);
    } catch {
      return new Set();
    }
  }

  private info(manifest: AddonManifest, enabled: boolean): AddonInfo {
    return {
      id: manifest.id,
      name: manifest.name,
      description: manifest.description,
      enabled,
      profiles: this.access.for(`addon:${manifest.id}`, manifest.profiles),
      provides: [
        ...manifest.mcpServers.map((server) => `MCP server: ${server.name}`),
        ...(manifest.skill ? [`Skill: ${manifest.skill.name}`] : []),
        ...(manifest.page ? [`Page: ${manifest.page.title}`] : []),
      ],
      ...(manifest.page ? { page: { title: manifest.page.title } } : {}),
      ...(manifest.keys.length ? { keys: this.keyStatus(manifest) } : {}),
    };
  }

  /** Which declared keys are saved. Only names and labels: a saved value never leaves the server. */
  private keyStatus(manifest: AddonManifest): NonNullable<AddonInfo["keys"]> {
    const saved = new Set(this.mcpServers.addonKeyNames(manifest.id));
    return manifest.keys.map((key) => ({ ...key, set: saved.has(key.name) }));
  }

  /**
   * Saves, replaces or (with an empty value) removes one of an add-on's declared keys. Works
   * whether or not the add-on is on, so a key can be set before switching it on.
   */
  async setKey(id: unknown, name: unknown, value: unknown): Promise<AddonInfo> {
    const manifest = typeof id === "string" ? this.scan(true).find((entry) => entry.id === id) : undefined;
    if (!manifest) throw new UserError("not_found", "That add-on is not in the add-ons folder.");
    if (typeof name !== "string" || !manifest.keys.some((key) => key.name === name)) {
      throw new UserError("invalid_params", "That add-on does not ask for a key by that name.");
    }
    const typed = typeof value === "string" ? value.trim() : "";
    if (typed.length > MAX_KEY_LENGTH || /[\r\n\0]/.test(typed)) {
      throw new UserError("invalid_params", "Paste the key as one line.");
    }
    await this.mcpServers.setAddonKey(manifest.id, name, typed || undefined);
    return this.info(manifest, this.enabledIds().has(manifest.id));
  }

  private enabledManifest(id: unknown): AddonManifest | undefined {
    if (typeof id !== "string" || !this.enabledIds().has(id)) return undefined;
    return this.scan().find((entry) => entry.id === id);
  }

  /** The pages of the add-ons that are switched on, for Sysmate's navigation. */
  pages(profileId?: string): { id: string; title: string; icon?: string }[] {
    const enabled = this.enabledIds();
    return this.scan()
      .filter((manifest) => manifest.page && enabled.has(manifest.id) && this.allowsProfile(manifest, profileId))
      .map((manifest) => {
        const page = manifest.page as { title: string; icon?: string };
        return { id: manifest.id, title: page.title, ...(page.icon ? { icon: page.icon } : {}) };
      });
  }

  /** The switched-on add-ons that feed the Today board in this profile. */
  todaySources(profileId?: string): TodaySource[] {
    const enabled = this.enabledIds();
    return this.scan()
      .filter((manifest) => manifest.today && enabled.has(manifest.id) && this.allowsProfile(manifest, profileId))
      .map((manifest) => ({
        id: manifest.id,
        title: manifest.page?.title ?? manifest.name,
        tool: manifest.today as string,
        page: Boolean(manifest.page),
      }));
  }

  private allowsProfile(manifest: AddonManifest, profileId?: string): boolean {
    return this.access.allows(`addon:${manifest.id}`, profileId, manifest.profiles);
  }

  /** The HTML of an enabled add-on's page, read fresh so an edit shows on the next load. */
  pageHtml(id: unknown, profileId?: string): string {
    const manifest = this.enabledManifest(id);
    if (!manifest?.page) throw new UserError("not_found", "That add-on has no page, or it is switched off.");
    if (!this.allowsProfile(manifest, profileId)) throw new UserError("not_found", "That add-on has no page, or it is switched off.");
    const html = readFileSync(manifest.page.file);
    if (html.length > MAX_PAGE_BYTES) throw new UserError("invalid_params", "That add-on page is too large.");
    const now = Date.now();
    for (const [token, record] of this.pageTokens) if (record.expiresAt <= now) this.pageTokens.delete(token);
    if (this.pageTokens.size > 1000) this.pageTokens.clear();
    const token = randomBytes(24).toString("base64url");
    this.pageTokens.set(token, { id: manifest.id, profileId, expiresAt: now + PAGE_TOKEN_TTL_MS });
    const meta = `<meta name="sysmate-addon-token" content="${token}">`;
    const source = html.toString("utf8");
    return /<head(?:\s[^>]*)?>/i.test(source)
      ? source.replace(/<head(?:\s[^>]*)?>/i, (head) => `${head}${meta}`)
      : `${meta}${source}`;
  }

  private ownManifest(serverId: string): AddonManifest | undefined {
    const match = /^addon-([a-z0-9][a-z0-9-]*)-(\d+)$/.exec(serverId);
    if (!match) return undefined;
    const manifest = this.enabledManifest(match[1]);
    return manifest && Number(match[2]) < manifest.mcpServers.length ? manifest : undefined;
  }

  /** Whether one of an enabled add-on's own servers offers this tool as read-only. */
  isReadOnly(serverId: string, remoteName: string): boolean {
    return this.ownManifest(serverId)?.readOnlyTools.includes(remoteName) ?? false;
  }

  /**
   * Whether this tool is for the add-on's page alone. It is checked against the manifest on
   * disk, and an add-on that is switched off hides nothing, since its servers are gone too.
   */
  isPageOnly(serverId: string, remoteName: string): boolean {
    return this.ownManifest(serverId)?.pageOnlyTools.includes(remoteName) ?? false;
  }

  /** Whether one of an enabled add-on's own servers says this tool must ask every time. */
  isAlwaysAsk(serverId: string, remoteName: string): boolean {
    return this.ownManifest(serverId)?.alwaysAskTools.includes(remoteName) ?? false;
  }

  /** Whether an enabled add-on is available in a profile (absent allowlist means every profile). */
  allowed(id: unknown, profileId?: string): boolean {
    const manifest = this.enabledManifest(id);
    return manifest ? this.allowsProfile(manifest, profileId) : false;
  }

  /** Changes the profiles an add-on is available in, moving its skill along. */
  async setProfiles(id: unknown, profiles: unknown): Promise<AddonInfo> {
    const manifest = this.scan(true).find((entry) => entry.id === id);
    if (!manifest) throw new UserError("not_found", "That add-on is not in an add-ons folder.");
    await this.access.set(`addon:${manifest.id}`, profiles);
    const enabled = this.enabledIds().has(manifest.id);
    if (enabled) {
      this.removeSkill(manifest);
      this.saveSkill(manifest);
    }
    return this.info(manifest, enabled);
  }

  /** Whether any MCP server, an add-on's or the owner's own, may be used in a profile. */
  serverInProfile(serverId: string, profileId?: string): boolean {
    return serverId.startsWith("addon-") ? this.allowedServer(serverId, profileId) : this.access.allows(`mcp:${serverId}`, profileId);
  }

  /** Add-on MCP servers fail closed when disabled, removed or outside the active profile. */
  allowedServer(serverId: string, profileId?: string): boolean {
    const manifest = this.ownManifest(serverId);
    return manifest ? this.allowsProfile(manifest, profileId) : false;
  }

  /**
   * Runs a tool of the add-on's own servers for its page. Only that add-on's servers are
   * reachable this way, so a page cannot drive another add-on or the owner's other MCP servers.
   */
  async call(id: unknown, tool: unknown, args: unknown, pageCall = false): Promise<string> {
    const manifest = this.enabledManifest(id);
    if (!manifest || typeof tool !== "string") throw new UserError("not_found", "That add-on is switched off.");
    const servers = new Set(manifest.mcpServers.map((_server, index) => this.serverId(manifest, index)));
    const found = this.mcpServers.tools().find((entry) => servers.has(entry.serverId) && entry.remoteName === tool);
    if (!found) throw new UserError("not_found", `The add-on has no tool called ${tool}, or its server is not connected.`);
    if (pageCall && this.isAlwaysAsk(found.serverId, found.remoteName)) {
      throw new UserError("invalid_params", "That tool must run through the normal approval flow, not directly from a page.");
    }
    if (args !== undefined && (!args || typeof args !== "object" || Array.isArray(args))) throw new UserError("invalid_params", "Tool arguments must be an object.");
    const input = (args ?? {}) as Record<string, unknown>;
    if (!validToolInput(found.schema, input)) throw new UserError("invalid_params", "Those tool arguments do not match the tool's input schema.");
    return this.mcpServers.call(found, input, PAGE_OUTPUT);
  }

  /** Today may call only the manifest's declared read-only feed tool, never an arbitrary tool. */
  async callToday(id: unknown, tool: unknown, args: unknown): Promise<string> {
    const manifest = this.enabledManifest(id);
    if (!manifest?.today || manifest.today !== tool || !manifest.readOnlyTools.includes(tool) || manifest.alwaysAskTools.includes(tool)) {
      throw new UserError("not_found", "That add-on has no read-only Today tool.");
    }
    return this.call(id, tool, args);
  }

  /** Page RPCs must carry the capability embedded in the document that was actually served. */
  async callPage(id: unknown, tool: unknown, args: unknown, token: unknown, profileId?: string): Promise<string> {
    const record = typeof token === "string" ? this.pageTokens.get(token) : undefined;
    if (!record || record.id !== id || record.profileId !== profileId || record.expiresAt <= Date.now()) {
      throw new UserError("invalid_params", "Open the add-on page again before using its tools.");
    }
    // A page in use stays usable: each call moves the hour on, so only a page left idle expires.
    record.expiresAt = Date.now() + PAGE_TOKEN_TTL_MS;
    return this.call(id, tool, args, true);
  }

  async list(): Promise<AddonInfo[]> {
    const enabled = this.enabledIds();
    return this.scan(true).map((manifest) => this.info(manifest, enabled.has(manifest.id)));
  }

  private saveSkill(manifest: AddonManifest): void {
    if (!manifest.skill) return;
    for (const profileId of this.access.for(`addon:${manifest.id}`, manifest.profiles)) {
      this.skills.save(profileId, {
        id: `addon-${manifest.id}`,
        name: manifest.skill.name,
        description: manifest.skill.description,
        body: manifest.skill.body,
      });
    }
  }

  /** Every profile, so a skill does not stay behind in one the owner switched away from. */
  private removeSkill(manifest: AddonManifest): void {
    if (!manifest.skill) return;
    for (const profileId of this.profileIds()) this.skills.delete(profileId, `addon-${manifest.id}`);
  }

  private serverId(manifest: AddonManifest, index: number): string {
    return `addon-${manifest.id}-${index}`;
  }

  async setEnabled(id: unknown, enabled: boolean): Promise<AddonInfo> {
    const manifest = this.scan(true).find((entry) => entry.id === id);
    if (!manifest) throw new UserError("not_found", "That add-on is not in an add-ons folder.");
    const ids = [...this.enabledIds()];
    if (enabled) {
      for (const [index, server] of manifest.mcpServers.entries()) {
        await this.mcpServers.register(this.serverId(manifest, index), { ...server, enabled: true });
      }
      this.saveSkill(manifest);
      if (!ids.includes(manifest.id)) ids.push(manifest.id);
    } else {
      // Remove every row this add-on ever owned, including servers left behind after its
      // manifest shrank or its folder was edited. Anything still branded addon-<id>- fails closed.
      const prefix = `addon-${manifest.id}-`;
      const owned = (await this.mcpServers.list()).filter((server) => server.id.startsWith(prefix));
      for (const server of owned) {
        try {
          await this.mcpServers.remove(server.id);
        } catch (error) {
          // Already gone, maybe deleted from the MCP screen. Switching off still counts.
          if (!(error instanceof UserError) || error.code !== "not_found") throw error;
        }
      }
      this.removeSkill(manifest);
      const at = ids.indexOf(manifest.id);
      if (at >= 0) ids.splice(at, 1);
    }
    await this.settings.set("sysmate.addons.enabled", JSON.stringify(ids));
    return this.info(manifest, enabled);
  }

  /**
   * At startup the MCP servers are already in the database and connect on their own,
   * so this only puts the skills of the enabled add-ons back into the active profile.
   */
  async syncSkills(): Promise<void> {
    const enabled = this.enabledIds();
    if (!enabled.size) return;
    for (const manifest of this.scan()) {
      if (enabled.has(manifest.id)) this.saveSkill(manifest);
    }
  }
}
