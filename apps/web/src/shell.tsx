import type { BackgroundId, ChatSearchMatch, ThemeId } from "@sysmate/contracts";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { Welcome } from "./welcome";
import { checkHealth, deleteChat, getSettings, listAddonPages, removeTerminal, renameChat, renameTerminal, searchChats, selectProfile, sessionUser, setTheme, signOut, stopTerminal } from "./api";
import { BotFace } from "./bot-face";
import { Icon, type IconName } from "./icon";
import { applyBackground, applyTheme, THEMES } from "./theme";
import { addonIdFromHash } from "./addon-view";
import { VIEW_LABELS, viewFromHash, Views, type ViewName } from "./views";
import { useWorkspace, type Workspace } from "./workspace";

const HEALTH_INTERVAL_MS = 15_000;

/** The "Places" navigation, shown as icon buttons in the top bar. */
const PLACES: { id: ViewName; label: string; icon: IconName; tint: string }[] = [
  { id: "activity", label: "Activity", icon: "activity", tint: "#36b37e" },
  { id: "automations", label: "Automations", icon: "clock", tint: "#e8a33d" },
  { id: "browser", label: "Browser", icon: "globe", tint: "#4c9aff" },
  { id: "documents", label: "Documents", icon: "book", tint: "#7c6cf0" },
  { id: "dashboards", label: "Dashboards", icon: "chart", tint: "#a86cf0" },
  { id: "feed", label: "Feed", icon: "bell", tint: "#ef8f4d" },
  { id: "memory", label: "Memory", icon: "memory", tint: "#46b7e0" },
  { id: "files", label: "Files", icon: "file", tint: "#6c89f0" },
  { id: "scripts", label: "Scripts", icon: "layers", tint: "#3ec8b8" },
];
/** Kept out of the main row: they live in a dropdown at the right
 *  end of the bar, beside whatever else does not fit. */
const SECONDARY_PLACES: { id: ViewName; label: string; icon: IconName; tint: string }[] = [
  { id: "goals", label: "Goals", icon: "work", tint: "#3ec8b8" },
  { id: "media", label: "Made", icon: "paint", tint: "#ee6aa5" },
];

type NavTab = { key: string; href: string; label: string; icon: IconName; tint: string; view: string; active: boolean; pinned?: boolean };

/** Room kept at the end of the bar for the More button when tabs overflow. */
const MORE_ROOM = 150;

const ICON_NAMES = new Set<string>([
  "activity", "alert", "calendar", "mail", "book", "bot", "chart", "chat", "check", "clock", "cpu", "bell", "file", "folder", "globe",
  "home", "lock", "search", "send", "spark", "terminal", "users", "bolt", "work", "memory", "skills", "mcp", "heartbeat", "backup",
  "server", "layers", "ticket", "paint", "plug", "gear", "models",
]);
/** An add-on names its own icon; otherwise its name suggests one, so no two tabs look alike by default. */
const ADDON_ICON_HINTS: [RegExp, IconName][] = [
  [/mail|inbox|imap/i, "mail"],
  [/ticket|help ?desk|support/i, "ticket"],
  [/server|ssh|host|ops/i, "server"],
  [/calendar|schedule/i, "calendar"],
  [/chat|message|telegram|sms/i, "chat"],
  [/report|stat|chart|metric/i, "chart"],
  [/doc|file|note/i, "file"],
  [/news|feed|alert/i, "bell"],
];
function addonIcon(page: { id: string; title: string; icon?: string }): IconName {
  if (page.icon && ICON_NAMES.has(page.icon)) return page.icon as IconName;
  return ADDON_ICON_HINTS.find(([pattern]) => pattern.test(`${page.id} ${page.title}`))?.[1] ?? "plug";
}
/** A steady color per add-on, from its id, picked from hues the fixed tabs use least. */
const ADDON_TINTS = ["#e8a33d", "#e0607e", "#3b8fd9", "#2f9e6e", "#9b6cf0", "#d9773a", "#2aa5a0"];
function addonTint(id: string): string {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return ADDON_TINTS[hash % ADDON_TINTS.length] as string;
}

function useView() {
  const [view, setView] = useState<ViewName>(viewFromHash);
  useEffect(() => {
    const update = () => setView(viewFromHash());
    addEventListener("hashchange", update);
    return () => removeEventListener("hashchange", update);
  }, []);
  return view;
}

