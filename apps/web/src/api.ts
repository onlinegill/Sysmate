import {
  CSRF_HEADER,
  PROFILE_HEADER,
  type ActivityEntry,
  type AddonInfo,
  type PendingApproval,
  type TodaySource,
  type BackupInfo,
  type Bot,
  type BriefItem,
  type BrowserSession,
  type Chat,
  type ChatDetail,
  type ChatSearchMatch,
  type InsightsSummary,
  type ConnectorDefinition,
  type ConnectorStatus,
  type ConsolidationRun,
  type McpServerInfo,
  type McpServerInput,
  type Dashboard,
  type Document,
  type DiscretionKind,
  type DiscretionRule,
  type EmailStatus,
  type FileContent,
  type FolderBrowse,
  type FolderListing,
  type FeedItem,
  type Goal,
  type GoalActivity,
  type GoalDetail,
  type GoalStatus,
  type Hook,
  type Idea,
  type HomeCard,
  type Memory,
  type MediaItem,
  type ModelContext,
  type ModelList,
  type PermissionHistoryEntry,
  type Profile,
  type ProviderStatus,
  type Routine,
  type RoutineRun,
  type SessionInfo,
  type UserSummary,
  type SettingKey,
  type Settings,
  type Team,
  type TelegramStatus,
  type Watch,
  type WatchRun,
  type WatchSourceTool,
  type TerminalSession,
  type BrowserStep,
  type HeartbeatStatus,
  type ImapStatus,
  type SavedLogin,
  type Skill,
  type ThemeId,
  type ToolInfo,
} from "@sysmate/contracts";

let csrfToken: string | undefined;

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

/** Callers' headers win, so a per-request CSRF token is never dropped by the defaults. */
const mergeHeaders = (init: RequestInit): Record<string, string> => ({
  ...(init.body ? { "content-type": "application/json" } : {}),
  ...(csrfToken ? { [CSRF_HEADER]: csrfToken } : {}),
  ...((init.headers as Record<string, string> | undefined) ?? {}),
});

async function send<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    ...init,
    credentials: "same-origin",
    headers: mergeHeaders(init),
  });
  const body = (await response.json().catch(() => ({}))) as { error?: string } & T;
  if (!response.ok) throw new ApiError(body.error ?? "Sysmate could not be reached. Try again.", response.status);
  return body;
}

function remember(session: SessionInfo): SessionInfo {
  csrfToken = session.csrfToken;
  currentUser = session.user;
  return session;
}

let currentUser: SessionInfo["user"];

/** Who is signed in on this tab, once a session has been loaded. */
export const sessionUser = () => currentUser;

export type BootstrapInfo = {
  needsSetup: boolean;
  forceChange?: boolean;
  /** Lets this tab sign in before it has a session. Sent as the CSRF header. */
  csrfToken?: string;
};

let pendingCsrfToken: string | undefined;

/** Sign-in and a password change happen before a session exists, so they carry the bootstrap token. */
const authHeaders = (): Record<string, string> =>
  pendingCsrfToken ? { [CSRF_HEADER]: pendingCsrfToken } : {};

export const getSession = async () => remember(await send<SessionInfo>("/v1/auth/session"));

export const getBootstrap = async () => {
  const info = await send<BootstrapInfo>("/v1/auth/bootstrap");
  if (info.csrfToken) pendingCsrfToken = info.csrfToken;
  return info;
};

export const changePassword = (current: string, next: string) =>
  send<{ ok: boolean }>("/v1/auth/password", {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ current, next }),
  });

export const signIn = async (username: string, password: string) =>
  remember(
    await send<SessionInfo>("/v1/auth/login", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ username, password }),
    }),
  );

export const signOut = async () =>
  remember(await send<SessionInfo>("/v1/auth/logout", { method: "POST" }));

/**
 * The profile this tab shows. Tabs share one sign-in, so a switch in one tab used to move the
 * profile under every other tab too: a tab still showing Personal then saved into Work. Each
 * request now names its tab's profile, and the server works in that one when it may.
 */
