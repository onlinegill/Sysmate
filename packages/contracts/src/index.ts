export const CSRF_HEADER = "x-sysmate-csrf";
/** Names the profile a tab is showing, so each tab works in its own profile. */
export const PROFILE_HEADER = "x-sysmate-profile";

import type { QuickRecipe } from "./needle.js";

export * from "./templates.js";
export * from "./scenarios.js";
export * from "./needle.js";

export type RpcRequest = { id?: string | number; method: string; params?: unknown };
export type RpcError = { code: RpcErrorCode; message: string };
export type RpcResponse<T = unknown> =
  | { id?: string | number; result: T }
  | { id?: string | number; error: RpcError };
export type RpcErrorCode =
  | "unknown_method"
  | "invalid_params"
  | "unknown_setting"
  | "not_found"
  | "busy"
  | "conflict"
  | "limit"
  | "unavailable"
  | "backup_restored";

/** Who is signed in. The owner's `profiles` is empty: the owner may use every profile. */
export type SessionUser = {
  username: string;
  displayName: string;
  role: "owner" | "member";
  profiles: string[];
};

export type SessionInfo = { signedIn: boolean; csrfToken?: string; user?: SessionUser };

/** One sign-in account, as the owner sees it in Settings → Users. */
export type UserSummary = {
  id: string;
  username: string;
  displayName: string;
  role: "owner" | "member";
  profiles: string[];
  servers?: string[];
  disabled: boolean;
  createdAt: number;
  email?: string;
};

type SettingDefinition<T> = { default: T; validate: (value: unknown) => value is T };

const oneOf = <T extends string>(...values: T[]) => ({
  default: values[0] as T,
  validate: (value: unknown): value is T => values.includes(value as T),
});

/** Add a setting here and the server stores and validates it. */
export const THEME_IDS = ["dark", "light", "graphite", "daylight", "midnight", "aurora", "rose", "paper", "dispatch", "orchard", "coast", "sage", "lilac", "studio"] as const;
export type ThemeId = (typeof THEME_IDS)[number];

/** Built-in background treatments for the workspace, keyed by setting value. */
export const BACKGROUND_IDS = ["plain", "aurora", "dusk", "mint", "peach", "indigo", "speckle"] as const;
export type BackgroundId = (typeof BACKGROUND_IDS)[number];

const toggle = (initial: "on" | "off") => ({
  default: initial,
  validate: (value: unknown): value is string => value === "on" || value === "off",
});

const freeText = (maximum: number) => ({
  default: "",
  validate: (value: unknown): value is string => typeof value === "string" && value.length <= maximum,
});

/** A JSON array of short strings, stored in one setting. */
const jsonList = (maximum: number) => ({
  default: "[]",
  validate: (value: unknown): value is string => {
    if (typeof value !== "string" || value.length > maximum) return false;
    try {
      const parsed = JSON.parse(value) as unknown;
      return Array.isArray(parsed) && parsed.every((item) => typeof item === "string" && item.length <= 64);
    } catch {
      return false;
    }
  },
});

/** Which profiles each add-on or MCP server may be used in: {"addon:tickets": ["work"]}. */
const profileMap = (maximum: number) => ({
  default: "{}",
  validate: (value: unknown): value is string => {
    if (typeof value !== "string" || value.length > maximum) return false;
    try {
      const parsed = JSON.parse(value) as unknown;
      return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
        && Object.values(parsed).every((ids) => Array.isArray(ids) && ids.every((id) => typeof id === "string" && id.length <= 64));
    } catch {
      return false;
    }
  },
});