function useHostOnline() {
  const [online, setOnline] = useState<boolean>();
  const refresh = useCallback(async () => setOnline(await checkHealth()), []);
  useEffect(() => {
    void refresh();
    const timer = setInterval(refresh, HEALTH_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [refresh]);
  return { online, refresh };
}

function AppearanceMenu({ onError, workspace }: { onError: (message: string) => void; workspace: Workspace }) {
  const [open, setOpen] = useState(false);
  const [theme, updateTheme] = useState<ThemeId>("daylight");
  const wrap = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    getSettings()
      .then((settings) => {
        const saved = settings["sysmate.appearance.theme"] as ThemeId;
        updateTheme(saved);
        applyTheme(saved);
        applyBackground((settings["sysmate.appearance.background"] as BackgroundId) ?? "plain");
      })
      .catch((failure: Error) => onError(failure.message));
  }, [onError]);

  // A layout effect, so focus and Escape work the moment the menu appears.
  useLayoutEffect(() => {
    if (!open) return;
    const options = wrap.current?.querySelectorAll<HTMLButtonElement>(".appearance-option");
    (wrap.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]') ?? options?.[0])?.focus();
    const close = (event: Event) => {
      if (event instanceof KeyboardEvent) {
        if (event.key !== "Escape") return;
        event.preventDefault();
        trigger.current?.focus();
      } else if (wrap.current?.contains(event.target as Node)) {
        return;
      }
      setOpen(false);
    };
    addEventListener("pointerdown", close);
    addEventListener("keydown", close);
    return () => {
      removeEventListener("pointerdown", close);
      removeEventListener("keydown", close);
    };
  }, [open]);

  const moveFocus = (event: KeyboardEvent) => {
    const items = [...(event.currentTarget as HTMLElement).querySelectorAll<HTMLButtonElement>(".appearance-option")];
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    let next: number | undefined;
    if (event.key === "ArrowDown") next = (current + 1) % items.length;
    else if (event.key === "ArrowUp") next = (current - 1 + items.length) % items.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = items.length - 1;
    if (next !== undefined) {
      event.preventDefault();
      items[next]?.focus();
    }
  };

  const choose = async (next: ThemeId) => {
    try {
      workspace.setSettings(await setTheme(next));
      updateTheme(next);
      applyTheme(next);
      setOpen(false);
      trigger.current?.focus();
    } catch (failure) {
      onError((failure as Error).message);
    }
  };

  return (
    <div
      class="appearance-menu-wrap"
      ref={wrap}
      onBlur={(event) => {
        if (open && !event.currentTarget.contains(event.relatedTarget as Node | null)) setOpen(false);
      }}
    >
      <button
        ref={trigger}
        id="theme-toggle"
        class="icon-text-button"
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <Icon name="sun" />
        <span>Appearance</span>
      </button>
      {open && (
        <div class="appearance-menu" role="menu" aria-label="Appearance" onKeyDown={moveFocus}>
          {THEMES.map((option) => (
            <button
              key={option.id}
              class="appearance-option"
              type="button"
              role="menuitemradio"
              aria-checked={option.id === theme}
              onClick={() => choose(option.id)}
            >
              <span class="appearance-swatch" style={{ background: option.swatch }} />
              {option.name}
              {option.id === theme && <Icon name="check" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

const PROFILE_META: Record<string, { icon: IconName; accent: string }> = {
  personal: { icon: "home", accent: "#2e9e83" },
  work: { icon: "cpu", accent: "#d97b2e" },
};

function Sidebar(props: {
  view: ViewName;
  open: boolean;
  mobile: boolean;
  collapsed: boolean;
  online?: boolean;
  onClose: () => void;
  onCollapse?: () => void;
  onSignOut: () => void;
  onError: (message: string) => void;
  workspace: Workspace;
}) {
  const { view, online, workspace } = props;
  const defaultBot = workspace.defaultBot;
  const newChat = defaultBot ? `#/chat?bot=${defaultBot.id}&new=1` : "#/chat?new=1";
  const search = useRef<HTMLInputElement>(null);
  const switchingRef = useRef(false);
  const [query, setQuery] = useState("");
  const [ctx, setCtx] = useState<{ x: number; y: number; botId: string } | null>(null);
  const rename = (kind: "chat" | "terminal", id: string, current: string) => {
    const next = window.prompt(kind === "chat" ? "New session name:" : "New terminal name:", current);
    if (!next || !next.trim() || next === current) return;
    const title = next.trim();
    if (kind === "chat") {
      void renameChat(id, title)
        .then(() => {
          workspace.setChats((items) =>
            items.map((c) => (c.id === id ? { ...c, title } : c)),
          );
        })
        .catch(props.onError);
    } else {
      void renameTerminal(id, title)
        .then(() => {
          workspace.setTerminals((items) =>
            items.map((t) => (t.id === id ? { ...t, title } : t)),
          );
        })
        .catch(props.onError);
    }
  };

  useEffect(() => {
    if (!ctx) return;
    const close = (event: Event) => {
      if (event instanceof KeyboardEvent ? event.key === "Escape" : !(event.target as Element).closest(".ctx-menu")) {
        setCtx(null);
      }
    };
    addEventListener("pointerdown", close);
    addEventListener("keydown", close);
    return () => {
      removeEventListener("pointerdown", close);
      removeEventListener("keydown", close);
    };
  }, [ctx]);
  // Sessions are everything the owner is working in. A chat that belongs to a bot or team
  // still counts when it is recent work — otherwise starting a session with the profile's
  // default bot creates a conversation that is invisible in this list (it only showed under
  // the bot row). Automation helper chats stay out, as they are not anyone's session.
  const helperChat = (title: string) => /^you are helping\b/i.test(title.trim());
  const recentMs = 24 * 60 * 60 * 1000;
  const plainChats = workspace.chats.filter((chat) =>
    (!chat.botId && !chat.teamId) || (!helperChat(chat.title) && Date.now() - chat.updatedAt < recentMs),
  );
  const sessions = plainChats.filter((chat) =>
    chat.title.toLowerCase().includes(query.trim().toLowerCase()),
  );
  const openChat = workspace.chats.find((chat) => chat.id === workspace.chatId);

  // Message-text search runs on the server, so old conversations count too — titles
  // alone forget "where did I say that". Debounced, results keyed by chat.
  const [hits, setHits] = useState<ChatSearchMatch[]>();
  useEffect(() => {
    const needle = query.trim();
    if (needle.length < 2) {
      setHits(undefined);
      return;
    }
    const timer = setTimeout(() => {
      searchChats(needle).then(setHits).catch(() => setHits([]));
    }, 250);
    return () => clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    const focusSearch = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k" && !search.current?.closest("[inert]")) {
        event.preventDefault();
        search.current?.focus();
      }
    };
    addEventListener("keydown", focusSearch);
    return () => removeEventListener("keydown", focusSearch);
  }, []);

  const chatSelected = view === "chat" || view === "bots" || view === "teams";

  return (
    <aside
      id="sidebar"
      class={props.open ? "sidebar open" : "sidebar"}
      aria-label="Workspace navigation"
      role={props.mobile && props.open ? "dialog" : undefined}
      aria-modal={props.mobile && props.open ? true : undefined}
      inert={props.mobile ? !props.open : props.collapsed}
      onClick={(event) => (event.target as Element).closest("a") && props.onClose()}
    >
      <div class="sidebar-head">
        <a class="brand" href="#/home" aria-label="Sysmate home">
          <span class="brand-mark"><Icon name="sysmate" /></span>
          <span class="brand-name">Sysmate</span>
        </a>
        <button
          id="sidebar-collapse"
          class="icon-button desktop-only"
          type="button"
          aria-label="Hide sidebar"
          title="Hide sidebar"
          onClick={props.onCollapse}
        >
          <Icon name="chevron" class="icon-flip-left" />
        </button>
        <button class="icon-button mobile-only" type="button" id="close-menu" aria-label="Close navigation" onClick={props.onClose}>
          <Icon name="close" />
        </button>
      </div>
      <div class="surface-switch" aria-label="Switch between Home and Chat">
        <a class={view === "home" ? "surface-switch-tab active" : "surface-switch-tab"} href="#/home" data-view="home">
          <Icon name="home" />
          Home
        </a>
        <a class={chatSelected ? "surface-switch-tab active" : "surface-switch-tab"} href="#/chat" data-view="chat">
          <Icon name="chat" />
          Chat
        </a>
      </div>
      <div class="profile-switch" role="tablist" aria-label="Switch profile">
        {workspace.profiles.map((profile) => {
          const active = workspace.activeProfile === profile.id;
          const meta = PROFILE_META[profile.id] ?? { icon: "users", accent: "var(--ink)" };
          return (
            <button
              key={profile.id}
              type="button"
              class={active ? "profile-switch-tab active" : "profile-switch-tab"}
              data-profile={profile.id}
              data-action="switch-profile"
              role="tab"
              aria-selected={active}
              style={active ? ({ "--profile-accent": meta.accent } as Record<string, string>) : undefined}
              title={`${profile.name} environment`}
              onClick={async () => {
                if (active || switchingRef.current) return;
                switchingRef.current = true;
                try {
                  await selectProfile(profile.id);
                  location.hash = "#/home";
                  location.reload();
                } catch (failure) {
                  props.onError((failure as Error).message);
                } finally {
                  switchingRef.current = false;
                }
              }}
            >
              <Icon name={meta.icon} />
              {profile.name}
            </button>
          );
        })}
      </div>
      <div class="sidebar-search-wrap">
        <label class="sidebar-search-label" for="sidebar-search">
          <Icon name="search" />
          <span class="sr-only">Search sessions</span>
        </label>
        <input ref={search} id="sidebar-search" class="sidebar-search" type="search" placeholder="Search sessions and messages" autocomplete="off" aria-label="Search sessions and messages" value={query} onInput={(event) => setQuery(event.currentTarget.value)} />
        <kbd>Ctrl K</kbd>
      </div>

      <div class="sidebar-actions">
        <a
          class="sidebar-action"
          href={workspace.settings?.["sysmate.agents.defaultView"] === "terminal" ? "#/terminal/new" : newChat}
        >
          <Icon name="plus" />
          <span>New session</span>
        </a>
        <a
          class="sidebar-action"
          href="#/bots/new"
        >
          <Icon name="plus" />
          <span>New Bot</span>
        </a>
      </div>
      <div class="sidebar-sessions">
        <div class="section-heading sidebar-group-heading">
          <a class="sidebar-heading-link" href="#/teams"><span>Teams</span></a>
          <a class="ghost-icon" href="#/teams" aria-label="Open teams" title="Open teams"><Icon name="chevron" /></a>
        </div>
        <div class="sidebar-entity-list">
          {workspace.teams.length === 0 && <p class="sidebar-placeholder">No teams yet.</p>}
          {workspace.teams.map((team) => (
            <a key={team.id} class={openChat?.teamId === team.id ? "sidebar-session selected" : "sidebar-session"} href={`#/chat?team=${team.id}`} title={team.name} style={{ "--icon-tint": "#7c6cf0" } as Record<string, string>}>
              <Icon name="users" />
              <span class="sidebar-session-name">{team.name}</span>
            </a>
          ))}
        </div>
        <div class="section-heading sidebar-group-heading">
          <a class="sidebar-heading-link" href="#/bots"><span>Bots</span></a>
          <a class="ghost-icon" href="#/bots" aria-label="Open bots" title="Open bots"><Icon name="chevron" /></a>
        </div>
        <div class="sidebar-entity-list">
          {workspace.bots.length === 0 && <p class="sidebar-placeholder">No bots yet.</p>}
          {workspace.bots.map((bot) => (
            <div key={bot.id} class={openChat?.botId === bot.id || workspace.owner.botId === bot.id ? "sidebar-session bot-row selected" : "sidebar-session bot-row"}>
              <a
                class="sidebar-session-main"
                href={`#/chat?bot=${bot.id}`}
                title={bot.name}
                onContextMenu={(event) => {
                  event.preventDefault();
                  setCtx({ x: event.clientX, y: event.clientY, botId: bot.id });
                }}
              >
                <BotFace icon={bot.icon} color={bot.color} size={22} />
                <span class="sidebar-session-name">{bot.name}</span>
                {workspace.chats.some((chat) => chat.botId === bot.id && chat.running) && <span class="session-running" title="Replying" />}
              </a>
              <button
                class="icon-button"
                type="button"
                data-action="edit-bot"
                aria-label={`Edit ${bot.name}`}
                title="Edit"
                onClick={() => { location.hash = `#/bots/${bot.id}`; }}
              >
                <Icon name="edit" />
              </button>
            </div>
          ))}
        </div>
        <div class="section-heading sidebar-group-heading">
          <span>Sessions <span class="session-inline-count">{plainChats.length + workspace.terminals.filter((terminal) => terminal.running).length}</span></span>
          <a id="sidebar-new" class="ghost-icon" href={newChat} aria-label={`Start a new session${defaultBot ? ` with ${defaultBot.name}` : ""}`} title={`New session${defaultBot ? ` with ${defaultBot.name}` : ""}`}><Icon name="plus" /></a>
        </div>
        <div class="sidebar-session-list">
          {sessions.length === 0 && !workspace.terminals.some((terminal) => terminal.running) && (
            <p class="sidebar-placeholder">{query ? "No matching sessions." : "No active sessions."}</p>
          )}
          {workspace.terminals.filter((terminal) => terminal.running).map((terminal) => (
            <div key={terminal.id} class="sidebar-session chat-row">
              <a class="sidebar-session-main" href={`#/terminal/${terminal.id}`} title={terminal.title} style={{ "--icon-tint": "#6c89f0" } as Record<string, string>}>
                <Icon name="terminal" />
                <span class="sidebar-session-name">{terminal.title}</span>
                <span class="session-mini-led running" />
              </a>
              <button
                class="icon-button"
                type="button"
                data-action="rename-terminal"
                aria-label={`Rename terminal ${terminal.title}`}
                title="Rename terminal"
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  rename("terminal", terminal.id, terminal.title);
                }}
              >
                <Icon name="edit" />
              </button>
              <button
                class="icon-button"
                type="button"
                data-action="delete-terminal"
                aria-label={`Delete terminal ${terminal.title}`}
                title="Delete terminal"
                onClick={async (event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  if (!window.confirm(`Delete this terminal "${terminal.title}"?`)) return;
                  try {
                    if (terminal.running) {
                      await stopTerminal(terminal.id);
                      for (let i = 0; i < 20; i++) {
                        try {
                          await removeTerminal(terminal.id);
                          return;
                        } catch {
                          await new Promise((r) => setTimeout(r, 100));
                        }
                      }
                    } else {
                      await removeTerminal(terminal.id);
                    }
                  } catch (failure) {
                    props.onError((failure as Error).message);
                  }
                }}
              >
                <Icon name="trash" />
              </button>
            </div>
          ))}
          {sessions.map((chat) => (
            <div key={chat.id} class={`sidebar-session chat-row ${chat.id === workspace.chatId ? "selected" : ""}`}>
              <a
                class="sidebar-session-main"
                href={`#/chat/${chat.id}`}
                title={chat.title}
                style={{ "--icon-tint": "#4c9aff" } as Record<string, string>}
              >
                <Icon name="chat" />
                <span class="sidebar-session-name">{chat.title}</span>
                {chat.running && <span class="session-running" title="Replying" />}
              </a>
              <button
                class="icon-button"
                type="button"
                data-action="rename-session"
                aria-label={`Rename session ${chat.title}`}
                title="Rename session"
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  rename("chat", chat.id, chat.title);
                }}
              >
                <Icon name="edit" />
              </button>
              <button
                class="icon-button"
                type="button"
                data-action="delete-session"
                aria-label={`Delete session ${chat.title}`}
                title="Delete session"
                onClick={async (event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  if (!window.confirm(`Delete this session "${chat.title}"?`)) return;
                  try {
                    await deleteChat(chat.id);
                    if (chat.id === workspace.chatId) {
                      // A fresh session for the same bot or team, not the previous chat.
                      location.hash = chat.teamId
                        ? `#/chat?team=${chat.teamId}&new=1`
                        : chat.botId
                          ? `#/chat?bot=${chat.botId}&new=1`
                          : "#/chat?new=1";
                    }
                  } catch (failure) {
                    props.onError((failure as Error).message);
                  }
                }}
              >
                <Icon name="trash" />
              </button>
            </div>
          ))}
        </div>
        {hits !== undefined && hits.length > 0 && (
          <>
            <div class="section-heading sidebar-group-heading">
              <span>In conversations</span>
            </div>
            <div class="sidebar-entity-list">
              {hits.map((hit) => (
                <a key={hit.chatId} class={`sidebar-session chat-row ${hit.chatId === workspace.chatId ? "selected" : ""}`} href={`#/chat/${hit.chatId}`} title={hit.title}>
                  <span class="sidebar-session-main">
                    <span class="sidebar-session-name">{hit.title}</span>
                    <span class="sidebar-session-snippet">{hit.snippet}</span>
                  </span>
                </a>
              ))}
            </div>
          </>
        )}
      </div>

      {ctx && (
        <div class="ctx-menu" role="menu" style={{ left: ctx.x, top: ctx.y }}>
          <a role="menuitem" href={`#/bots/${ctx.botId}`} onClick={() => setCtx(null)}><Icon name="edit" /> Edit</a>
          <a role="menuitem" href={`#/chat?bot=${ctx.botId}`} onClick={() => setCtx(null)}><Icon name="chat" /> Open chat</a>
        </div>
      )}

      <div class="sidebar-bottom">
        <div class="sidebar-bottom-actions">
          <AppearanceMenu onError={props.onError} workspace={workspace} />
          {sessionUser()?.role !== "member" && (
            <a id="settings-link" class="icon-text-button" href="#/settings" aria-label="Settings" title="Settings">
              <Icon name="gear" />
            </a>
          )}
          <button id="logout-button" class="icon-text-button" type="button" onClick={props.onSignOut}>
            <Icon name="logout" />
            <span>Sign out</span>
          </button>
        </div>
      </div>
    </aside>
  );
}

export function Shell({ onSignedOut }: { onSignedOut: () => void }) {
  const rawView = useView();
  // Members never see the owner's surfaces; the server refuses them too, this just
  // keeps the navigation honest.
  const member = sessionUser()?.role === "member";
  const view: ViewName =
    member && (rawView === "settings" || rawView === "scripts" || rawView === "terminal") ? "home" : rawView;
  // Pages of the add-ons that are switched on. Looked up again on each view change, so
  // switching an add-on on in Settings shows its page as soon as you leave Settings.
  const [addonPages, setAddonPages] = useState<{ id: string; title: string; icon?: string }[]>([]);
  // Every tab keeps its label. While they all fit they show at full size, then a little
  // closer together; whatever still does not fit moves into a More menu at the end of the
  // bar, never into unlabeled icons. Phones keep labels in a row that scrolls sideways.
  const navRef = useRef<HTMLElement>(null);
  const [navFit, setNavFit] = useState<"" | "tight">("");
  const [overflow, setOverflow] = useState<string[]>([]);
  const [moreOpen, setMoreOpen] = useState(false);
  useLayoutEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    const check = () => {
      // Phones fold tabs too: the strip is narrow, so anything beyond it must move
      // into the More dropdown instead of sitting half-faded behind the mask.
      const items = [...nav.querySelectorAll<HTMLElement>(".placebar-item")];
      const before = nav.className;
      const hiddenBefore = items.filter((item) => item.classList.contains("overflowed"));
      for (const item of items) item.classList.remove("overflowed");
      // A More button that is only there for overflow takes space the tabs could have, so
      // count it back in. When it is always there (Goals and Made live in it), the bar has
      // already made room for it and nothing is counted back, nor held for it again.
      const permanentMore = SECONDARY_PLACES.length > 0;
      const more = nav.parentElement?.querySelector<HTMLElement>(".topbar-more");
      const extra = more && !permanentMore ? more.getBoundingClientRect().width + 4 : 0;
      const reserve = permanentMore ? 0 : MORE_ROOM;
      let fit: "" | "tight" | undefined;
      for (const step of ["", "tight"] as const) {
        nav.className = `topbar-nav ${step}`.trim();
        if (nav.scrollWidth <= nav.clientWidth + extra + 1) { fit = step; break; }
      }
      let cut: string[] = [];
      if (fit === undefined) {
        // Packed tight, keep the tabs that fit beside room for the More button.
        // Pinned tabs (add-on pages like Mail and Tickets) are never cut; whatever
        // else spills over moves into the dropdown.
        fit = "tight";
        nav.className = "topbar-nav tight";
        const edge = nav.getBoundingClientRect().left + nav.clientWidth + extra;
        const room = edge - reserve;
        // A pinned tab keeps its place while it can be seen whole. One that does not fit at
        // all (three add-on tabs on a phone) folds like the rest: half a label is worse.
        cut = items
          .filter((item) => {
            const right = item.getBoundingClientRect().right;
            return item.classList.contains("pinned") ? right > edge + 1 : right > room;
          })
          .map((item) => item.dataset.key ?? "");
      }
      nav.className = before;
      for (const item of hiddenBefore) item.classList.add("overflowed");
      setNavFit(fit);
      setOverflow((previous) => (previous.join() === cut.join() ? previous : cut));
    };
    const observer = new ResizeObserver(check);
    observer.observe(nav);
    check();
    // The labels widen once the web font arrives, which the bar's own size never reports:
    // measure again then, or the last tab is drawn cut in half under the More button.
    let live = true;
    void document.fonts?.ready.then(() => { if (live) check(); });
    return () => { live = false; observer.disconnect(); };
  }, [addonPages.length, member]);
  useEffect(() => {
    void listAddonPages().then(setAddonPages).catch(() => setAddonPages([]));
  }, [member, view]);
  const openAddon = view === "addon" ? addonIdFromHash() : undefined;
  // Add-on pages (Mail, Tickets, …) sit at the front of the row and are never folded
  // into the dropdown — they are primary destinations.
  const addonTabs: NavTab[] = addonPages.map((page) => ({
    key: `addon-${page.id}`, href: `#/addon/${page.id}`, label: page.title, icon: addonIcon(page), tint: addonTint(page.id), view: "addon", active: openAddon === page.id, pinned: true,
  }));
  const tabs: NavTab[] = [
    ...addonTabs,
    ...PLACES.filter((place) => !member || place.id !== "scripts").map((place) => ({
      key: place.id, href: `#/${place.id}`, label: place.label, icon: place.icon, tint: place.tint, view: place.id, active: view === place.id, pinned: false,
    })),
  ];
  const secondaryTabs: NavTab[] = SECONDARY_PLACES.map((place) => ({
    key: place.id, href: `#/${place.id}`, label: place.label, icon: place.icon, tint: place.tint, view: place.id, active: view === place.id, pinned: false,
  }));
  // The More menu closes on any navigation, a click elsewhere, or Escape.
  useEffect(() => setMoreOpen(false), [view, openAddon]);
  useEffect(() => {
    if (!moreOpen) return;
    const close = (event: Event) => {
      if (event instanceof KeyboardEvent ? event.key === "Escape" : !(event.target as Element).closest(".topbar-more")) setMoreOpen(false);
    };
    addEventListener("pointerdown", close);
    addEventListener("keydown", close);
    return () => { removeEventListener("pointerdown", close); removeEventListener("keydown", close); };
  }, [moreOpen]);
  // When the tabs scroll (a phone), the open page's tab is brought into view.
  useEffect(() => {
    navRef.current?.querySelector<HTMLElement>(".placebar-item.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [view, openAddon, addonPages.length]);
  const { online, refresh } = useHostOnline();
  const [menuOpen, setMenuOpen] = useState(false);
  const [mobile, setMobile] = useState(() => window.matchMedia("(max-width: 760px)").matches);
  const menuButton = useRef<HTMLButtonElement>(null);
  const restoreMenuFocus = useRef(false);
  const closeMenu = useCallback(() => setMenuOpen(false), []);
  const [error, setError] = useState<string>();
  useEffect(() => {
    const media = window.matchMedia("(max-width: 760px)");
    const update = () => {
      setMobile(media.matches);
      if (!media.matches) setMenuOpen(false);
    };
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  // The left sidebar can be collapsed on desktop to give the work area more room.
  // The choice is remembered across visits.
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    try {
      return localStorage.getItem("sysmate.sidebar.collapsed") === "1";
    } catch {
      return false;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem("sysmate.sidebar.collapsed", sidebarCollapsed ? "1" : "0");
    } catch {
      // Setting is a nicety; the sidebar still collapses for this visit.
    }
  }, [sidebarCollapsed]);
  const workspace = useWorkspace(onSignedOut);

  // Where an ellipsising label genuinely overflows its clip box, mark it so the
  // veil in primitive.css paints a fade instead of a hard cut (.text-overflowing).
  useEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const mark = () => {
      for (const el of document.querySelectorAll<HTMLElement>(".sidebar-session-name, .editor-file-name span")) {
        el.classList.toggle("text-overflowing", el.scrollWidth > el.clientWidth + 1);
      }
    };
    mark();
    const observer = new ResizeObserver(mark);
    observer.observe(document.body);
    return () => observer.disconnect();
  }, [view, workspace.chats, workspace.teams, workspace.bots]);

  useLayoutEffect(() => {
    if (!mobile || !menuOpen) return;
    restoreMenuFocus.current = true;
    document.getElementById("close-menu")?.focus();
    const handle = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setMenuOpen(false);
        return;
      }
      if (event.key !== "Tab") return;
      const sidebar = document.getElementById("sidebar");
      const items = [...(sidebar?.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])') ?? [])]
        .filter((item) => item.getClientRects().length > 0);
      const first = items[0];
      const last = items.at(-1);
      if (!first || !last) return;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    addEventListener("keydown", handle);
    return () => removeEventListener("keydown", handle);
  }, [mobile, menuOpen]);

  useLayoutEffect(() => {
    if (menuOpen || !restoreMenuFocus.current) return;
    if (mobile) menuButton.current?.focus();
    restoreMenuFocus.current = false;
  }, [mobile, menuOpen]);

  // The trailing fade on the tab strip belongs only when it really spills: otherwise a
  // fully fitted strip would faded its own last label for nothing.
  useLayoutEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    nav.classList.toggle("scrollable", nav.scrollWidth > nav.clientWidth + 1);
  }, [overflow, navFit, view, addonPages.length]);

  const leave = async () => {
    try {
      await signOut();
      onSignedOut();
    } catch (failure) {
      setError((failure as Error).message);
    }
  };

  const handleError = useCallback(
    (message: string) => setError(message),
    [],
  );

  return (
    <div id="app-shell" class={sidebarCollapsed ? "app-shell sidebar-collapsed" : "app-shell"}>
      <div class="sidebar-shade" hidden={!menuOpen} onClick={closeMenu} />
      {sidebarCollapsed && (
        <button
          id="sidebar-reopen"
          class="icon-button sidebar-reopen desktop-only"
          type="button"
          aria-label="Show sidebar"
          title="Show sidebar"
          onClick={() => setSidebarCollapsed(false)}
        >
          <Icon name="chevron" class="icon-flip-left" />
        </button>
      )}
      <Sidebar view={view} open={menuOpen} mobile={mobile} collapsed={sidebarCollapsed} online={online} onClose={closeMenu} onCollapse={() => setSidebarCollapsed(true)} onSignOut={leave} onError={handleError} workspace={workspace} />
      <div class="main-container" inert={mobile && menuOpen}>
        <header class="topbar">
          <div class="topbar-left">
            <button ref={menuButton} id="menu-button" class="icon-button mobile-only" type="button" aria-label="Open navigation" aria-controls="sidebar" aria-expanded={menuOpen} onClick={() => setMenuOpen(true)}>
              <Icon name="menu" />
            </button>
            <span class="breadcrumb-root">Sysmate</span>
            <Icon name="chevron" class="breadcrumb-chevron" />
            <span id="breadcrumb-current" class="breadcrumb-current">{addonPages.find((page) => page.id === openAddon)?.title ?? VIEW_LABELS[view]}</span>
          </div>
          <nav ref={navRef} class={navFit ? `topbar-nav ${navFit}` : "topbar-nav"} role="navigation" aria-label="Places">
            {tabs.map((tab) => (
              <a
                key={tab.key}
                data-key={tab.key}
                class={`placebar-item${tab.active ? " active" : ""}${tab.pinned ? " pinned" : ""}${overflow.includes(tab.key) ? " overflowed" : ""}`}
                href={tab.href}
                title={tab.label}
                data-view={tab.view}
                aria-current={tab.active ? "page" : undefined}
                style={{ "--icon-tint": tab.tint } as Record<string, string>}
              >
                <Icon name={tab.icon} />
                <span>{tab.label}</span>
              </a>
            ))}
          </nav>
          {(() => {
            // The dropdown always sits at the right end: Goals and Made live here by
            // choice, and any tab that no longer fits joins them.
            const hidden = [
              ...secondaryTabs,
              ...tabs.filter((tab) => overflow.includes(tab.key)),
            ];
            const current = hidden.find((tab) => tab.active);
            return (
              <div class={`topbar-more${current ? " has-current" : ""}`}>
                <button
                  id="placebar-more"
                  type="button"
                  class={`placebar-item more-button${current ? " active" : ""}`}
                  aria-haspopup="menu"
                  aria-expanded={moreOpen}
                  style={current ? ({ "--icon-tint": current.tint } as Record<string, string>) : undefined}
                  onClick={() => setMoreOpen(!moreOpen)}
                >
                  {/* Desktop has no breadcrumb, so a folded place names the menu. Phones
                      already name the page beside the menu button, so they just say More. */}
                  <span class="more-current">
                    {current && <Icon name={current.icon} />}
                    {current && <span>{current.label}</span>}
                  </span>
                  <span class="more-count">More ({hidden.length})</span>
                  <Icon name="chevron" class="more-chevron" />
                </button>
                {moreOpen && (
                  <div class="topbar-more-menu" role="menu">
                    {hidden.map((tab) => (
                      <a
                        key={tab.key}
                        role="menuitem"
                        class={`placebar-item${tab.active ? " active" : ""}`}
                        href={tab.href}
                        aria-current={tab.active ? "page" : undefined}
                        style={{ "--icon-tint": tab.tint } as Record<string, string>}
                        onClick={() => setMoreOpen(false)}
                      >
                        <Icon name={tab.icon} />
                        <span>{tab.label}</span>
                      </a>
                    ))}
                  </div>
                )}
              </div>
            );
          })()}
        </header>
        <main class="main-content">
          {error && (
            <p class="field-error" role="alert">
              {error}
            </p>
          )}
          <Views view={view} online={online} workspace={workspace} />
        </main>
      </div>
      {!member && <Welcome workspace={workspace} />}
    </div>
  );
}
