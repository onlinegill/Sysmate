import type { Heartbeat } from "./heartbeat.js";
import type { SkillStore } from "./skills.js";
import type { Vault } from "./vault.js";
import type { ImapConnector } from "./imap.js";
import {
  isSettingKey,
  MAX_MESSAGE_LENGTH,
  settingDefinitions,
  type GoalStatus,
  type ModelList,
  type RpcError,
} from "@sysmate/contracts";
import type { ApiProviders } from "./api-providers.js";
import type { Backups } from "./backups.js";
import type { HomeStore } from "./home-store.js";
import type { GoalStore } from "./goal-store.js";
import type { DiscretionStore, PermissionStore } from "./permission-store.js";
import type { MemoryStore } from "./memory-store.js";
import type { ProfileSpaces } from "./profiles.js";
import type { AddonStore } from "./addons.js";
import type { McpServers } from "./mcp-servers.js";
import { humanizeText } from "./humanize.js";
import type { ProjectFolders } from "./project-folders.js";
import type { RoutineScheduler } from "./routines.js";
import type { HookStore } from "./hooks.js";
import type { WatchScheduler } from "./watches.js";
import type { Consolidator } from "./consolidation.js";
import type { Feed } from "./feed.js";
import type { Ideas } from "./ideas.js";
import type { ImageService, MediaStore, SpeechService } from "./media.js";
import type { TaskRunner } from "./tasks.js";
import type { BotStore } from "./bot-store.js";
import type { BrowserManager } from "./browsers.js";
import type { ChatEngine } from "./chat-engine.js";
import type { ChatStore } from "./chat-store.js";
import type { CliProviders } from "./cli-providers.js";
import type { DashboardsStore } from "./dashboards.js";
import type { DocumentsStore } from "./documents.js";
import type { EmailConnector } from "./email.js";
import { ModelError } from "./model-client.js";
import type { ToolProfiles } from "./tool-profiles.js";
import { UserError } from "./errors.js";
import type { GoogleOAuth } from "./google-oauth.js";
import type { Connectors } from "./connectors.js";
import type { SettingsStore } from "./settings.js";
import type { TelegramConnector } from "./telegram.js";
import type { TerminalManager } from "./terminals.js";
import type { ToolRegistry } from "./tools.js";
import type { ScriptTools } from "./script-tools.js";
import type { Auth } from "./auth.js";
import { currentCaller } from "./caller.js";

type Handler = (params: Record<string, unknown>) => unknown;
type Result = { result: unknown } | { error: RpcError };

const failure = (code: RpcError["code"], message: string): Result => ({ error: { code, message } });
/** Handlers may return data with its own `error` field, so match only the exact wrappers. */
const isResult = (value: unknown): value is Result => {
  if (typeof value !== "object" || value === null) return false;
  const keys = Object.keys(value);
  if (keys.length !== 1) return false;
  const inner = (value as { error?: { code?: unknown } }).error;
  return keys[0] === "result" || (keys[0] === "error" && typeof inner?.code === "string");
};

const CHAT_NOT_FOUND = failure("not_found", "That conversation no longer exists.");
const MODEL_NAME = /^[\w.:/-]{1,128}$/;