export const settingDefinitions = {
  "sysmate.appearance.theme": {
    default: "daylight",
    validate: (value): value is ThemeId => THEME_IDS.includes(value as ThemeId),
  },
  /** Which built-in background wash the workspace sits on. "plain" is a solid colour. */
  "sysmate.appearance.background": {
    default: "plain",
    validate: (value): value is BackgroundId => BACKGROUND_IDS.includes(value as BackgroundId),
  },
  "sysmate.timeZone": freeText(64),
  "sysmate.appearance.fontScale": oneOf("default", "small", "large"),
  "sysmate.agents.namingMode": oneOf("sysmate", "custom"),
  "sysmate.agents.customNames": freeText(2000),
  "sysmate.agents.defaultView": oneOf("chat", "terminal"),
  "sysmate.agents.permission": oneOf("ask", "readOnly"),
  "sysmate.agents.permission.claude": oneOf("ask", "readOnly"),
  "sysmate.agents.permission.codex": oneOf("ask", "readOnly"),
  "sysmate.voice.input": toggle("off"),
  "sysmate.voice.replies": toggle("off"),
  "sysmate.voice.name": freeText(200),
  /** Sysmate's own voice, made on the server, so clips exist outside this browser. */
  "sysmate.voice.engine": toggle("off"),
  "sysmate.voice.model": freeText(80),
  "sysmate.voice.speech": freeText(80),
  /** Sysmate can draw pictures with the same model server. */
  "sysmate.images.enabled": toggle("off"),
  /** The owner's own search box (SearXNG) behind web_search, as a web address. */
  "sysmate.search.url": {
    default: "",
    validate: (value): value is string =>
      typeof value === "string" && value.length <= 2048 && (value === "" || /^https?:\/\/[^\s/]+/i.test(value)),
  },
  "sysmate.images.model": freeText(80),
  /** A vision-capable model on the owner's own server, so bots can look at a page. Blank uses the default model. */
  "sysmate.vision.model": freeText(80),
  /** Model used by Write reply / Fix grammar / More formal / Shorter in Tickets and Email (fast, no tools). */
  "sysmate.draft.model": freeText(80),
  "sysmate.notifications.enabled": toggle("on"),
  "sysmate.notifications.bots": toggle("on"),
  "sysmate.notifications.sessions": toggle("on"),
  "sysmate.notifications.sound": toggle("off"),
  "sysmate.summarizer.titles": toggle("off"),
  "sysmate.telegram.approvals": toggle("off"),
  "sysmate.profile.active": freeText(64),
  "sysmate.memory.recall": toggle("on"),
  /** Sysmate tidies each profile's memory once a day unless this is switched off. */
  "sysmate.memory.consolidation": toggle("on"),
  /** Sysmate reads its own finished work and posts what is worth a look, unless this is switched off. */
  "sysmate.feed.enabled": toggle("on"),
  "sysmate.heartbeat.enabled": toggle("off"),
  "sysmate.heartbeat.minutes": oneOf("60", "15", "30", "240", "1440"),
  "sysmate.browser.agentApproval": oneOf("ask", "auto"),
  /** Add-on ids the owner switched on, as a JSON array. */
  "sysmate.addons.enabled": jsonList(4000),
  "sysmate.tools.profiles": profileMap(40_000),
  /** Whether the owner has seen the first sign-in welcome. */
  "sysmate.welcome.seen": toggle("off"),
} satisfies Record<string, SettingDefinition<string>>;

export type SettingKey = keyof typeof settingDefinitions;
export type Settings = Record<SettingKey, string>;

export const isSettingKey = (key: string): key is SettingKey =>
  Object.hasOwn(settingDefinitions, key);

export type Chat = {
  id: string;
  title: string;
  model: string | null;
  botId: string | null;
  teamId: string | null;
  profileId: string;
  /** The project folder this chat works in, if any. */
  folder: string | null;
  /** File changes in the folder skip approval. Commands and deletes always ask. */
  autoEdit: boolean;
  /** Tool calls in this chat run without asking. */
  alwaysAllow: boolean;
  /** Started by an automation, not by someone typing. */
  automated: boolean;
  createdAt: number;
  updatedAt: number;
  running: boolean;
};

