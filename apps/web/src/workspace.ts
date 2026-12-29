import type {
  ActivityEntry,
  Approval,
  Bot,
  BriefItem,
  BrowserSession,
  Chat,
  Goal,
  FeedItem,
  Hook,
  Idea,
  HomeCard,
  Message,
  MediaItem,
  ModelList,
  Profile,
  Routine,
  ServerEvent,
  Settings,
  Team,
  TerminalSession,
  ToolInfo,
  Watch,
  BrowserStep,
} from "@sysmate/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { notifyFinished } from "./notify";
import { applyFontScale } from "./theme";
import {
  ApiError,
  clearActivity,
  clearChat,
  decideApproval,
  setChatAlwaysAllow,
  deleteChat,
  getChat,
  getHome,
  listGoals,
  listFeed,
  listIdeas,
  getSettings, setSetting,
  listActivity,
  listBots,
  listBrowsers,
  listChats,
  listModels,
  listProfiles,
  listRoutines,
  listHooks,
  listWatches,
  listTeams,
  listTerminals,
  listTools,
  listMedia,
  sendMessage,
  socketUrl,
  stopChat,
  browserSteps as browserStepsOf,
  setPageProfile,
} from "./api";

const MAX_RECONNECT_MS = 10_000;
const SIGNED_OUT_CLOSE_CODE = 4401;

const chatIdFromHash = () => /^#\/chat\/([\w-]+)$/.exec(location.hash)?.[1];

/** `#/chat?bot=id` or `#/chat?team=id` starts a chat with that bot or team.
    `?new=1` forces a fresh conversation instead of reopening the most recent. */
function ownerFromHash(): { botId?: string; teamId?: string; new?: boolean } {
  const query = /^#\/chat\?(.*)$/.exec(location.hash)?.[1];
  const params = new URLSearchParams(query ?? "");
  const botId = params.get("bot") ?? undefined;
  const teamId = params.get("team") ?? undefined;
  const isNew = params.get("new") === "1";
  return {
    ...(botId ? { botId } : {}),
    ...(teamId ? { teamId } : {}),
    ...(isNew ? { new: true } : {}),
  };
}

const upsert = <T extends { id: string }>(items: T[], item: T) =>
  items.some((other) => other.id === item.id)
    ? items.map((other) => (other.id === item.id ? item : other))
    : [...items, item];

export type Workspace = ReturnType<typeof useWorkspace>;