let pageProfile: string | undefined;
export const setPageProfile = (id: string | undefined) => {
  pageProfile = id || undefined;
};

async function rpc<T>(method: string, params?: unknown): Promise<T> {
  const body = await send<{ result?: T; error?: { message: string } }>("/v1/rpc", {
    method: "POST",
    body: JSON.stringify({ method, params }),
    ...(pageProfile ? { headers: { [PROFILE_HEADER]: pageProfile } } : {}),
  });
  if (body.error) throw new ApiError(body.error.message);
  return body.result as T;
}

export type GoogleStatus = { configured: boolean; connected: boolean; email?: string };
export const googleStatus = () => rpc<GoogleStatus>("google.status");
export const googleAuthUrl = () => rpc<{ url: string }>("google.authUrl");
export const googleDisconnect = () => rpc<GoogleStatus>("google.disconnect");

export const listConnectors = () => rpc<ConnectorStatus[]>("connector.list");
export const configureConnector = (id: string, clientId: string, clientSecret: string) =>
  rpc<ConnectorStatus>("connector.configure", { id, clientId, clientSecret });
export const connectorAuthUrl = (id: string) => rpc<{ url: string }>("connector.authUrl", { id });
export const disconnectConnector = (id: string) => rpc<ConnectorStatus>("connector.disconnect", { id });
export const forgetConnector = (id: string) => rpc<ConnectorStatus>("connector.forget", { id });

export const setLocalKey = (key: string) => rpc<{ saved: boolean }>("provider.setLocalKey", { key });
export const fetchLocalModels = () => rpc<string[]>("provider.fetchLocalModels");
export const setLocalModel = (model: string) => rpc<{ saved: boolean }>("provider.setLocalModel", { model });
export const fetchProviderModels = (id: string) => rpc<string[]>("provider.fetchModels", { id });
export const setProviderModel = (id: string, model: string) => rpc<{ saved: boolean }>("provider.setModel", { id, model });

export const listDocuments = () => rpc<Document[]>("document.list");
export const getDocument = (id: string) => rpc<Document>("document.get", { id });
export const saveDocument = (input: { id?: string; title: string; body: string }) => rpc<Document>("document.save", input);
export const deleteDocument = (id: string) => rpc<{ deleted: boolean }>("document.delete", { id });

export const listDashboards = () => rpc<Dashboard[]>("dashboard.list");
export const getDashboard = (id: string) => rpc<Dashboard>("dashboard.get", { id });
export const saveDashboard = (input: { id?: string; title: string; widgets: Dashboard["widgets"] }) => rpc<Dashboard>("dashboard.save", input);
export const deleteDashboard = (id: string) => rpc<{ deleted: boolean }>("dashboard.delete", { id });

export const getSettings = () => rpc<Settings>("settings.get");

export const setSetting = (key: SettingKey, value: string) =>
  rpc<Settings>("settings.set", { key, value });

export const setTheme = (value: ThemeId) => setSetting("sysmate.appearance.theme", value);

export const listChats = () => rpc<Chat[]>("chat.list");
export const searchChats = (query: string) => rpc<ChatSearchMatch[]>("chat.search", { query });
export const getChat = (chatId: string) => rpc<ChatDetail>("chat.get", { chatId });
export const listModels = () => rpc<ModelList>("model.list");
export const draftText = (prompt: string, system?: string, botId?: string) =>
  rpc<{ text: string }>("model.draft", { prompt, system, botId });