/** One chat whose title or message text matched a search. */
export type ChatSearchMatch = {
  chatId: string;
  title: string;
  snippet: string;
  /** The newest matching message, for "where did I say that" ordering. */
  at: number;
};

export type MessageStatus = "complete" | "streaming" | "stopped" | "interrupted" | "error";

export type ToolCall = { id: string; name: string; arguments: string };

export type Message = {
  id: string;
  chatId: string;
  role: "user" | "assistant" | "tool";
  content: string;
  status: MessageStatus;
  error: string | null;
  model: string | null;
  /** The bot that wrote this, kept even if the bot is later deleted. */
  author: string | null;
  toolCalls: ToolCall[];
  toolCallId: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  durationMs: number | null;
  createdAt: number;
};

/** "auto" means no person was asked, because an always-allow covered the call. */
export type ApprovalStatus = "pending" | "approved" | "denied" | "expired" | "auto";

export type Approval = {
  id: string;
  chatId: string;
  toolCallId: string;
  tool: string;
  /** The bot that made the call, so the card can offer to always allow that bot. */
  botId: string | null;
  summary: string;
  detail: string;
  status: ApprovalStatus;
  createdAt: number;
};

export type ChatDetail = { chat: Chat; messages: Message[]; approvals: Approval[] };

/** A request still waiting for a yes, from any chat in the profile, for the Today board. */
export type PendingApproval = Approval & { chatTitle: string };

export type ActivityEntry = {
  id: string;
  kind: "reply" | "approval";
  label: string;
  chatId: string;
  chatTitle: string;
  at: number;
};

export type ModelList = { models: string[]; defaultModel: string | null; error?: string };

/** Which models an add-on page would actually use, so it can show that on screen. */
export type ModelContext = {
  draft: { model: string | null; local: boolean; source: string };
  default: { model: string | null; local: boolean };
  bots: { id: string; name: string; model: string | null; local: boolean }[];
};

/** One profile's window into what Sysmate has done, for `/insights`. */
export type InsightsSummary = {
  days: number;
  replies: number;
  chatsActive: number;
  tokensIn: number;
  tokensOut: number;
  approvalsAsked: number;
  approvalsApproved: number;
  approvalsDenied: number;
  approvalsAuto: number;
  approvalsPending: number;
};

export type ServerEvent =
  | { type: "chat.updated"; chat: Chat }
  | { type: "chat.removed"; chatId: string }
  | { type: "chat.cleared"; chatId: string }
  | { type: "message.updated"; message: Message }
  | { type: "message.delta"; chatId: string; messageId: string; text: string }
  | { type: "approval.updated"; approval: Approval }
  | { type: "browser.step"; step: BrowserStep }
  | { type: "bots.updated"; bots: Bot[]; teams: Team[] }
  | { type: "routines.updated" }
  | { type: "watches.updated" }
  | { type: "hooks.updated" }
  /** A profile's memory was tidied, so a memory list needs reloading. */
  | { type: "memories.updated" }
  | { type: "home.updated" }
  | { type: "terminal.updated"; sessions: TerminalSession[] }
  | { type: "browser.updated"; sessions: BrowserSession[] }
  /** A background task ended. Listened to by hooks, not by the browser. */
  | { type: "task.finished"; task: TaskInfo; profileId: string }
  /** An automation run ended. Listened to by hooks, not by the browser. */
  | { type: "routine.finished"; run: RoutineRun; name: string; profileId: string }
  /** Sysmate found something in its own finished work that the owner should see. */
  | { type: "feed.updated" }
  /** Sysmate's suggested ideas changed. */
  | { type: "ideas.updated" }
  /** Sysmate made an audio clip or a picture, so the Media page needs reloading. */
  | { type: "media.created" };

export const MAX_MESSAGE_LENGTH = 16_000;