export function useWorkspace(onSignedOut: () => void) {
  const [chats, setChats] = useState<Chat[]>([]);
  const [chatId, setChatId] = useState(chatIdFromHash);
  const [messages, setMessages] = useState<Message[]>([]);
  /** The chat whose messages are here, so an empty list can be told from one still on its way. */
  const [loadedChat, setLoadedChat] = useState<string>();
  const [browserSteps, setBrowserSteps] = useState(new Map<string, BrowserStep>());
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [activity, setActivity] = useState<ActivityEntry[]>([]);
  const [models, setModels] = useState<ModelList>({ models: [], defaultModel: null });
  const [modelsLoaded, setModelsLoaded] = useState(false);
  const [model, setModel] = useState("");
  const [owner, setOwner] = useState(ownerFromHash);
  /** The folder for the next new chat. */
  const [draftFolder, setDraftFolder] = useState<{ folder: string; autoEdit: boolean }>();
  const [bots, setBots] = useState<Bot[]>([]);
  const [teams, setTeams] = useState<Team[]>([]);
  const [tools, setTools] = useState<ToolInfo[]>([]);
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [activeProfile, setActiveProfile] = useState("");
  const [routines, setRoutines] = useState<Routine[]>([]);
  const [routineEvents, setRoutineEvents] = useState(0);
  const [watches, setWatches] = useState<Watch[]>([]);
  const [watchEvents, setWatchEvents] = useState(0);
  const [hooks, setHooks] = useState<Hook[]>([]);
  const [hookEvents, setHookEvents] = useState(0);
  const [goals, setGoals] = useState<Goal[]>([]);
  const [goalEvents, setGoalEvents] = useState(0);
  const [feed, setFeed] = useState<FeedItem[]>([]);
  const [feedUnread, setFeedUnread] = useState(0);
  const [feedEvents, setFeedEvents] = useState(0);
  const [ideas, setIdeas] = useState<Idea[]>([]);
  const [ideaEvents, setIdeaEvents] = useState(0);
  const [media, setMedia] = useState<MediaItem[]>([]);
  const [mediaEvents, setMediaEvents] = useState(0);
  // The memory list lives in the Memory view; this counter is how a server-side tidy-up tells it to reload.
  const [memoryEvents, setMemoryEvents] = useState(0);
  const [brief, setBrief] = useState<BriefItem[]>([]);
  const [cards, setCards] = useState<HomeCard[]>([]);
  const [settings, setSettings] = useState<Settings>();
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const chatsRef = useRef<Chat[]>([]);
  const [terminals, setTerminals] = useState<TerminalSession[]>([]);
  const [browsers, setBrowsers] = useState<BrowserSession[]>([]);
  const [eventCount, setEventCount] = useState(0);
  const [live, setLive] = useState(false);
  const [error, setError] = useState<string>();
  const selected = useRef(chatId);
  selected.current = chatId;

  const fail = useCallback(
    (failure: unknown) => {
      if (failure instanceof ApiError && failure.status === 401) onSignedOut();
      else setError((failure as Error).message);
    },
    [onSignedOut],
  );

  const clearChatState = useCallback(() => {
    setMessages([]);
    setLoadedChat(undefined);
    setApprovals([]);
    setBrowserSteps(new Map());
    setModel("");
  }, []);

  const loadChat = useCallback(
    async (id: string | undefined) => {
      // A newly selected chat must never inherit the previous chat's transcript,
      // pending approvals or model while its detail request is in flight.
      clearChatState();
      if (!id) return;
      try {
        const detail = await getChat(id);
        if (selected.current !== id) return;
        setMessages(detail.messages);
        setLoadedChat(id);
        void browserStepsOf(id).then((steps) => {
          if (selected.current === id) setBrowserSteps(new Map(steps.map((step) => [step.toolCallId, step])));
        }).catch(() => undefined);
        setApprovals(detail.approvals);
        setModel(detail.chat.model ?? "");
        setError(undefined);
      } catch (failure) {
        fail(failure);
      }
    },
    [clearChatState, fail],
  );

  const refresh = useCallback(async () => {
    try {
      const [nextChats, nextActivity, nextTerminals, nextBrowsers, nextBots, nextTeams, nextTools] = await Promise.all([
        listChats(),
        listActivity(),
        listTerminals().catch(() => []),
        listBrowsers().catch(() => []),
        listBots(),
        listTeams(),
        listTools(),
      ]);
      setBots(nextBots);
      setTeams(nextTeams);
      setTools(nextTools);
      chatsRef.current = nextChats;
      setChats(nextChats);
      setActivity(nextActivity);
      setTerminals(nextTerminals);
      setBrowsers(nextBrowsers);
    } catch (failure) {
      fail(failure);
    }
  }, [fail]);

  const refreshHome = useCallback(async () => {
    try {
      const home = await getHome();
      setBrief(home.brief);
      setCards(home.cards);
    } catch (failure) {
      fail(failure);
    }
  }, [fail]);

  // Opening a bot or team goes to its most recent conversation, so a chat you were
  // in is still there when you come back. Deleted chats never resurface (they are gone
  // server-side), and a brand-new conversation is started explicitly via "New session"
  // or the Home composer.
  useEffect(() => {
    if ((!owner.botId && !owner.teamId) || owner.new) return;
    const own = chats
      .filter((chat) => (owner.botId && chat.botId === owner.botId) || (owner.teamId && chat.teamId === owner.teamId))
      .sort((a, b) => b.updatedAt - a.updatedAt)[0];
    if (own) location.replace(`#/chat/${own.id}`);
  }, [owner, chats]);

  // Every chat belongs to a bot. A new one goes to the bot last talked to in this profile,
  // else its first bot; a bare chat screen is sent there instead of to tool-less Sysmate.
  const defaultBot = useMemo(() => {
    const mine = bots.filter((bot) => bot.profileId === activeProfile);
    const recent = [...chats].sort((a, b) => b.updatedAt - a.updatedAt).find((chat) => mine.some((bot) => bot.id === chat.botId));
    return mine.find((bot) => bot.id === recent?.botId) ?? mine[0];
  }, [bots, chats, activeProfile]);
  useEffect(() => {
    if (!defaultBot) return;
    const hash = location.hash;
    if (hash === "#/chat" || hash === "#/chat/" || hash === "#/chat?new=1") {
      location.replace(`#/chat?bot=${defaultBot.id}${hash.endsWith("new=1") ? "&new=1" : ""}`);
    }
  }, [defaultBot, owner]);

  const refreshTools = useCallback(() => listTools().then(setTools), []);
  const refreshRoutines = useCallback(async () => {
    try {
      setRoutines(await listRoutines());
      setRoutineEvents((count) => count + 1);
    } catch (failure) {
      fail(failure);
    }
  }, [fail]);

  const refreshWatches = useCallback(async () => {
    try {
      setWatches(await listWatches());
      setWatchEvents((count) => count + 1);
    } catch (failure) {
      fail(failure);
    }
  }, [fail]);

  const refreshHooks = useCallback(async () => {
    try {
      setHooks(await listHooks());
      setHookEvents((count) => count + 1);
    } catch (failure) {
      fail(failure);
    }
  }, [fail]);

  const refreshGoals = useCallback(async () => {
    try {
      setGoals(await listGoals());
      setGoalEvents((count) => count + 1);
    } catch (failure) {
      fail(failure);
    }
  }, [fail]);

  const refreshFeed = useCallback(async () => {
    try {
      const result = await listFeed();
      setFeed(result.items);
      setFeedUnread(result.unread);
      setFeedEvents((count) => count + 1);
    } catch (failure) {
      fail(failure);
    }
  }, [fail]);

  const refreshIdeas = useCallback(async () => {
    try {
      setIdeas(await listIdeas());
      setIdeaEvents((count) => count + 1);
    } catch (failure) {
      fail(failure);
    }
  }, [fail]);

  const refreshMedia = useCallback(async () => {
    try {
      setMedia(await listMedia());
      setMediaEvents((count) => count + 1);
    } catch (failure) {
      fail(failure);
    }
  }, [fail]);

  useEffect(() => {
    // Load the core data on mount so the shell doesn't depend on the WebSocket opening.
    void refresh();
    void refreshHome();
    void refreshRoutines();
    void refreshWatches();
    void refreshHooks();
    void refreshGoals();
    void refreshFeed();
    void refreshIdeas();
    void refreshMedia();
    listProfiles()
      .then((result) => {
        setProfiles(result.profiles);
        setActiveProfile(result.active);
        setPageProfile(result.active);
      })
      .catch(fail);
  }, [fail, refresh, refreshHome, refreshRoutines, refreshWatches, refreshHooks, refreshGoals, refreshFeed, refreshIdeas, refreshMedia]);

  useEffect(() => {
    const update = () => {
      const next = chatIdFromHash();
      if (next !== selected.current) {
        selected.current = next;
        clearChatState();
      }
      setChatId(next);
      setOwner(ownerFromHash());
    };
    addEventListener("hashchange", update);
    return () => removeEventListener("hashchange", update);
  }, [clearChatState]);

  useEffect(() => void loadChat(chatId), [chatId, loadChat]);

  // No AI is connected: notice by itself when one is, whether from Settings or a terminal sign-in.
  const needsModel = modelsLoaded && models.models.length === 0;
  useEffect(() => {
    if (!needsModel) return;
    const timer = setInterval(() => void listModels().then(setModels).catch(() => undefined), 10_000);
    return () => clearInterval(timer);
  }, [needsModel]);

  useEffect(() => {
    listModels().then((list) => { setModels(list); setModelsLoaded(true); }).catch(fail);
    getSettings()
      .then((next) => {
        setSettings(next);
        applyFontScale(next["sysmate.appearance.fontScale"]);
        // Bots schedule in this zone, because the container's clock is usually UTC.
        const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        if (next["sysmate.timeZone"] !== zone) return setSetting("sysmate.timeZone", zone).then(setSettings);
      })
      .catch(fail);
  }, [fail]);

  useEffect(() => {
    let socket: WebSocket | undefined;
    let timer: ReturnType<typeof setTimeout>;
    let attempts = 0;
    let closed = false;

    const handle = (event: ServerEvent) => {
      setEventCount((count) => count + 1);
      switch (event.type) {
        case "chat.updated":
          if (!event.chat.running && chatsRef.current.find((chat) => chat.id === event.chat.id)?.running) {
            notifyFinished(event.chat, settingsRef.current);
          }
          chatsRef.current = [...chatsRef.current.filter((chat) => chat.id !== event.chat.id), event.chat];
          setChats((items) =>
            [...items.filter((chat) => chat.id !== event.chat.id), event.chat].sort(
              (a, b) => b.updatedAt - a.updatedAt,
            ),
          );
          if (selected.current === event.chat.id) setModel(event.chat.model ?? "");
          if (!event.chat.running) void refresh();
          break;
        case "chat.removed": {
          // A fresh session for the same bot or team, not the previous chat.
          const gone = chatsRef.current.find((chat) => chat.id === event.chatId);
          setChats((items) => items.filter((chat) => chat.id !== event.chatId));
          if (selected.current === event.chatId) {
            location.hash = gone?.teamId
              ? `#/chat?team=${gone.teamId}&new=1`
              : gone?.botId
                ? `#/chat?bot=${gone.botId}&new=1`
                : "#/chat?new=1";
          }
          break;
        }
        case "chat.cleared":
          if (selected.current === event.chatId) void loadChat(event.chatId);
          break;
        case "browser.step":
          if (event.step.chatId === selected.current) {
            setBrowserSteps((items) => new Map(items).set(event.step.toolCallId, event.step));
          }
          break;
        case "message.updated":
          if (event.message.chatId === selected.current) {
            setMessages((items) => upsert(items, event.message));
          }
          break;
        case "message.delta":
          if (event.chatId === selected.current) {
            setMessages((items) =>
              items.map((message) =>
                message.id === event.messageId
                  ? { ...message, content: message.content + event.text }
                  : message,
              ),
            );
          }
          break;
        case "routines.updated":
          void refreshRoutines();
          break;
        case "watches.updated":
          void refreshWatches();
          break;
        case "hooks.updated":
          void refreshHooks();
          break;
        case "feed.updated":
          void refreshFeed();
          break;
        case "ideas.updated":
          void refreshIdeas();
          break;
        case "media.created":
          void refreshMedia();
          break;
        case "memories.updated":
          setMemoryEvents((count) => count + 1);
          break;
        case "home.updated":
          void refreshHome();
          break;
        case "bots.updated":
          setBots(event.bots);
          setTeams(event.teams);
          break;
        case "terminal.updated":
          setTerminals(event.sessions);
          break;
        case "browser.updated":
          setBrowsers(event.sessions);
          break;
        case "approval.updated":
          if (event.approval.chatId === selected.current) {
            setApprovals((items) => upsert(items, event.approval));
          }
          void refresh();
          break;
      }
    };

    const connect = () => {
      socket = new WebSocket(socketUrl("/v1/events"));
      socket.onopen = () => {
        attempts = 0;
        setLive(true);
        // Events sent while disconnected are gone, so reload what they would have changed.
        void refresh();
        void loadChat(selected.current);
      };
      socket.onmessage = (message) => handle(JSON.parse(String(message.data)) as ServerEvent);
      socket.onclose = (event) => {
        setLive(false);
        if (closed) return;
        if (event.code === SIGNED_OUT_CLOSE_CODE) {
          onSignedOut();
          return;
        }
        attempts += 1;
        timer = setTimeout(connect, Math.min(500 * 2 ** attempts, MAX_RECONNECT_MS));
      };
    };

    connect();
    return () => {
      closed = true;
      clearTimeout(timer);
      socket?.close();
    };
  }, [loadChat, onSignedOut, refresh, refreshHome, refreshRoutines]);

  const actions = useMemo(
    () => ({
      send: async (text: string, target?: { chatId?: string; botId?: string; teamId?: string }) => {
        try {
          setError(undefined);
          const useChat = target?.chatId ?? selected.current;
          const useOwner = target
            ? {
                ...(target.botId ? { botId: target.botId } : {}),
                ...(target.teamId ? { teamId: target.teamId } : {}),
                ...draftFolder,
              }
            : useChat
              ? {}
              : { ...ownerFromHash(), ...draftFolder };
          const chat = await sendMessage(text, useChat, model, useOwner);
          setDraftFolder(undefined);
          if (chat.id !== selected.current) location.hash = `#/chat/${chat.id}`;
          return true;
        } catch (failure) {
          fail(failure);
          return false;
        }
      },
      stop: () => {
        if (selected.current) stopChat(selected.current).catch(fail);
      },
      clear: () => {
        if (selected.current) clearChat(selected.current).catch(fail);
      },
      remove: async () => {
        const id = selected.current;
        if (!id) return;
        // A fresh session for the same bot or team, not the previous chat: deleting is
        // a clean start, so the next message opens an empty conversation with them.
        const gone = chatsRef.current.find((chat) => chat.id === id);
        const fresh = gone?.teamId
          ? `#/chat?team=${gone.teamId}&new=1`
          : gone?.botId
            ? `#/chat?bot=${gone.botId}&new=1`
            : "#/chat?new=1";
        try {
          await deleteChat(id);
          // Drop it from local state now and resync, so Home's recent list and the
          // sidebar never show a deleted conversation even if the event is missed.
          setChats((items) => items.filter((chat) => chat.id !== id));
          if (selected.current === id) location.hash = fresh;
          await refresh();
        } catch (failure) {
          fail(failure);
        }
      },
      /** Resolves true once the server has the decision, false (after reporting why) when it failed. */
      decide: (id: string, approved: boolean, always?: "chat" | "bot"): Promise<boolean> =>
        decideApproval(id, approved, always).then(
          () => true,
          (failure) => {
            fail(failure);
            return false;
          },
        ),
      setAlwaysAllow: (value: boolean) => {
        if (selected.current) setChatAlwaysAllow(selected.current, value).catch(fail);
      },
      clearActivity: async () => {
        try {
          await clearActivity();
          setActivity([]);
          return true;
        } catch (failure) {
          fail(failure);
          return false;
        }
      },
    }),
    [draftFolder, fail, model, refresh],
  );

  return {
    chats, chatId, messages, browserSteps, approvals, activity, models, live, error, eventCount, terminals, browsers,
    fail, bots, defaultBot, teams, tools, refreshTools, owner, draftFolder, setDraftFolder, setChats, setTerminals, settings, setSettings, profiles, activeProfile, setProfiles,
    routines, routineEvents, refreshRoutines, watches, watchEvents, refreshWatches, hooks, hookEvents, refreshHooks,
    goals, goalEvents, refreshGoals, brief, cards, refreshHome, memoryEvents,
    feed, feedUnread, feedEvents, refreshFeed, ideas, ideaEvents, refreshIdeas,
    media, mediaEvents, refreshMedia,
    loadedChat,
    needsModel,
    refreshModels: () => listModels().then(setModels).catch(fail),
    model: model || models.defaultModel || "",
    setModel,
    ...actions,
  };
}