/** The resolved models for drafting, the chat default and each bot, with local/paid flags. */
export const modelContext = (botId?: string) => rpc<ModelContext>("model.context", { botId });
export const listActivity = () => rpc<ActivityEntry[]>("activity.list");
export const getInsights = (days = 7) => rpc<InsightsSummary>("activity.insights", { days });
export const sendMessage = (
  text: string,
  chatId?: string,
  model?: string,
  owner: { botId?: string; teamId?: string; folder?: string; autoEdit?: boolean } = {},
) => rpc<Chat>("chat.send", { text, chatId, model: model || undefined, ...owner });
export const stopChat = (chatId: string) => rpc("chat.stop", { chatId });
export const clearChat = (chatId: string) => rpc("chat.clear", { chatId });
export const deleteChat = (chatId: string) => rpc("chat.delete", { chatId });
export const decideApproval = (approvalId: string, approved: boolean, always?: "chat" | "bot") =>
  rpc("approval.decide", { approvalId, approved, ...(always ? { always } : {}) });
export const setChatAlwaysAllow = (chatId: string, value: boolean) => rpc<Chat>("chat.setAlwaysAllow", { chatId, value });
export const setChatModel = (chatId: string, model: string | null) => rpc<Chat>("chat.setModel", { chatId, model });

export const clearActivity = () => rpc<{ cleared: boolean }>("activity.clear");

export type ScriptToolInfo = { id: string; name: string; description: string };
export type ScriptTool = ScriptToolInfo & { inputs: string; script: string; createdAt: number; updatedAt: number };
export const listScriptTools = () => rpc<ScriptToolInfo[]>("scripttools.list");
export const getScriptTool = (id: string) => rpc<ScriptTool>("scripttools.get", { id });
export const saveScriptTool = (tool: { id?: string; name: string; description: string; inputs: string; script: string }) => rpc<ScriptTool>("scripttools.save", tool);
export const deleteScriptTool = (id: string) => rpc<{ deleted: boolean }>("scripttools.delete", { id });
export const runScriptTool = (id: string, args?: unknown) => rpc<{ output: string }>("scripttools.run", { id, args });
export const listBots = () => rpc<Bot[]>("bot.list");
export const saveBot = (bot: Partial<Bot>) => rpc<Bot>("bot.save", bot);
export const duplicateBot = (id: string) => rpc<Bot>("bot.duplicate", { id });
export const deleteBot = (id: string) => rpc("bot.delete", { id });
export const listTeams = () => rpc<Team[]>("team.list");
export const saveTeam = (team: Partial<Team>) => rpc<Team>("team.save", team);
export const deleteTeam = (id: string) => rpc("team.delete", { id });
export const listTools = () => rpc<ToolInfo[]>("tool.list");

export const listProviders = () => rpc<ProviderStatus[]>("provider.list");
export const saveProviderKey = (id: string, key: string) => rpc("provider.saveKey", { id, key });
export const removeProviderKey = (id: string) => rpc("provider.removeKey", { id });
export const testProvider = (id: string) => rpc<{ models: number }>("provider.test", { id });
export const setLocalUrl = (url: string) => rpc("provider.setLocalUrl", { url });

export const telegramStatus = () => rpc<TelegramStatus>("telegram.status");
export const telegramConnect = (token: string) => rpc<TelegramStatus>("telegram.connect", { token });
export const telegramDisconnect = () => rpc<TelegramStatus>("telegram.disconnect");
export const telegramPair = () => rpc<TelegramStatus>("telegram.pair");
export const telegramGroupCode = () => rpc<TelegramStatus>("telegram.groupCode");
export const telegramApproveGroup = () => rpc<TelegramStatus>("telegram.approveGroup");
export const telegramRevokeGroup = () => rpc<TelegramStatus>("telegram.revokeGroup");
export const telegramUnpair = () => rpc<TelegramStatus>("telegram.unpair");
export const telegramSetBot = (botId: string) => rpc<TelegramStatus>("telegram.setBot", { botId });