export type FileEntry = {
  name: string;
  path: string;
  type: "file" | "folder" | "link";
  size: number;
  modified: number;
};
export type FolderListing = { path: string; entries: FileEntry[] };
export type FileContent = { path: string; content: string; modified: number };
export const MAX_FILE_BYTES = 2 * 1024 * 1024;

export type TerminalSession = {
  id: string;
  title: string;
  running: boolean;
  exitCode: number | null;
  createdAt: number;
};

/** Server to browser, on `/v1/terminal?id=`. */
export type TerminalOutput = { type: "output"; data: string } | { type: "exit"; code: number };
/** Browser to server, on `/v1/terminal?id=`. */
export type TerminalInput =
  | { type: "input"; data: string }
  | { type: "resize"; cols: number; rows: number };

export type BrowserTab = { id: string; title: string; url: string };
export type BrowserSession = { id: string; title: string; url: string; createdAt: number; ownerControl?: boolean; profileId: string };
/** One thing a bot did in the browser, with what the page looked like afterwards. */
export type BrowserStep = {
  toolCallId: string;
  chatId: string;
  tool: string;
  url: string;
  title: string;
  /** A JPEG as base64, or null when the page could not be captured. */
  image: string | null;
  ok: boolean;
  createdAt: number;
};
export type BrowserState = {
  url: string;
  title: string;
  isLoading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  tabs: BrowserTab[];
  activeTabId: string;
};

/** Server to browser, on `/v1/browser?id=`. */
export type BrowserOutput =
  | { type: "frame"; data: string; width: number; height: number }
  | ({ type: "state" } & BrowserState)
  | { type: "clipboard"; text: string }
  | { type: "error"; message: string };

/** Browser to server, on `/v1/browser?id=`. */
export type BrowserInput =
  | { type: "navigate"; url: string }
  | { type: "back" | "forward" | "reload" | "stop" | "newTab" }
  | { type: "activateTab" | "closeTab"; tabId: string }
  | { type: "mouse"; x: number; y: number; button: "left" | "right" | "middle"; clicks?: number; pressed?: boolean }
  | { type: "wheel"; x: number; y: number; deltaX: number; deltaY: number }
  | { type: "key"; key: string; pressed: boolean }
  | { type: "text"; text: string }
  | { type: "shortcut"; key: string; modifiers: ("Control" | "Alt" | "Shift")[] }
  | { type: "copy" }
  | { type: "resize"; width: number; height: number };

export type Bot = {
  id: string;
  profileId: string;
  name: string;
  jobTitle: string;
  /** Signature appended to public replies this bot signs. Empty uses the bot's name alone. */
  signature: string;
  instructions: string;
  /** Null uses the model chosen in the chat. */
  model: string | null;
  tools: string[];
  /** Every tool call this bot makes runs without asking, in any chat or automation. */
  alwaysAllow: boolean;
  /** The bot's avatar icon and accent color (identifiers, not raw display values). */
  icon: string;
  color: string;
  createdAt: number;
  updatedAt: number;
};

export type Team = {
  id: string;
  name: string;
  description: string;
  botIds: string[];
  createdAt: number;
  updatedAt: number;
};

export type ToolInfo = { name: string; title: string; description: string; needsApproval: boolean; group?: string };
export type McpServerInfo = {
  id: string; name: string; transport: "http" | "stdio"; url: string | null; command: string | null; args: string[];
  enabled: boolean; hasSecret: boolean; status: "connected" | "failed" | "off"; error: string | null; tools: string[];
  /** The profiles whose bots may use it. Filled in by mcp.list. */
  profiles?: string[];
};
export type McpServerInput = Partial<Pick<McpServerInfo, "id" | "name" | "transport" | "url" | "command" | "args" | "enabled">> & { secret?: string };

/** An add-on folder the server found on disk, and what switching it on does. */
/**
 * An add-on that feeds the Today board. Its manifest names one of its own read-only tools
 * ("today"), which answers with a TodayFeed as JSON.
 */