export function createRpc(deps: {
  settings: SettingsStore;
  engine: ChatEngine;
  chats: ChatStore;
  imap: ImapConnector;
  skills: SkillStore;
  vault: Vault;
  heartbeat: () => Heartbeat;
  model: ApiProviders;
  backups: Backups;
  email: EmailConnector;
  telegram: TelegramConnector;
  google: GoogleOAuth;
  connectors: Connectors;
  documents: DocumentsStore;
  dashboards: DashboardsStore;
  onRestore: () => void;
  spaces: ProfileSpaces;
  projects: ProjectFolders;
  mcpServers: McpServers;
  addons: AddonStore;
  toolProfiles: ToolProfiles;
  routines: RoutineScheduler;
  watches: WatchScheduler;
  hooks: HookStore;
  consolidation: Consolidator;
  feed: Feed;
  ideas: Ideas;
  media: MediaStore;
  speech: SpeechService;
  images: ImageService;
  tasks: TaskRunner;
  memory: MemoryStore;
  goals: GoalStore;
  permissions: PermissionStore;
  discretion: DiscretionStore;
  home: HomeStore;
  onHomeChange: () => void;
  terminals: TerminalManager;
  browsers: BrowserManager;
  bots: BotStore;
  tools: ToolRegistry;
  cli: CliProviders;
  scripts: ScriptTools;
  users: Auth;
  onRosterChange: () => void | Promise<void>;
}) {
  const { mcpServers, addons, toolProfiles, imap, skills, vault, heartbeat, settings, engine, chats, model, terminals, browsers, bots, tools, cli, scripts, onRosterChange } = deps;
  const { backups, email, telegram, google, documents, dashboards, onRestore, spaces, projects, routines, tasks, memory, home, onHomeChange } = deps;
  const { goals, permissions, discretion, watches, hooks, consolidation, feed, ideas, media, speech, images, connectors } = deps;
  const { users } = deps;
  const profile = () => {
    const caller = currentCaller();
    if (caller && caller.user.role !== "owner" && caller.allowedProfiles.length === 0) {
      throw new UserError("invalid_params", "This account has no profile access. Ask the owner to grant a profile.");
    }
    return caller?.profileId ?? engine.activeProfile();
  };
  const files = () => spaces.files(profile());
  /** A member's server fence follows every run they start, including headless/manual runs. */
  const callerServers = async (): Promise<string[] | undefined> => {
    const caller = currentCaller();
    return caller && caller.user.role !== "owner" ? users.allowedServersForUser(caller.user.username) : undefined;
  };

  /** Methods only the owner account may call: configuration, credentials, host access. */
  const OWNER_ONLY = new Set([
    // settings.get stays readable for members: it carries no secrets (keys and tokens
    // live in the vault/provider stores), and the shell needs it to render at all.
    "settings.set",
    "provider.list", "provider.saveKey", "provider.removeKey", "provider.test",
    "provider.setLocalUrl", "provider.setLocalKey", "provider.fetchLocalModels", "provider.setLocalModel",
    "provider.fetchModels", "provider.setModel",
    "mcp.list", "mcp.save", "mcp.delete", "mcp.reconnect",
    "vault.list", "vault.save", "vault.delete",
    "connector.list", "connector.configure", "connector.authUrl", "connector.disconnect", "connector.forget",
    "google.status", "google.authUrl", "google.disconnect",
    "email.status", "email.save", "email.disconnect", "email.test",
    "imap.status", "imap.save", "imap.disconnect", "imap.test",
    "telegram.status", "telegram.connect", "telegram.disconnect", "telegram.setBot",
    "telegram.pair", "telegram.groupCode", "telegram.approveGroup", "telegram.revokeGroup", "telegram.unpair",
    "backup.list", "backup.create", "backup.delete", "backup.restore",
    "addon.list", "addon.setEnabled", "addon.setKey", "addon.setProfiles", "mcp.setProfiles",
    "heartbeat.status", "heartbeat.save", "heartbeat.run",
    "profile.create",
    "scripttools.list", "scripttools.get", "scripttools.save", "scripttools.delete", "scripttools.run",
    "terminal.list", "terminal.create", "terminal.stop", "terminal.remove", "terminal.rename",
    "folder.browse", "folder.create", "chat.setFolder", "chat.setAlwaysAllow",
    "approval.decide",
    // The audit trail and the never-share rules guard the owner, so only the owner clears them.
    "activity.clear", "discretion.save", "discretion.delete",
    "routine.save", "routine.enable", "routine.delete",
    "hook.save", "hook.enable", "hook.delete",
    "watch.save", "watch.enable", "watch.delete",
    "browser.forgetSaved", "watch.sources", "watch.models",
    "user.list", "user.create", "user.update", "user.resetPassword", "user.delete", "user.servers",
  ]);

  /**
   * Whether the current caller may touch this chat. Lists are already profile-scoped;
   * this guards the by-id calls, so a member can never open or drive a conversation
   * from a profile their account does not allow — its id alone is not enough.
   */
  const chatVisible = async (chatId: unknown): Promise<boolean> => {
    const caller = currentCaller();
    if (!caller || caller.user.role === "owner") return true;
    if (typeof chatId !== "string") return false;
    const chat = await chats.getChat(chatId);
    return chat !== undefined && caller.allowedProfiles.includes(chat.profileId);
  };

  const ROUTINE_NOT_FOUND = failure("not_found", "That automation no longer exists.");
  /**
   * Same guard for automations. The store fences its rows by the caller's profile, so a
   * routine of another profile is not_found here even for the owner, whose view of a
   * profile is whichever one is open. Headless work has no caller and uses the active one.
   */
  const routineVisible = async (id: unknown): Promise<boolean> => {
    if (typeof id !== "string") return false;
    return (await routines.list(profile())).some((routine) => routine.id === id);
  };

  /** A bot that an automation runs without asking acts with the owner's yes, so members may not rewrite it. */
  const runsUnattended = async (botId: string): Promise<boolean> => {
    const all = await Promise.all([routines.list(profile()), hooks.list(profile()), watches.list(profile())]);
    const teams = (await bots.teams(profile())).filter((team) => team.botIds.includes(botId)).map((team) => team.id);
    return all.flat().some((item) => {
      const job = item as { runWithoutAsking?: boolean; botId?: string | null; teamId?: string | null };
      return job.runWithoutAsking === true && (job.botId === botId || (typeof job.teamId === "string" && teams.includes(job.teamId)));
    });
  };
  const isMember = () => {
    const caller = currentCaller();
    return caller !== undefined && caller.user.role !== "owner";
  };
  /** heartbeat.save is the owner's, so the file behind it is too. */
  const guardOwnerFile = (path: unknown): void => {
    if (!isMember() || typeof path !== "string") return;
    const parts = path.split("/").filter((part) => part !== "" && part !== ".");
    if (parts.length === 1 && parts[0]?.toLowerCase() === "heartbeat.md") {
      throw new UserError("invalid_params", "Only the owner can change the heartbeat checks.");
    }
  };

  const roster = async <T>(result: Promise<T> | T): Promise<T> => {
    const value = await result;
    await onRosterChange();
    return value;
  };

  const listModels = async (): Promise<ModelList> => {
    const [local, vendors] = await Promise.all([model.listModels().catch(() => undefined), model.listVendors()]);
    const signedOut = cli.signedOut();
    const installed = cli.models();
    const all = [...(local ?? []), ...vendors, ...installed];
    // Hide CLI providers that are not signed in; they only clutter the model list.
    const models = all.filter((name) => !installed.includes(name) || !signedOut.has(name.split(":", 1)[0] ?? ""));
    const usable = models;
    return {
      models,
      defaultModel: usable[0] ?? null,
      ...(local ? {} : { error: "The model server could not be reached." }),
    };
  };

  const handlers: Record<string, Handler> = {
    "settings.get": () => settings.all(),
    "settings.set": async ({ key, value }) => {
      // The active profile changes only through `profile.select`, which checks that it exists.
      if (typeof key !== "string" || !isSettingKey(key) || key === "sysmate.profile.active") {
        return failure("unknown_setting", "That setting does not exist.");
      }
      if (!settingDefinitions[key].validate(value)) {
        return failure("invalid_params", "That value is not allowed for this setting.");
      }
      await settings.set(key, value as string);
      return { result: settings.all() };
    },
    "model.list": listModels,
    /** What an add-on page would actually use, with local/paid flags for on-screen display. */
    "model.context": async ({ botId }) => {
      const configured = settings.all()["sysmate.draft.model"];
      const roster = await bots.bots(profile());
      const picked = typeof botId === "string" ? roster.find((bot) => bot.id === botId) : undefined;
      const fallback = await engine.defaultModel();
      const describe = (name: string | null | undefined) => ({
        model: name ?? null,
        local: typeof name === "string" && name.length > 0 ? model.isLocal(name) : false,
      });
      const chosen = configured || picked?.model || fallback;
      const source = configured ? "draft setting" : picked?.model ? "bot" : "chat default";
      return {
        draft: { ...describe(chosen), source },
        default: describe(fallback),
        bots: roster.map((bot) => ({ id: bot.id, name: bot.name, ...describe(bot.model) })),
      };
    },
    "model.draft": async ({ prompt, system, botId }) => {
      if (typeof prompt !== "string" || !prompt.trim() || prompt.length > 24_000) {
        return failure("invalid_params", "Enter text to draft.");
      }
      const picked = typeof botId === "string" ? (await bots.bots(profile())).find((bot) => bot.id === botId) : undefined;
      const chosen =
        settings.all()["sysmate.draft.model"] ||
        picked?.model ||
        (await engine.defaultModel());
      const sys =
        typeof system === "string" && system.trim()
          ? system.trim().slice(0, 4000)
          : "You are a helpful writing assistant. Follow the user's formatting rules exactly.";
      const raw = await model.quick(chosen, sys, prompt, undefined, AbortSignal.timeout(90_000));
      const text = raw.replace(/^```[a-z]*\n?|\n?```$/g, "").trim();
      if (!text) return failure("unavailable", "The model answered with nothing. Try again.");
      return { text };
    },
    "chat.list": () => engine.list(),
    "chat.get": async ({ chatId }) => {
      if (!(await chatVisible(chatId))) return CHAT_NOT_FOUND;
      const detail = typeof chatId === "string" ? await engine.detail(chatId) : undefined;
      return detail ?? CHAT_NOT_FOUND;
    },
    "folder.browse": ({ path }) => projects.browse(path),
    "folder.create": ({ path }) => ({ path: projects.create(path) }),
    "chat.setFolder": async ({ chatId, folder, autoEdit }) => {
      if (typeof chatId !== "string" || !(await chats.getChat(chatId))) return CHAT_NOT_FOUND;
      if (engine.isRunning(chatId)) return failure("busy", "Wait for the reply to finish.");
      const path = folder === null || folder === "" ? null : projects.resolve(folder);
      await chats.setFolder(chatId, path, path !== null && autoEdit === true);
      return (await engine.detail(chatId))?.chat;
    },
    "chat.send": async ({ chatId, text, model: chosen, botId, teamId, folder, autoEdit }) => {
      if (typeof text !== "string" || !text.trim() || text.length > MAX_MESSAGE_LENGTH) {
        return failure("invalid_params", "Enter a message of up to 16,000 characters.");
      }
      if (chatId !== undefined && typeof chatId !== "string") {
        return failure("invalid_params", "That conversation is not valid.");
      }
      if (chosen !== undefined && (typeof chosen !== "string" || !MODEL_NAME.test(chosen))) {
        return failure("invalid_params", "That model name is not valid.");
      }
      const sendCaller = currentCaller();
      const allowedServers = await callerServers();
      const owner = {
        ...(typeof botId === "string" ? { botId } : {}),
        ...(typeof teamId === "string" ? { teamId } : {}),
        ...(allowedServers !== undefined ? { allowedServers } : {}),
        // Picking a project folder is the owner's call, like chat.setFolder: the picker can
        // reach any folder under the owner's project root, and auto-edit puts a bot in it.
        ...(typeof folder === "string" && folder && (!sendCaller || sendCaller.user.role === "owner")
          ? { folder: projects.resolve(folder), autoEdit: autoEdit === true }
          : {}),
      };
      if (chatId !== undefined && !(await chatVisible(chatId))) return CHAT_NOT_FOUND;
      const caller = sendCaller;
      const botOutside = owner.botId ? (await bots.bot(owner.botId)) : undefined;
      const teamOutside = owner.teamId ? (await bots.team(owner.teamId)) : undefined;
      if ((owner.botId && !botOutside) || (owner.teamId && !teamOutside)) {
        return failure("not_found", "That bot or team no longer exists.");
      }
      if (caller && caller.user.role !== "owner") {
        if (botOutside && !caller.allowedProfiles.includes(botOutside.profileId)) {
          return failure("not_found", "That bot or team no longer exists.");
        }
        // A team carries no profile of its own; its bots' profile is its home.
        if (teamOutside && teamOutside.botIds.length > 0) {
          const firstBot = await bots.bot(teamOutside.botIds[0] as string);
          if (firstBot && !caller.allowedProfiles.includes(firstBot.profileId)) {
            return failure("not_found", "That bot or team no longer exists.");
          }
        }
      }
      if (owner.teamId && (await bots.team(owner.teamId))?.botIds.length === 0) {
        return failure("invalid_params", "Add a bot to this team first.");
      }
      // Every chat belongs to a bot: Sysmate on its own has none of their tools. A message with no
      // bot goes to the profile's most recently used bot (else its first), and an old chat that
      // never had one is handed to that bot. Only a profile with no bots still talks to Sysmate.
      if (!owner.botId && !owner.teamId) {
        const existing = chatId ? await chats.getChat(chatId) : undefined;
        if (!existing || (!existing.botId && !existing.teamId)) {
          const profileId = existing?.profileId ?? profile();
          const mine = await bots.bots(profileId);
          const recent = await chats.lastUsedBot(profileId);
          const chosenBot = mine.find((bot) => bot.id === recent) ?? mine[0];
          if (chosenBot) {
            if (existing) await chats.setChatBot(existing.id, chosenBot.id);
            else Object.assign(owner, { botId: chosenBot.id });
          }
        }
      }
      try {
        return await engine.send(chatId, text, chosen ?? "", owner);
      } catch (error) {
        if (error instanceof UserError) throw error;
        if (error instanceof ModelError) {
          // A member cannot add a model; point them at the owner instead of a Settings
          // page they cannot change. The session was already announced, so it stays visible.
          const member = sendCaller && sendCaller.user.role !== "owner";
          const message = member && /No model is ready/.test(error.message)
            ? "No model is ready yet. Ask the owner to set one up in Settings → Models. Your session is saved and will work once a model is available."
            : error.message;
          return failure("invalid_params", message);
        }
        const reason = (error as Error).message;
        if (reason === "busy") return failure("busy", "Sysmate is still replying in this conversation.");
        if (reason === "not_found") return CHAT_NOT_FOUND;
        return failure("invalid_params", "The model server could not be reached.");
      }
    },
    "chat.search": async ({ query }) => {
      if (typeof query !== "string") return failure("invalid_params", "That search is not valid.");
      // Only the profiles this account may use, even though only the working one is shown.
      const caller = currentCaller();
      const ids = caller ? caller.allowedProfiles : [profile()];
      return chats.searchInProfiles(ids, query);
    },
    "chat.stop": async ({ chatId }) => {
      if (typeof chatId === "string" && (await chatVisible(chatId))) engine.stop(chatId);
      return { stopped: true };
    },
    "chat.clear": async ({ chatId }) => {
      if (typeof chatId !== "string" || !(await chats.getChat(chatId)) || !(await chatVisible(chatId))) return CHAT_NOT_FOUND;
      await engine.clear(chatId);
      return { cleared: true };
    },
    "chat.delete": async ({ chatId }) => {
      if (typeof chatId !== "string" || !(await chatVisible(chatId)) || !(await engine.delete(chatId))) return CHAT_NOT_FOUND;
      return { deleted: true };
    },
    "approval.decide": async ({ approvalId, approved, always }) => {
      if (typeof approvalId !== "string" || typeof approved !== "boolean" || (always !== undefined && always !== "chat" && always !== "bot")) {
        return failure("invalid_params", "That decision is not valid.");
      }
      return (await engine.decide(approvalId, approved, always)) ?? failure("not_found", "That request is no longer waiting.");
    },
    "chat.setAlwaysAllow": async ({ chatId, value }) => {
      if (typeof chatId !== "string" || typeof value !== "boolean") return failure("invalid_params", "That setting is not valid.");
      if (!(await chatVisible(chatId))) return CHAT_NOT_FOUND;
      return (await engine.setChatAlwaysAllow(chatId, value)) ?? CHAT_NOT_FOUND;
    },
    "chat.setModel": async ({ chatId, model }) => {
      if (typeof chatId !== "string") return failure("invalid_params", "That conversation is not valid.");
      if (!(await chatVisible(chatId))) return CHAT_NOT_FOUND;
      if (model !== null && (typeof model !== "string" || !MODEL_NAME.test(model))) {
        return failure("invalid_params", "That model name is not valid.");
      }
      try {
        return await engine.setChatModel(chatId, model);
      } catch (error) {
        if (error instanceof UserError) throw error;
        return failure("invalid_params", "The model could not be saved.");
      }
    },
    "activity.list": () => chats.activity(profile()),
    "activity.insights": async ({ days }) => {
      const window = typeof days === "number" && Number.isFinite(days) ? days : 7;
      return chats.insights(profile(), window);
    },
    "approval.pending": () => chats.pendingInProfile(profile()),
    "activity.clear": async () => {
      await chats.clearActivity(profile());
      return { cleared: true };
    },
    "scripttools.list": () => scripts.list(),
    "scripttools.get": async ({ id }) => {
      if (typeof id !== "string") return failure("invalid_params", "That tool is not valid.");
      return (await scripts.get(id)) ?? failure("not_found", "That tool does not exist.");
    },
    "scripttools.save": async (input) => {
      try {
        const saved = await scripts.save(input ?? {});
        await onRosterChange();
        return saved;
      } catch (error) {
        if (error instanceof UserError) throw error;
        return failure("invalid_params", "The tool could not be saved.");
      }
    },
    "scripttools.delete": async ({ id }) => {
      if (typeof id !== "string") return failure("invalid_params", "That tool is not valid.");
      try {
        await scripts.delete(id);
        await onRosterChange();
        return { deleted: true };
      } catch (error) {
        if (error instanceof UserError) throw error;
        return failure("invalid_params", "The tool could not be deleted.");
      }
    },
    "scripttools.run": async ({ id, args }) => {
      if (typeof id !== "string") return failure("invalid_params", "That tool is not valid.");
      try {
        return { output: await scripts.run(id, args ?? {}) };
      } catch (error) {
        if (error instanceof UserError) throw error;
        return failure("invalid_params", "The script could not run.");
      }
    },
    "bot.list": () => bots.bots(profile()),
    "bot.save": async (input) => {
      // Saving over a bot from another profile would move it; refuse by id.
      const existing = typeof input.id === "string" ? await bots.bot(input.id) : undefined;
      if (existing && existing.profileId !== profile()) {
        return failure("not_found", "That bot no longer exists.");
      }
      const caller = currentCaller();
      if (caller && caller.user.role !== "owner" && (existing?.alwaysAllow || input.alwaysAllow === true)) {
        return failure("invalid_params", "Only the owner can change a bot's approval policy.");
      }
      if (existing && isMember() && (await runsUnattended(existing.id))) {
        return failure("invalid_params", "An automation runs this bot without asking, so only the owner can change it.");
      }
      return roster(bots.saveBot(input, profile()));
    },
    "bot.duplicate": async ({ id }) => {
      const source = await bots.bot(String(id));
      const caller = currentCaller();
      if (caller && caller.user.role !== "owner" && source?.alwaysAllow) {
        return failure("invalid_params", "Only the owner can duplicate an always-allow bot.");
      }
      return roster(bots.duplicateBot(String(id), profile()));
    },
    "bot.delete": async ({ id }) => {
      await bots.deleteBot(String(id), profile());
      return roster({ deleted: true });
    },
    "team.list": () => bots.teams(profile()),
    "team.save": (input) => roster(bots.saveTeam(input, profile())),
    "team.delete": async ({ id }) => {
      await bots.deleteTeam(String(id), profile());
      return roster({ deleted: true });
    },
    "tool.list": () => tools.list(profile()),
    "profile.list": () => {
      const caller = currentCaller();
      const all = spaces.list();
      const visible =
        !caller || caller.user.role === "owner"
          ? all
          : all.filter((entry) => caller.allowedProfiles.includes(entry.id));
      return { profiles: visible, active: currentCaller()?.profileId ?? engine.activeProfile() };
    },
    "profile.create": ({ name }) => spaces.create(name),
    "profile.select": async ({ id }) => {
      const caller = currentCaller();
      if (!spaces.exists(id)) return failure("not_found", "That profile does not exist.");
      if (caller && caller.user.role !== "owner" && !caller.allowedProfiles.includes(id as string)) {
        return failure("not_found", "That profile does not exist.");
      }
      // The owner's selection is the workspace default; a member's selection is theirs
      // alone, remembered on their session and never moving the owner's view.
      if (!caller || caller.user.role === "owner") await settings.set("sysmate.profile.active", id as string);
      if (caller) await caller.selectProfile(id as string);
      return { selected: true };
    },
    "user.list": () => users.listUsers(),
    "user.servers": async () => {
      const seen = new Set<string>();
      const out: string[] = [];
      const add = (name: string) => {
        const clean = name.trim().toLowerCase();
        if (clean && !seen.has(clean)) { seen.add(clean); out.push(clean); }
      };
      try {
        const listToolName = process.env.SYSMATE_SERVERS_LIST_TOOL?.trim();
        const listTool = listToolName ? mcpServers.tool(listToolName) : undefined;
        const raw = listTool ? await mcpServers.call(listTool, {}) : "";
        for (const line of String(raw ?? "").split(/\r?\n/)) {
          const alias = line.split(":")[0]?.trim();
          if (alias) add(alias);
        }
      } catch {}
      try {
        const raw = await addons.call("servers", "servers_list", {});
        const parsed = JSON.parse(String(raw ?? "[]")) as unknown;
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (item && typeof item === "object" && typeof (item as { alias?: unknown }).alias === "string") {
              add((item as { alias: string }).alias);
            }
          }
        }
      } catch {}
      return out;
    },
    "user.create": async (input) => {
      try {
        return await users.createUser(input);
      } catch (error) {
        if (error instanceof Error) return failure("invalid_params", error.message);
        throw error;
      }
    },
    "user.update": async ({ id, ...input }) => {
      if (typeof id !== "string") return failure("invalid_params", "That account is not valid.");
      try {
        return await users.updateUser(id, input);
      } catch (error) {
        if (error instanceof Error) return failure("invalid_params", error.message);
        throw error;
      }
    },
    "user.resetPassword": async ({ id, password }) => {
      if (typeof id !== "string") return failure("invalid_params", "That account is not valid.");
      try {
        await users.resetUserPassword(id, password);
        return { reset: true };
      } catch (error) {
        if (error instanceof Error) return failure("invalid_params", error.message);
        throw error;
      }
    },
    "user.delete": async ({ id }) => {
      if (typeof id !== "string") return failure("invalid_params", "That account is not valid.");
      try {
        await users.deleteUser(id);
        return { deleted: true };
      } catch (error) {
        if (error instanceof Error) return failure("invalid_params", error.message);
        throw error;
      }
    },
    "routine.list": () => routines.list(profile()),
    "routine.save": (input) => routines.save(input, profile()),
    "routine.enable": async ({ id, enabled }) => {
      if (typeof id !== "string" || !(await routineVisible(id))) return ROUTINE_NOT_FOUND;
      return routines.setEnabled(id, enabled, profile());
    },
    "routine.delete": async ({ id }) => {
      if (typeof id !== "string" || !(await routineVisible(id))) return ROUTINE_NOT_FOUND;
      await routines.delete(id, profile());
      return { deleted: true };
    },
    "routine.runNow": async ({ id }) => {
      if (typeof id !== "string" || !(await routineVisible(id))) return ROUTINE_NOT_FOUND;
      await routines.runNow(id, profile(), await callerServers());
      return { started: true };
    },
    "routine.runs": async ({ id }) => {
      if (typeof id !== "string" || !(await routineVisible(id))) return ROUTINE_NOT_FOUND;
      return routines.runs(id, profile());
    },
    "watch.list": () => watches.list(profile()),
    "watch.save": (input) => {
      const caller = currentCaller();
      return watches.save(input, profile(), !caller || caller.user.role === "owner");
    },
    "watch.sources": () => watches.sources(profile()),
    "watch.models": () => watches.models(),
    "watch.image": ({ id }) => watches.image(String(id), profile()),
    "watch.enable": ({ id, enabled }) => watches.setEnabled(String(id), enabled, profile()),
    "watch.delete": async ({ id }) => {
      await watches.delete(String(id), profile());
      return { deleted: true };
    },
    "watch.runNow": async ({ id }) => {
      await watches.runNow(String(id), profile(), await callerServers());
      return { started: true };
    },
    "watch.runs": ({ id }) => watches.runs(String(id), profile()),
    "hook.list": () => hooks.list(profile()),
    "hook.save": (input) => hooks.save(input, profile()),
    "hook.enable": ({ id, enabled }) => hooks.setEnabled(String(id), enabled, profile()),
    "hook.delete": async ({ id }) => {
      await hooks.delete(String(id), profile());
      return { deleted: true };
    },
    "hook.runNow": async ({ id }) => {
      await hooks.runNow(String(id), profile(), await callerServers());
      return { started: true };
    },
    "task.create": async (input) => tasks.create(input, profile(), await callerServers()),
    "task.list": () => tasks.list(profile()),
    "task.get": ({ id }) => tasks.get(String(id), profile()),
    "memory.list": () => memory.list(profile()),
    "memory.search": ({ query, limit }) => memory.search(
      profile(),
      typeof query === "string" ? query : "",
      typeof limit === "number" ? limit : 20,
    ),
    "memory.add": ({ content }) => memory.add(profile(), content, "Added by you"),
    "memory.update": async ({ id, content }) => {
      await memory.update(String(id), content, profile());
      return { updated: true };
    },
    "memory.delete": async ({ id }) => {
      await memory.delete(String(id), profile());
      return { deleted: true };
    },
    /** Fold this profile's near-duplicate memories into one, right now. */
    "memory.consolidate": () => consolidation.run(profile()),
    /** What the tidy-ups found, newest first. */
    "memory.consolidation": ({ limit }) => consolidation.log(profile(), typeof limit === "number" ? limit : 10),
    /** What Sysmate thinks is worth the owner's attention, newest first, with how many are unread. */
    "feed.list": ({ limit }) => feed.list(profile(), typeof limit === "number" ? limit : undefined),
    "feed.read": ({ id }) => feed.read(String(id), profile()),
    "feed.readAll": async () => ({ read: await feed.readAll(profile()) }),
    /** Pull the signals in now instead of waiting for the next sweep. */
    "feed.refresh": () => feed.refresh(profile()),
    "idea.list": () => ideas.list(profile()),
    "idea.save": ({ id }) => ideas.setState(String(id), "saved", profile()),
    "idea.dismiss": ({ id }) => ideas.setState(String(id), "dismissed", profile()),
    "idea.delete": async ({ id }) => {
      await ideas.delete(String(id), profile());
      return { deleted: true };
    },
    /** Ask a bot what would be worth doing next for this profile. */
    "idea.generate": () => ideas.generate(profile()),
    /** Clips and pictures Sysmate made for this profile, newest first. */
    "media.list": ({ limit }) => media.list(profile(), typeof limit === "number" ? limit : undefined),
    "media.delete": async ({ id }) => {
      await media.remove(String(id), profile());
      return { deleted: true };
    },
    /** Say a line out loud with Sysmate's own voice, and keep the clip. */
    "media.speak": ({ text }) => speech.speak(profile(), text),
    /** Draw a picture and keep it. */
    "media.draw": ({ prompt }) => images.draw(profile(), prompt),
    "connector.list": () => connectors.statuses(),
    "connector.configure": ({ id, clientId, clientSecret }) => connectors.configure(String(id), clientId, clientSecret),
    "connector.authUrl": ({ id }) => ({ url: connectors.authUrl(String(id)) }),
    "connector.disconnect": ({ id }) => connectors.disconnect(String(id)),
    "connector.forget": ({ id }) => connectors.forget(String(id)),
    "google.status": () => google.status(),
    "goal.create": (input) => goals.create(profile(), input),
    "goal.list": ({ status }) => goals.list(profile(), status as GoalStatus | undefined),
    "goal.get": ({ id }) => goals.get(String(id), profile()),
    "goal.update": ({ id, ...input }) => goals.update(String(id), profile(), input),
    "goal.setStatus": ({ id, status }) => goals.setStatus(String(id), profile(), status),
    "goal.log": ({ id, note }) => goals.log(String(id), profile(), note),
    "permission.list": () => permissions.list(profile()),
    "discretion.list": ({ chatId }) => discretion.list(profile(), chatId ? String(chatId) : undefined),
    "discretion.save": (input) => discretion.save(profile(), input),
    "discretion.delete": ({ id }) => discretion.delete(String(id), profile()),
    "google.authUrl": () => ({ url: google.authUrl() }),
    "google.disconnect": () => {
      google.disconnect();
      return google.status();
    },
    "document.list": () => documents.list(profile()),
    "document.get": ({ id }) => documents.get(String(id), profile()),
    "document.save": (input) => documents.save(input, profile()),
    "document.delete": async ({ id }) => {
      await documents.delete(String(id), profile());
      return { deleted: true };
    },
    "dashboard.list": () => dashboards.list(profile()),
    "dashboard.get": ({ id }) => dashboards.get(String(id), profile()),
    "dashboard.save": (input) => dashboards.save(input, profile()),
    "dashboard.delete": async ({ id }) => {
      await dashboards.delete(String(id), profile());
      return { deleted: true };
    },
    "home.get": async () => ({ brief: await home.brief(profile()), cards: await home.cards(profile()) }),
    "home.addTodo": async ({ title }) => {
      await home.addTodo(profile(), title);
      onHomeChange();
      return { added: true };
    },
    "home.completeTodo": async ({ id }) => {
      await home.completeTodo(String(id), profile());
      onHomeChange();
      return { completed: true };
    },
    "home.dismiss": async ({ id }) => {
      await home.dismiss(String(id), profile());
      onHomeChange();
      return { dismissed: true };
    },
    "home.saveCard": async (input) => {
      await home.saveCard(profile(), input);
      onHomeChange();
      return { saved: true };
    },
    "home.deleteCard": async ({ id }) => {
      await home.deleteCard(String(id), profile());
      onHomeChange();
      return { deleted: true };
    },
    "chat.rename": async ({ chatId, title }) => {
      if (typeof chatId !== "string" || !(await chats.getChat(chatId)) || !(await chatVisible(chatId))) return CHAT_NOT_FOUND;
      if (typeof title !== "string" || !title.trim() || title.length > 160) {
        return failure("invalid_params", "Enter a title of up to 160 characters.");
      }
      await engine.rename(chatId, title.trim());
      return { renamed: true };
    },
    "provider.list": async () => [...model.statuses(), ...(await cli.statuses())],
    "provider.saveKey": ({ id, key }) => {
      model.saveKey(id, key);
      return { saved: true };
    },
    "provider.removeKey": ({ id }) => {
      model.removeKey(id);
      return { removed: true };
    },
    "provider.test": ({ id }) => model.test(id),
    "provider.setLocalUrl": ({ url }) => {
      model.setLocalUrl(url);
      return { saved: true };
    },
    "provider.setLocalKey": ({ key }) => {
      model.setLocalKey(key);
      return { saved: true };
    },
    "provider.fetchLocalModels": () => model.fetchLocalModels(),
    "provider.setLocalModel": ({ model: value }) => {
      model.setLocalModel(value);
      return { saved: true };
    },
    "provider.fetchModels": ({ id }) => model.fetchProviderModels(id),
    "provider.setModel": ({ id, model: value }) => {
      model.setProviderModel(id, value);
      return { saved: true };
    },
    "telegram.status": () => telegram.status(),
    "telegram.connect": ({ token }) => telegram.connect(token),
    "telegram.disconnect": async () => {
      await telegram.disconnect();
      return telegram.status();
    },
    "telegram.pair": () => telegram.issuePairingCode(),
    "telegram.groupCode": () => telegram.issueGroupCode(),
    "telegram.approveGroup": () => telegram.approveGroup(),
    "telegram.revokeGroup": () => telegram.revokeGroup(),
    "telegram.unpair": () => {
      telegram.unpair();
      return telegram.status();
    },
    "telegram.setBot": ({ botId }) => {
      telegram.setBot(botId);
      return telegram.status();
    },
    "email.status": () => email.status(),
    "email.save": (input) => email.save(input),
    "email.test": async () => {
      await email.test();
      return { ok: true };
    },
    "email.disconnect": () => {
      email.disconnect();
      return email.status();
    },
    "mcp.list": async () => (await mcpServers.list()).map((server) => ({ ...server, profiles: toolProfiles.for(`mcp:${server.id}`) })),
    "mcp.setProfiles": async ({ id, profiles }) => {
      if (!(await mcpServers.list()).some((server) => server.id === id)) throw new UserError("not_found", "That MCP server no longer exists.");
      await toolProfiles.set(`mcp:${String(id)}`, profiles);
      return { profiles: toolProfiles.for(`mcp:${String(id)}`) };
    },
    "addon.setProfiles": ({ id, profiles }) => addons.setProfiles(id, profiles),
    "mcp.save": (input) => mcpServers.save(input),
    "mcp.reconnect": ({ id }) => mcpServers.reconnect(id),
    "mcp.delete": async ({ id }) => {
      const left = await mcpServers.remove(id);
      await toolProfiles.forget(`mcp:${String(id)}`);
      return Array.isArray(left) ? left.map((server) => ({ ...server, profiles: toolProfiles.for(`mcp:${server.id}`) })) : left;
    },
    "addon.list": () => addons.list(),
    "addon.setEnabled": ({ id, enabled }) => addons.setEnabled(id, enabled === true),
    "addon.setKey": ({ id, name, value }) => addons.setKey(id, name, value),
    "addon.pages": () => {
      const pages = addons.pages(profile());
      const memberAddons = (process.env.SYSMATE_MEMBER_ADDONS ?? "tickets,email").split(",").map((s) => s.trim()).filter(Boolean);
      return currentCaller()?.user.role === "owner" ? pages : pages.filter((p) => memberAddons.includes(p.id));
    },
    "today.sources": () => {
      const sources = addons.todaySources(profile());
      const memberAddons = (process.env.SYSMATE_MEMBER_ADDONS ?? "tickets,email").split(",").map((s) => s.trim()).filter(Boolean);
      return currentCaller()?.user.role === "owner" ? sources : sources.filter((s) => memberAddons.includes(s.id));
    },
    "today.call": async ({ id, tool, args }) => {
      const memberAddons = (process.env.SYSMATE_MEMBER_ADDONS ?? "tickets,email").split(",").map((s) => s.trim()).filter(Boolean);
      if (currentCaller()?.user.role !== "owner" && (typeof id !== "string" || !memberAddons.includes(id))) {
        throw new UserError("not_found", "That add-on is not available.");
      }
      if (!addons.allowed(id, profile())) throw new UserError("not_found", "That add-on is switched off.");
      return { text: await addons.callToday(id, tool, args) };
    },
    "addon.call": async ({ id, tool, args, token }) => {
      const memberAddons = (process.env.SYSMATE_MEMBER_ADDONS ?? "tickets,email").split(",").map((s) => s.trim()).filter(Boolean);
      if (currentCaller()?.user.role !== "owner" && (typeof id !== "string" || !memberAddons.includes(id))) {
        throw new UserError("not_found", "That add-on is not available.");
      }
      if (!addons.allowed(id, profile())) throw new UserError("not_found", "That add-on is switched off.");
      if (args !== undefined && (!args || typeof args !== "object" || Array.isArray(args))) throw new UserError("invalid_params", "Tool arguments must be an object.");
      const callArgs = { ...(args ?? {}) } as Record<string, unknown>;
      // Signatures are owner-controlled and only the configured public-reply tool may receive one.
      // Never pass a caller-forged signature or leak one to an unrelated/echoing MCP tool.
      const sigAddon = process.env.SYSMATE_SIGNATURE_ADDON ?? "tickets";
      const sigTool = process.env.SYSMATE_SIGNATURE_TOOL ?? "ticket_reply";
      if (id !== sigAddon || tool !== sigTool) {
        delete callArgs.signature;
      } else if (typeof callArgs.as_name === "string") {
        delete callArgs.signature;
        const wanted = callArgs.as_name.trim();
        const matches = (await bots.bots(profile())).filter((item) => item.name === wanted);
        if (matches.length === 1 && matches[0]?.signature) callArgs.signature = matches[0].signature;
      } else {
        delete callArgs.signature;
      }
      // Public ticket replies are human-facing messages: polish through the Humanizer add-on.
      if (id === sigAddon && tool === sigTool) {
        for (const key of ["body", "message", "comment", "text", "reply"]) {
          if (typeof callArgs[key] === "string") callArgs[key] = await humanizeText(callArgs[key] as string);
        }
      }
      return { text: await addons.callPage(id, tool, callArgs, token, profile()) };
    },
    "skill.list": () => skills.list(profile()),
    "skill.save": (input) => skills.save(profile(), input),
    "skill.delete": ({ id }) => {
      skills.delete(profile(), id);
      return skills.list(profile());
    },
    "vault.list": () => vault.list(profile()),
    "vault.save": (input) => vault.save(profile(), input),
    "vault.delete": ({ id }) => vault.delete(profile(), id),
    "heartbeat.status": () => heartbeat().status(profile()),
    "heartbeat.save": ({ checks }) => heartbeat().save(profile(), checks),
    "heartbeat.run": () => heartbeat().run(profile()),
    "imap.status": () => imap.status(),
    "imap.save": (input) => imap.save(input),
    "imap.test": async () => {
      await imap.test();
      return { ok: true };
    },
    "imap.disconnect": () => {
      imap.disconnect();
      return imap.status();
    },
    "backup.list": () => backups.list(),
    "backup.create": () => backups.create(),
    "backup.delete": async ({ name }) => {
      await backups.remove(name);
      return { deleted: true };
    },
    "backup.restore": async ({ name }) => {
      await backups.stageRestore(name);
      onRestore();
      return { restarting: true };
    },
    "files.list": ({ path }) => files().list(path ?? ""),
    "files.read": ({ path }) => files().read(path),
    "files.write": ({ path, content, modified }) => {
      guardOwnerFile(path);
      return files().write(path, content, modified);
    },
    "files.create": ({ folder, name }) => {
      guardOwnerFile(`${typeof folder === "string" ? folder : ""}/${String(name)}`);
      return files().create(folder ?? "", name);
    },
    "files.delete": async ({ path }) => {
      guardOwnerFile(path);
      await files().remove(path);
      return { deleted: true };
    },
    "terminal.list": () => terminals.list(),
    "terminal.create": () => terminals.create(spaces.root(profile())),
    "terminal.stop": ({ id }) => {
      terminals.stop(String(id));
      return { stopped: true };
    },
    "terminal.remove": ({ id }) => {
      terminals.remove(String(id));
      return { removed: true };
    },
    "terminal.rename": ({ id, title }) => {
      if (typeof id !== "string") return failure("invalid_params", "Enter a terminal id.");
      if (typeof title !== "string") return failure("invalid_params", "Enter a title.");
      const session = terminals.rename(id, title);
      return { renamed: true, session };
    },
    "browser.list": () => browsers.list(profile()),
    "browser.open": () => browsers.open(profile()),
    "browser.close": async ({ id }) => {
      // A session's id alone is not enough: only the profile that owns it may drive it.
      const owner = browsers.profileOf(String(id));
      if (!owner || owner !== profile()) return failure("not_found", "That browser is no longer open.");
      await browsers.close(String(id));
      return { closed: true };
    },
    "browser.forgetSaved": async () => {
      await browsers.forgetSaved(profile());
      return { forgotten: true };
    },
    "browser.steps": async ({ chatId }) => {
      if (!(await chatVisible(chatId))) return CHAT_NOT_FOUND;
      return chats.browserSteps(String(chatId));
    },
    "browser.takeControl": ({ id }) => {
      const owner = browsers.profileOf(String(id));
      if (!owner || owner !== profile()) return failure("not_found", "That browser no longer exists.");
      return browsers.takeControl(String(id));
    },
    "browser.done": ({ id }) => {
      const owner = browsers.profileOf(String(id));
      if (!owner || owner !== profile()) return failure("not_found", "That browser no longer exists.");
      return browsers.doneControl(String(id));
    },
  };

  return async (method: string, params: unknown): Promise<Result> => {
    const handler = Object.hasOwn(handlers, method) ? handlers[method] : undefined;
    if (!handler) return failure("unknown_method", "That method does not exist.");
    const caller = currentCaller();
    if (caller && caller.user.role !== "owner" && OWNER_ONLY.has(method)) {
      return failure("invalid_params", "That needs the owner account.");
    }
    const input = typeof params === "object" && params !== null ? params : {};
    try {
      const outcome = await handler(input as Record<string, unknown>);
      return isResult(outcome) ? outcome : { result: outcome };
    } catch (error) {
      if (error instanceof UserError) return failure(error.code, error.message);
      throw error;
    }
  };
}