export const listMcpServers = () => rpc<McpServerInfo[]>("mcp.list");
export const saveMcpServer = (input: McpServerInput) => rpc<McpServerInfo>("mcp.save", input);
export const reconnectMcpServer = (id: string) => rpc<McpServerInfo>("mcp.reconnect", { id });
export const deleteMcpServer = (id: string) => rpc<McpServerInfo[]>("mcp.delete", { id });
export const listAddons = () => rpc<AddonInfo[]>("addon.list");
export const setAddonEnabled = (id: string, enabled: boolean) => rpc<AddonInfo>("addon.setEnabled", { id, enabled });
/** Saves or replaces an add-on's key; an empty value removes it. The value is never sent back. */
export const setAddonKey = (id: string, name: string, value: string) => rpc<AddonInfo>("addon.setKey", { id, name, value });
export const setAddonProfiles = (id: string, profiles: string[]) => rpc<AddonInfo>("addon.setProfiles", { id, profiles });
export const setMcpProfiles = (id: string, profiles: string[]) => rpc<{ profiles: string[] }>("mcp.setProfiles", { id, profiles });
export const listTodaySources = () => rpc<TodaySource[]>("today.sources");
export const listPendingApprovals = () => rpc<PendingApproval[]>("approval.pending");
export const listAddonPages = () => rpc<{ id: string; title: string; icon?: string }[]>("addon.pages");
export const callAddonTool = (id: string, tool: string, args: Record<string, unknown> = {}, token?: string) =>
  rpc<{ text: string }>("addon.call", { id, tool, args, token });
export const callTodayTool = (id: string, tool: string) =>
  rpc<{ text: string }>("today.call", { id, tool, args: {} });
export const listSkills = () => rpc<Skill[]>("skill.list");
export const saveSkill = (input: Partial<Skill>) => rpc<Skill>("skill.save", input);
export const deleteSkill = (id: string) => rpc<Skill[]>("skill.delete", { id });
export const listLogins = () => rpc<SavedLogin[]>("vault.list");
export const saveLogin = (input: { id?: string; site: string; username: string; password: string; totp?: string }) => rpc<SavedLogin[]>("vault.save", input);
export const deleteLogin = (id: string) => rpc<SavedLogin[]>("vault.delete", { id });
export const heartbeatStatus = () => rpc<HeartbeatStatus>("heartbeat.status");
export const heartbeatSave = (checks: string) => rpc<HeartbeatStatus>("heartbeat.save", { checks });
export const heartbeatRun = () => rpc<HeartbeatStatus>("heartbeat.run");
export const imapStatus = () => rpc<ImapStatus>("imap.status");
export const imapSave = (input: Partial<ImapStatus> & { password?: string }) => rpc<ImapStatus>("imap.save", input);
export const imapTest = () => rpc("imap.test");
export const imapDisconnect = () => rpc<ImapStatus>("imap.disconnect");
export const emailStatus = () => rpc<EmailStatus>("email.status");
export const emailSave = (input: Partial<EmailStatus> & { password?: string }) => rpc<EmailStatus>("email.save", input);
export const emailTest = () => rpc("email.test");
export const emailDisconnect = () => rpc<EmailStatus>("email.disconnect");

export const listBackups = () => rpc<BackupInfo[]>("backup.list");
export const createBackup = () => rpc<BackupInfo>("backup.create");
export const deleteBackup = (name: string) => rpc("backup.delete", { name });
export const restoreBackup = (name: string) => rpc("backup.restore", { name });

export const listUsers = () => rpc<UserSummary[]>("user.list");
export const listUserServers = () => rpc<string[]>("user.servers");
export const createUser = (input: { username: string; displayName: string; password: string; profiles: string[]; email?: string }) =>
  rpc<UserSummary>("user.create", input);
export const updateUser = (id: string, input: { displayName?: string; profiles?: string[]; servers?: string[]; disabled?: boolean; email?: string }) =>
  rpc<UserSummary>("user.update", { id, ...input });
export const resetUserPassword = (id: string, password: string) =>
  rpc<{ reset: boolean }>("user.resetPassword", { id, password });
export const deleteUser = (id: string) => rpc<{ deleted: boolean }>("user.delete", { id });