export type TodaySource = { id: string; title: string; tool: string; page: boolean };
export type TodayLane = "urgent" | "reply";
export type TodayItem = {
  lane: TodayLane;
  title: string;
  /** Who or what it is about: a client, a sender. */
  meta?: string;
  /** When it started waiting, in ms since the epoch, for the age shown on the card. */
  at?: number;
  /** What to tell a bot when the owner hands this item over. */
  ask?: string;
  /** The hand-over button's label, such as "Draft reply". Defaults to "Hand to <bot>". */
  action?: string;
  /** The add-on's own name for the item (a ticket id, a message); Open hands it to its page. */
  ref?: string;
};
export type TodayStatus = { name: string; state: "ok" | "warn" | "bad" | "unknown"; text: string };
export type TodayFeed = { items: TodayItem[]; status: TodayStatus[] };

export type AddonInfo = {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  /** The profiles its page, tools and skill are available in. */
  profiles: string[];
  /** What switching this on adds, for example "MCP server: Clock" or "Skill: clock". */
  provides: string[];
  /** A page the add-on shows inside Sysmate, when it ships one. */
  page?: { title: string };
  /** Keys the add-on asks for (an API key, say), and whether each is saved. Never the values. */
  keys?: { name: string; label: string; hint?: string; set: boolean }[];
};

/** A message between an add-on page (a sandboxed frame) and Sysmate. Every one carries `sysmate: 1`. */
export type AddonPageRequest =
  | { sysmate: 1; id: number; type: "call"; tool: string; args?: Record<string, unknown>; token?: string }
  | { sysmate: 1; id: number; type: "bots" }
  | { sysmate: 1; id: number; type: "ask"; botId: string; text: string; open?: boolean }
  | { sysmate: 1; id: number; type: "draft"; text: string; system?: string; botId?: string }
  | { sysmate: 1; id: number; type: "models"; botId?: string }
  | { sysmate: 1; id: number; type: "open"; chatId: string }
  | { sysmate: 1; id: number; type: "chat.get"; chatId: string }
  | { sysmate: 1; id: number; type: "chat.send"; text: string; chatId?: string; botId?: string }
  /** The item Sysmate was asked to open in this page (`#/addon/<id>/<ref>`), or null. */
  | { sysmate: 1; id: number; type: "item" }
  /** This add-on's declared credential keys (metadata and saved flag only, never values). */
  | { sysmate: 1; id: number; type: "addon.keys" }
  /** Saves, replaces, or removes (empty value) one of this add-on's declared credential keys. */
  | { sysmate: 1; id: number; type: "addon.setKey"; name: string; value: string };
export type AddonPageReply =
  | { sysmate: 1; id: number; ok: true; result: unknown }
  | { sysmate: 1; id: number; ok: false; error: string }
  | { sysmate: 1; type: "theme"; dark: boolean; vars?: Record<string, string> }
  /** Sent when the page loads with an item to open, and again when the link changes. */
  | { sysmate: 1; type: "item"; ref: string };

/** A background task runs a bot on a prompt with nobody watching the chat. */
export type TaskStatus = "running" | "done" | "failed";

export type TaskInfo = {
  id: string;
  botId: string;
  botName: string;
  prompt: string;
  /** The chat the task was asked from, when there was one. The result is posted back there. */
  chatId: string | null;
  /** The chat the task ran in, so its messages, tools and approvals are on record. */
  runChatId: string | null;
  status: TaskStatus;
  /** What the bot ended with, once the task is done. */
  result: string | null;
  /** Why the task stopped early, when it failed. */
  error: string | null;
  createdAt: number;
  finishedAt: number | null;
};

export const MAX_INSTRUCTIONS_LENGTH = 16_000;
export const MAX_TEAM_MEMBERS = 8;

export type ProviderStatus = {
  id: string;
  label: string;
  kind: "local" | "api" | "cli";
  /** A key is saved, or a CLI is signed in. Null when that cannot be determined. */
  ready: boolean | null;
  baseUrl?: string;
  installed?: boolean;
  signInCommand?: string;
  /** True when the local endpoint has an API key saved. */
  hasKey?: boolean;
  /** The local model chosen via Fetch models, if any. */
  model?: string;
};

export type TelegramStatus = {
  connected: boolean;
  username: string | null;
  paired: boolean;
  pairingCode: string | null;
  botId: string | null;
  groupCode: string | null;
  group: { id: number; senderId: number } | null;
  pendingGroup: { id: number; senderId: number } | null;
  error: string | null;
};

export type Skill = { id: string; name: string; description: string; body: string };
export type SavedLogin = { id: string; origin: string; username: string; hasTotp?: boolean };
export type HeartbeatRun = { id: string; ok: boolean; summary: string; chatId: string | null; createdAt: number };
export type HeartbeatStatus = { checks: string; running: boolean; runs: HeartbeatRun[] };
export type ImapStatus = { configured: boolean; host: string; port: number; username: string; allowedBots?: string[] };

export type EmailStatus = {
  configured: boolean;
  host: string;
  port: number;
  implicitTls: boolean;
  username: string;
  from: string;
};

export type BackupInfo = { name: string; size: number; createdAt: number };

export const PERSONAL_PROFILE = "personal";
export type Profile = { id: string; name: string; createdAt: number };

export type RoutineDelivery = "chat" | "brief";
/** A routine either repeats on a cron schedule or fires once at a set time. */
export type RoutineScheduleKind = "cron" | "once";
export type Routine = {
  id: string;
  name: string;
  instruction: string;
  cron: string;
  timeZone: string;
  scheduleKind: RoutineScheduleKind;
  /** For a one-time routine: the moment it fires, in milliseconds since the epoch. */
  runAt: number | null;
  enabled: boolean;
  botId: string | null;
  model: string | null;
  delivery: RoutineDelivery;
  /** The bot's tools run without asking when this automation runs. */
  runWithoutAsking: boolean;
  /** Run after this routine finishes, in place of a schedule. */
  runAfter: string | null;
  nextRun: number | null;
  lastRun: number | null;
  runCount: number;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
};

export type RoutineRunStatus = "running" | "completed" | "failed" | "skipped" | "interrupted";
export type RoutineRun = {
  id: string;
  routineId: string;
  status: RoutineRunStatus;
  trigger: "schedule" | "manual" | "missed" | "chain";
  chatId: string | null;
  summary: string | null;
  startedAt: number;
  finishedAt: number | null;
};

/** What one check of a watch ended with. "unchanged" means Sysmate saw the same thing and asked nothing. */
export type WatchRunOutcome = "checked" | "unchanged" | "fired" | "skipped" | "failed" | "stopped";
/**
 * Where a watch looks. "bot": the bot finds out itself, with its tools, in a chat of its own.
 * "page": Sysmate reads a web page. "tool": Sysmate runs one add-on tool with fixed inputs (owner only).
 */