export const listProfiles = () => rpc<{ profiles: Profile[]; active: string }>("profile.list");
export const createProfile = (name: string) => rpc<Profile>("profile.create", { name });
export const selectProfile = (id: string) => rpc("profile.select", { id });

export const listRoutines = () => rpc<Routine[]>("routine.list");
export const saveRoutine = (routine: Partial<Routine>) => rpc<Routine>("routine.save", routine);
export const enableRoutine = (id: string, enabled: boolean) => rpc<Routine>("routine.enable", { id, enabled });
export const deleteRoutine = (id: string) => rpc("routine.delete", { id });
export const runRoutine = (id: string) => rpc("routine.runNow", { id });
export const routineRuns = (id: string) => rpc<RoutineRun[]>("routine.runs", { id });

export const listWatches = () => rpc<Watch[]>("watch.list");
export const saveWatch = (watch: Partial<Watch>) => rpc<Watch>("watch.save", watch);
export const enableWatch = (id: string, enabled: boolean) => rpc<Watch>("watch.enable", { id, enabled });
export const deleteWatch = (id: string) => rpc("watch.delete", { id });
export const runWatch = (id: string) => rpc("watch.runNow", { id });
export const watchRuns = (id: string) => rpc<WatchRun[]>("watch.runs", { id });
export const watchSources = () => rpc<WatchSourceTool[]>("watch.sources");
export const watchModels = () => rpc<{ models: string[]; online: string[]; defaultModel: string | null }>("watch.models");
export const watchImage = (id: string) => rpc<{ image: string }>("watch.image", { id });

export const listHooks = () => rpc<Hook[]>("hook.list");
export const saveHook = (hook: Partial<Hook>) => rpc<Hook>("hook.save", hook);
export const enableHook = (id: string, enabled: boolean) => rpc<Hook>("hook.enable", { id, enabled });
export const deleteHook = (id: string) => rpc("hook.delete", { id });
export const runHook = (id: string) => rpc("hook.runNow", { id });

export const listMemories = () => rpc<Memory[]>("memory.list");
export const addMemory = (content: string) => rpc<Memory>("memory.add", { content });
export const updateMemory = (id: string, content: string) => rpc("memory.update", { id, content });
export const deleteMemory = (id: string) => rpc("memory.delete", { id });
/** Fold this profile's near-duplicate memories into one, right now. */
export const consolidateMemory = () => rpc<ConsolidationRun>("memory.consolidate");
export const memoryConsolidations = () => rpc<ConsolidationRun[]>("memory.consolidation", { limit: 10 });

export const listGoals = (status?: GoalStatus) => rpc<Goal[]>("goal.list", status ? { status } : {});
export const createGoal = (input: { title: string; description?: string; dueAt?: number | null; attention?: boolean }) =>
  rpc<Goal>("goal.create", input);
export const getGoal = (id: string) => rpc<GoalDetail>("goal.get", { id });
export const updateGoal = (id: string, input: { title?: string; description?: string; dueAt?: number | null; attention?: boolean }) =>
  rpc<Goal>("goal.update", { id, ...input });
export const setGoalStatus = (id: string, status: GoalStatus) => rpc<Goal>("goal.setStatus", { id, status });
export const logGoal = (id: string, note: string) => rpc<GoalActivity>("goal.log", { id, note });

export const listFeed = (limit?: number) => rpc<{ items: FeedItem[]; unread: number }>("feed.list", limit ? { limit } : {});
export const readFeedItem = (id: string) => rpc<FeedItem>("feed.read", { id });
export const readAllFeed = () => rpc<{ read: number }>("feed.readAll", {});
/** Look over this profile's finished work now, instead of waiting for the next sweep. */
export const refreshFeed = () => rpc<{ added: number; items: FeedItem[] }>("feed.refresh", {});