export type WatchSourceKind = "bot" | "page" | "tool";
export type WatchSource = {
  kind: WatchSourceKind;
  /** The page address, or the tool's name. Empty for "bot". */
  target: string;
  /** The tool's fixed inputs. */
  args: Record<string, unknown>;
  /** Also look at a picture of the page. Needs a model that can see. */
  picture: boolean;
  /** Open the page with this profile's saved browser sign-ins. */
  signedIn: boolean;
};
/** Act when the answer turns YES, or when it turns NO (for "tell me when this finishes"). */
export type WatchFireWhen = "yes" | "no";
/** One line of a watch's notebook: what a check saw. */
export type WatchNote = { at: number; yes: boolean; note: string };
/** A tool a watch can read from. */
export type WatchSourceTool = { name: string; title: string; server: string; readOnly: boolean; alwaysAsk: boolean; schema: Record<string, unknown> };
/** A watch asks a bot the same question every so often and acts when the answer turns true. */
export type Watch = {
  id: string;
  name: string;
  botId: string | null;
  model: string | null;
  /** The question asked every check. The watch acts when the bot answers YES. */
  condition: string;
  /** What to tell the bot to do once the condition is true. Empty when an alert is enough. */
  action: string;
  source: WatchSource;
  fireWhen: WatchFireWhen;
  /** The model on the owner's own server that answers quick checks. Null uses the default model. */
  checkModel: string | null;
  /** Send an alert, with the picture when there is one, to the paired Telegram chat. */
  notifyTelegram: boolean;
  /** The last few things the watch saw, oldest first. Shown to the model so it can compare. */
  notebook: WatchNote[];
  /** The answer at the last check, or null before the first. */
  lastAnswer: boolean | null;
  intervalMinutes: number;
  /** How many checks it is allowed before it gives up. */
  maxChecks: number;
  /** The moment it stops checking, when there is one. */
  expiresAt: number | null;
  /** Switch itself off after it fires. */
  stopOnFire: boolean;
  /** The bot's tools run without asking when this watch runs. */
  runWithoutAsking: boolean;
  /** Checks in a row that must agree before it fires. 1 acts on a single answer. */
  confirmations: number;
  /** How a quick check reads the observation. "model" asks a model, as Sysmate always has. */
  quickRecipe: QuickRecipe;
  enabled: boolean;
  nextRun: number | null;
  lastRun: number | null;
  runCount: number;
  firedCount: number;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
};

/** Why a watch check did what it did, kept so a run can be understood later. */
export type WatchRunDetail = {
  /** "unchanged", "confirming", "turned", "already fired", "failed", … */
  reason: string;
  /** Which path decided this check. */
  via?: "extraction" | "model";
  /** The model that answered the quick check, when one was asked. */
  model?: string;
  /** The condition, shortened, for debugging a run later. */
  question?: string;
  /** How many agreeing checks were needed and how many had been seen. */
  confirmations?: { needed: number; seen: number };
  /** Short prefix of the observation fingerprint, so two runs can be compared. */
  observation?: string;
};

export type WatchRun = {
  id: string;
  watchId: string;
  outcome: WatchRunOutcome;
  summary: string | null;
  chatId: string | null;
  /** A picture of what the watch saw when it fired. Fetched with watch.image. */
  hasImage: boolean;
  /** Structured context for this check. Null for runs recorded before this existed. */
  detail: WatchRunDetail | null;
  createdAt: number;
};

/** The Sysmate events a hook can listen to. */
export type HookEvent = "task.completed" | "routine.finished" | "chat.message";
/** A hook runs a bot prompt when something inside Sysmate happens. */
export type Hook = {
  id: string;
  name: string;
  event: HookEvent;
  botId: string | null;
  model: string | null;
  prompt: string;
  /** For a new-message hook: the chat to watch. */
  chatId: string | null;
  /** The bot's tools run without asking when the hook fires. */
  runWithoutAsking: boolean;
  enabled: boolean;
  fireCount: number;
  lastFiredAt: number | null;
  /** The chat the last firing ran in, so its work is on record. */
  lastChatId: string | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
};

export type Memory = { id: string; content: string; source: string; createdAt: number; updatedAt: number };

/** A memory that was folded into a fuller one. It stays in the database, pointing at what survived. */
export type ConsolidationMerge = { id: string; content: string };
/** Near-duplicate memories that were folded into the fullest of them. */
export type ConsolidationGroup = { kept: string; keptContent: string; merged: ConsolidationMerge[] };
/** What one tidy-up pass over a profile's memory found and folded away. */
export type ConsolidationRun = {
  id: string;
  trigger: "daily" | "manual";
  scanned: number;
  merged: number;
  groupsMerged: number;
  detail: ConsolidationGroup[];
  error: string | null;
  createdAt: number;
};