export const listIdeas = () => rpc<Idea[]>("idea.list", {});
export const saveIdea = (id: string) => rpc<Idea>("idea.save", { id });
export const dismissIdea = (id: string) => rpc<Idea>("idea.dismiss", { id });
export const deleteIdea = (id: string) => rpc("idea.delete", { id });
/** Ask a bot what would be worth doing next. The answers arrive as ideas. */
export const generateIdeas = () => rpc<{ asked: boolean }>("idea.generate", {});

export const listMedia = (limit?: number) => rpc<MediaItem[]>("media.list", limit ? { limit } : {});
export const deleteMedia = (id: string) => rpc("media.delete", { id });
/** Say a line out loud with Sysmate's own voice and keep the clip. */
export const speakLine = (text: string) => rpc<MediaItem>("media.speak", { text });
/** Draw a picture and keep it. */
export const drawPicture = (prompt: string) => rpc<MediaItem>("media.draw", { prompt });

export const listPermissions = () => rpc<PermissionHistoryEntry[]>("permission.list", {});
export const listDiscretion = (chatId?: string) => rpc<DiscretionRule[]>("discretion.list", chatId ? { chatId } : {});
export const saveDiscretion = (input: { id?: string; chatId: string; kind: DiscretionKind; pattern: string; note?: string }) =>
  rpc<DiscretionRule>("discretion.save", input);
export const deleteDiscretion = (id: string) => rpc<boolean>("discretion.delete", { id });

export const getHome = () => rpc<{ brief: BriefItem[]; cards: HomeCard[] }>("home.get");export const addTodo = (title: string) => rpc("home.addTodo", { title });
export const completeTodo = (id: string) => rpc("home.completeTodo", { id });
export const dismissBriefItem = (id: string) => rpc("home.dismiss", { id });
export const saveCard = (card: Partial<HomeCard>) => rpc("home.saveCard", card);
export const deleteCard = (id: string) => rpc("home.deleteCard", { id });

export const browseFolders = (path?: string) => rpc<FolderBrowse>("folder.browse", { path });
export const createFolder = (path: string) => rpc<{ path: string }>("folder.create", { path });
export const setChatFolder = (chatId: string, folder: string | null, autoEdit: boolean) =>
  rpc<Chat>("chat.setFolder", { chatId, folder, autoEdit });

export const listFolder = (path: string) => rpc<FolderListing>("files.list", { path });
export const readFile = (path: string) => rpc<FileContent>("files.read", { path });
export const writeFile = (path: string, content: string, modified: number) =>
  rpc<FileContent>("files.write", { path, content, modified });
export const createFile = (folder: string, name: string) =>
  rpc<FileContent>("files.create", { folder, name });
export const deleteFile = (path: string) => rpc("files.delete", { path });

export const listTerminals = () => rpc<TerminalSession[]>("terminal.list");
export const createTerminal = () => rpc<TerminalSession>("terminal.create");
export const stopTerminal = (id: string) => rpc("terminal.stop", { id });
export const removeTerminal = (id: string) => rpc("terminal.remove", { id });
export const renameTerminal = (id: string, title: string) => rpc("terminal.rename", { id, title });
export const renameChat = (chatId: string, title: string) => rpc<{ renamed: boolean }>("chat.rename", { chatId, title });

export const listBrowsers = () => rpc<BrowserSession[]>("browser.list");
export const openBrowser = () => rpc<BrowserSession>("browser.open");
export const closeBrowser = (id: string) => rpc("browser.close", { id });
export const forgetBrowserSignIns = () => rpc("browser.forgetSaved");
export const browserSteps = (chatId: string) => rpc<BrowserStep[]>("browser.steps", { chatId });
export const takeBrowserControl = (id: string) => rpc<BrowserSession>("browser.takeControl", { id });
export const doneBrowserControl = (id: string) => rpc<BrowserSession>("browser.done", { id });

export const socketUrl = (path: string) =>
  `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${path}`;

export async function checkHealth(): Promise<boolean> {
  try {
    return (await fetch("/health", { cache: "no-store" })).ok;
  } catch {
    return false;
  }
}