/** What a feed item came from, so the owner can tell news from a reminder. */
export type FeedKind = "task" | "reminder" | "watch" | "goal" | "memory";
/** One thing Sysmate noticed in its own finished work. */
export type FeedItem = {
  id: string;
  source: string;
  kind: FeedKind;
  title: string;
  body: string;
  createdAt: number;
  readAt: number | null;
};

export type IdeaState = "new" | "saved" | "dismissed";
/** A next step Sysmate thought of, which the owner keeps, drops, or leaves for later. */
export type Idea = {
  id: string;
  title: string;
  pitch: string;
  state: IdeaState;
  createdAt: number;
  updatedAt: number;
};

export type MediaKind = "audio" | "image";
/** A clip or picture Sysmate made, kept in the owner's workspace and played from the Media page. */
export type MediaItem = {
  id: string;
  kind: MediaKind;
  mime: string;
  /** What Sysmate was asked to make. */
  prompt: string;
  bytes: number;
  createdAt: number;
  /** Where the browser fetches the file from. */
  url: string;
};

/** A service Sysmate can sign into on the owner's behalf, offered in Settings. */
export type ConnectorDefinition = {
  id: string;
  label: string;
  blurb: string;
  /** What Sysmate asks the service for when the owner connects. */
  scope: string;
};

export type ConnectorStatus = {
  id: string;
  label: string;
  blurb: string;
  /** Whether this server has the client credentials to start a sign-in. */
  configured: boolean;
  connected: boolean;
  /** The account Sysmate is signed into, when it knows one. */
  account: string | null;
  connectedAt: number | null;
};

export type Document = { id: string; title: string; body: string; updatedAt: number };
export type DashboardWidget = {
  id: string;
  kind: "text" | "list";
  title?: string;
  text?: string;
  rows?: string[];
};
export type Dashboard = { id: string; title: string; widgets: DashboardWidget[]; updatedAt: number };

export type BriefItem = {
  id: string;
  kind: "todo" | "update";
  title: string;
  detail: string | null;
  chatId: string | null;
  createdAt: number;
  completedAt: number | null;
};

export type HomeCard = {
  id: string;
  title: string;
  style: "text" | "list";
  text: string;
  rows: string[];
  width: "regular" | "wide";
  createdAt: number;
};

export type FolderBrowse = { root: string; path: string; parent: string | null; folders: string[]; allowed: boolean; contextFile: boolean };

/** A goal is a commitment the owner wants tracked, not a to-do that vanishes when it is ticked. */
export type GoalStatus = "active" | "completed";
export type Goal = {
  id: string;
  title: string;
  description: string;
  status: GoalStatus;
  /** Set when the owner wants this goal kept in front of them. */
  attention: boolean;
  dueAt: number | null;
  createdAt: number;
  updatedAt: number;
};
/** One dated line on a goal's timeline. */
export type GoalActivity = { id: string; goalId: string; note: string; createdAt: number };
export type GoalDetail = { goal: Goal; activity: GoalActivity[] };

/** What happened to an action that needed the owner's say-so, or that a discretion rule stopped. */
export type PermissionOutcome = "approved" | "denied" | "expired" | "auto" | "blocked";

export type PermissionHistoryEntry = {
  id: string;
  profileId: string;
  chatId: string | null;
  botId: string | null;
  tool: string;
  summary: string;
  detail: string;
  outcome: PermissionOutcome;
  /** Who answered: the owner, the owner over Telegram, or Sysmate itself. */
  decidedBy: "owner" | "telegram" | "system";
  createdAt: number;
  decidedAt: number | null;
};

/** "never_share" keeps a topic out of an external channel. "fine_to_share" lets it through again. */
export type DiscretionKind = "never_share" | "fine_to_share";

export type DiscretionRule = {
  id: string;
  profileId: string;
  chatId: string;
  kind: DiscretionKind;
  pattern: string;
  note: string;
  createdAt: number;
  updatedAt: number;
};
