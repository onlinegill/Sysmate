import type { ComponentChildren } from "preact";
import { useCallback, useEffect, useMemo, useState } from "preact/hooks";
import type { PendingApproval, TodayItem, TodayLane, TodaySource, TodayStatus } from "@sysmate/contracts";
import { addTodo, callTodayTool, completeTodo, deleteCard, dismissBriefItem, listPendingApprovals, listTodaySources, saveCard, sessionUser } from "./api";
import { Icon } from "./icon";
import { ConnectAi } from "./connect-ai";
import type { Workspace } from "./workspace";

/**
 * Today is a dispatch board: everything that needs the owner sits in lanes they can clear
 * from here (approve, hand to a bot, open), with server health along the top. Add-ons feed
 * the lanes through their own read-only "today" tool, so nothing private lives in this code.
 */

type SourceFeed = { source: TodaySource; items: TodayItem[]; status: TodayStatus[]; error?: string; loading: boolean };

const LANES: TodayLane[] = ["urgent", "reply"];
const FEED_REFRESH_MS = 120_000;
/** Cards shown per lane; the rest sit behind a link to their add-on, oldest first above it. */
const LANE_CARDS = 8;
const DAY_MS = 24 * 60 * 60 * 1000;

/** An add-on's answer is untrusted text: keep only well-formed fields, and cap the sizes. */
function readFeed(text: string): { items: TodayItem[]; status: TodayStatus[] } {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(text.replace(/^The tool reported an error: /, "").slice(0, 200) || "No answer");
  }
  const record = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  const str = (value: unknown, max: number) => (typeof value === "string" ? value.slice(0, max) : undefined);
  const items = (Array.isArray(record.items) ? record.items : []).slice(0, 100).flatMap((raw): TodayItem[] => {
    const item = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const title = str(item.title, 200);
    if (!title || !LANES.includes(item.lane as TodayLane)) return [];
    return [{
      lane: item.lane as TodayLane,
      title,
      meta: str(item.meta, 160),
      at: typeof item.at === "number" && Number.isFinite(item.at) ? item.at : undefined,
      ask: str(item.ask, 2000),
      action: str(item.action, 24),
      ref: str(item.ref, 200),
    }];
  });
  const states = ["ok", "warn", "bad", "unknown"];
  const status = (Array.isArray(record.status) ? record.status : []).slice(0, 40).flatMap((raw): TodayStatus[] => {
    const entry = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const name = str(entry.name, 60);
    if (!name) return [];
    return [{ name, state: (states.includes(entry.state as string) ? entry.state : "unknown") as TodayStatus["state"], text: str(entry.text, 80) ?? "" }];
  });
  return { items, status };
}

/** "disk 61% · load 1.67" turns into a real meter and a mono chip; anything else in
 *  the line is kept as text. Wording the server status does not recognise stays plain. */
function readMachine(text: string): { disk?: number; load?: string; rest: string } {
  const disk = /disk\s*(\d{1,3})\s*%/i.exec(text);
  const load = /load\s*(\d+(?:\.\d+)?)/i.exec(text);
  if (!disk && !load) return { rest: text.trim() };
  const rest = text
    .split("·", 8)
    .map((part) => part.trim())
    .filter((part) => part && !/^(disk|load)\b/i.test(part))
    .join(" · ");
  return {
    disk: disk ? Math.max(0, Math.min(100, Number(disk[1]))) : undefined,
    load: load?.[1],
    rest,
  };
}

/** "12 m", "3 h", "2 d": how long something has waited. */
function age(at: number | undefined, now: number) {
  if (!at) return "";
  const minutes = Math.max(0, Math.round((now - at) / 60_000));
  if (minutes < 60) return `${minutes} m`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h` : `${Math.round(hours / 24)} d`;
}

const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function Home({ online, workspace }: { online?: boolean; workspace: Workspace }) {
  const { chats, routines, brief, cards, fail, bots, eventCount, activeProfile, goals, media } = workspace;
  // Hand-overs and the ask bar go to the active profile's bot, which carries its tools.
  const bot = bots.find((entry) => entry.profileId === activeProfile);
  const [now, setNow] = useState(() => Date.now());
  const [pending, setPending] = useState<PendingApproval[]>([]);
  const [feeds, setFeeds] = useState<SourceFeed[]>([]);
  const [deciding, setDeciding] = useState<Record<string, boolean>>({});

  // Approvals: cheap, so they follow every live event.
  useEffect(() => {
    let live = true;
    listPendingApprovals().then((items) => live && setPending(items)).catch(() => live && setPending([]));
    return () => { live = false; };
  }, [eventCount, activeProfile]);

  const loadFeeds = useCallback(async () => {
    let sources: TodaySource[] = [];
    try {
      sources = await listTodaySources();
    } catch {
      sources = []; // members cannot reach add-ons; the board still shows their own work
    }
    setFeeds((previous) => sources.map((source) => {
      const old = previous.find((feed) => feed.source.id === source.id);
      return old ? { ...old, source, loading: true } : { source, items: [], status: [], loading: true };
    }));
    // Each add-on on its own, so a slow one never holds up the rest.
    await Promise.all(sources.map(async (source) => {
      try {
        const { text } = await callTodayTool(source.id, source.tool);
        const feed = readFeed(text);
        setFeeds((list) => list.map((entry) => entry.source.id === source.id ? { ...entry, ...feed, error: undefined, loading: false } : entry));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        setFeeds((list) => list.map((entry) => entry.source.id === source.id ? { ...entry, error: message, loading: false } : entry));
      }
    }));
    setNow(Date.now());
  }, []);

  useEffect(() => {
    void loadFeeds();
    const timer = setInterval(() => void loadFeeds(), FEED_REFRESH_MS);
    return () => clearInterval(timer);
  }, [loadFeeds, activeProfile]);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);

  const decide = (approval: PendingApproval, approved: boolean) => {
    setDeciding((state) => ({ ...state, [approval.id]: true }));
    void workspace.decide(approval.id, approved).then((done) => {
      // The event refreshes the list; drop the card once the server has the decision. A failed
      // decision keeps the card, with its buttons back, so it can be tried again.
      if (done) setPending((items) => items.filter((item) => item.id !== approval.id));
      else setDeciding((state) => ({ ...state, [approval.id]: false }));
    });
  };

  const lane = (name: TodayLane) =>
    feeds.flatMap((feed) => feed.items.filter((item) => item.lane === name).map((item) => ({ item, source: feed.source })))
      .sort((a, b) => (a.item.at ?? now) - (b.item.at ?? now));
  const urgent = lane("urgent");
  const reply = lane("reply");
  const status = feeds.flatMap((feed) => feed.status.map((entry) => ({ entry, source: feed.source })));
  const loading = feeds.some((feed) => feed.loading);
  const broken = feeds.filter((feed) => feed.error);

  const botName = (id: string | null) => bots.find((entry) => entry.id === id)?.name;
  // Pages ask a bot to draft text ("You are helping the owner write…"); those chats are tools at
  // work, not jobs, so they stay off the board.
  const helperChat = (title: string) => /^you are helping\b/i.test(title.trim());
  const worked = useMemo(
    () => chats.filter((chat) => chat.botId && !helperChat(chat.title) && (chat.running || now - chat.updatedAt < DAY_MS))
      .sort((a, b) => Number(b.running) - Number(a.running) || b.updatedAt - a.updatedAt),
    [chats, now],
  );
  const open = pending.length + urgent.length + reply.length;

  // One plain sentence on top, so the day reads before it is scanned.
  const summary = useMemo(() => {
    const parts: string[] = [];
    if (pending.length) parts.push(`${plural(pending.length, "request")} waiting for your yes`);
    if (urgent.length) parts.push(`${urgent.length} urgent`);
    if (reply.length) parts.push(`${reply.length} to answer`);
    const sentences = [parts.length ? `${parts.join(", ")}.` : "Nothing is waiting on you."];
    // The status chips below say how the machines are; repeating them here would say
    // the same thing twice, so the words join in only when no chip can speak for it.
    if (!status.length) {
      const trouble = feeds.filter((feed) => feed.error);
      if (trouble.length) sentences.push(trouble.slice(0, 3).map((feed) => `${feed.source.title} could not be checked`).join("; ") + ".");
    }
    const running = worked.filter((chat) => chat.running).length;
    if (worked.length) sentences.push(`Bots worked on ${plural(worked.length, "chat")} today${running ? `, ${running} still running` : ""}.`);
    return sentences.join(" ");
  }, [pending.length, urgent.length, reply.length, status.length, feeds, worked]);

  const today = new Date(now).toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" });

  // Everything below is a presentational read of data the board already loads: no new calls,
  // no new controls. The greeting and shortcuts borrow the owner's name and profile.
  const hour = new Date(now).getHours();
  const greeting = hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
  const ownerName = (sessionUser()?.displayName ?? "").split(/\s+/)[0] || "there";
  const profileName = workspace.profiles.find((item) => item.id === activeProfile)?.name ?? "your workspace";
  const figures: { label: string; value: number; icon: "chat" | "clock" | "check" | "spark" }[] = [
    { label: "Chats", value: chats.length, icon: "chat" },
    { label: "Tasks", value: routines.length, icon: "clock" },
    { label: "Goals", value: goals.length, icon: "check" },
    { label: "Made", value: media.length, icon: "spark" },
  ];
  const until = (at: number) => {
    const minutes = Math.max(0, Math.round((at - now) / 60_000));
    if (minutes < 60) return `${minutes} min`;
    const hours = Math.round(minutes / 60);
    return hours < 48 ? `${hours} hr` : `${Math.round(hours / 24)} d`;
  };
  const whenLabel = (at: number) => new Date(at).toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" });
  const upcoming = routines
    .filter((routine) => routine.enabled && typeof routine.nextRun === "number" && routine.nextRun > now)
    .sort((a, b) => (a.nextRun ?? 0) - (b.nextRun ?? 0))
    .slice(0, 4);

  return (
    <section id="home-view" class="view home-view today" aria-labelledby="home-title">
      <header class="today-head">
        <div class="today-head-copy">
          <div class="today-date-badge">
            <span class={`dot pulse-dot ${online === undefined ? "state-idle-dot" : online ? "state-good-dot" : "state-bad-dot"}`} aria-hidden="true" />
            <span class="today-date-text">{today}</span>
            <span class="today-status-sep">·</span>
            <span class="today-status-text" aria-live="polite">{online === undefined ? "Checking connection" : online ? "Host connected" : "Host offline"}</span>
          </div>
          <h1 id="home-title">
            {greeting}, <span class="studio-name">{ownerName}</span>
          </h1>
          <p class="studio-subtitle">Sessions, chats, notes and work in {profileName}</p>
          <div class="today-summary-wrap">
            <div class="today-badges">
              {urgent.length > 0 && <span class="badge-count badge-urgent">{urgent.length} urgent</span>}
              {reply.length > 0 && <span class="badge-count badge-reply">{reply.length} to answer</span>}
              {pending.length > 0 && <span class="badge-count badge-pending">{pending.length} pending approval</span>}
            </div>
            <p class="today-summary">{summary}</p>
          </div>
        </div>
        <button id="today-refresh" class="button button-soft today-refresh" type="button" onClick={() => void loadFeeds()} disabled={loading} aria-label="Check everything again">
          <Icon name="refresh" />
          <span>{loading ? "Checking…" : "Refresh"}</span>
        </button>
      </header>

      {workspace.needsModel && <ConnectAi />}

      <div class="studio-figures" aria-label="Workspace at a glance">
        {figures.map((figure) => (
          <div class="studio-figure" key={figure.label}>
            <span class="studio-figure-icon"><Icon name={figure.icon} /></span>
            <span class="studio-figure-value">{figure.value}</span>
            <span class="studio-figure-label">{figure.label}</span>
          </div>
        ))}
      </div>

      <section class="studio-upnext" aria-label="Up next">
        <div class="studio-upnext-head">
          <span class="studio-upnext-title"><Icon name="calendar" /> Up next</span>
          <span class="studio-upcard-when">Upcoming automations</span>
        </div>
        {upcoming.length ? (
          <div class="studio-upnext-rows">
            {upcoming.map((routine) => (
              <div class="studio-upcard" key={routine.id}>
                <span class="studio-upcard-time">{new Date(routine.nextRun ?? now).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</span>
                <span class="studio-upcard-when">{whenLabel(routine.nextRun ?? now)}</span>
                <span class="studio-upcard-title">{routine.name}</span>
                <span class="studio-upcard-foot">Starts in {until(routine.nextRun ?? now)}</span>
              </div>
            ))}
          </div>
        ) : (
          <p class="studio-upnext-empty">Nothing is scheduled in the next while.</p>
        )}
      </section>

      <nav class="studio-pills" aria-label="Workspace shortcuts">
        <a class="studio-pill active" href="#/home">All <em>{open + worked.length}</em></a>
        <a class="studio-pill" href="#/chat">Chats <em>{chats.length}</em></a>
        <a class="studio-pill" href="#/automations">Automations <em>{routines.length}</em></a>
        <a class="studio-pill" href="#/goals">Goals <em>{goals.length}</em></a>
        <a class="studio-pill" href="#/media">Made <em>{media.length}</em></a>
        <span class="studio-pill-spacer" />
        <a class="studio-pill" href="#/activity">Activity</a>
      </nav>

      {status.length > 0 && (
        <ul class="today-strip" aria-label="Servers and services">
          {status.map(({ entry, source }) => {
            const read = readMachine(entry.text);
            const isTicket = /ticket/i.test(entry.name);
            const isServer = read.disk !== undefined || read.load !== undefined;
            const dotState = entry.state === "warn" ? "wait" : entry.state === "bad" ? "bad" : entry.state === "ok" ? "good" : "idle";
            const stateLabel = entry.state === "warn" ? "Needs attention" : entry.state === "bad" ? "Unhealthy" : entry.state === "ok" ? "Healthy" : "Status unknown";
            return (
              <li key={`${source.id}-${entry.name}`} class={`strip-chip strip-${entry.state} ${isTicket ? "chip-tickets" : isServer ? "chip-server" : ""}`}>
                <a href={source.page ? `#/addon/${source.id}` : undefined} title={`${entry.name}: ${entry.text}`}>
                  <div class="strip-header">
                    <span class="strip-header-left">
                      <span class={`strip-icon-box ${entry.state}`}>
                        <Icon name={isTicket ? "ticket" : isServer ? "server" : "activity"} />
                      </span>
                      <strong>{entry.name}</strong>
                      <span class="sr-only">{stateLabel}</span>
                    </span>
                    <span class={`dot status-dot state-${dotState}-dot`} aria-hidden="true" />
                  </div>
                  {isTicket ? (
                    <div class="strip-ticket-body">
                      <span class="strip-ticket-primary">{entry.text.split("(")[0]?.trim() || entry.text}</span>
                      {entry.text.includes("(") && (
                        <span class="strip-ticket-details">
                          {entry.text.match(/\((.*?)\)/)?.[1] || ""}
                        </span>
                      )}
                    </div>
                  ) : (
                    <div class="strip-metrics-body">
                      {read.disk !== undefined && (
                        <div class="strip-metric-row">
                          <span class="strip-metric-label">Disk</span>
                          <span class={`strip-gauge ${read.disk >= 90 ? "level-bad" : read.disk >= 70 ? "level-warn" : "level-ok"}`}>
                            <i style={{ width: `${read.disk}%` }} />
                          </span>
                          <span class="strip-metric-val">{read.disk}%</span>
                        </div>
                      )}
                      {read.load !== undefined && (
                        <div class="strip-metric-row">
                          <span class="strip-metric-label">Load</span>
                          <span class={`strip-load-tag ${Number(read.load) > 2 ? "load-high" : ""}`}>{read.load}</span>
                        </div>
                      )}
                      {read.rest && <div class="strip-more">{read.rest}</div>}
                    </div>
                  )}
                </a>
              </li>
            );
          })}
        </ul>
      )}

      {broken.length > 0 && (
        <p class="today-note" role="status">
          <Icon name="alert" />
          {broken.map((feed) => `${feed.source.title} could not be checked (${feed.error})`).join(" · ")}
        </p>
      )}

      <Ask workspace={workspace} botId={bot?.id} botName={bot?.name} />

      <div class="today-board">
        <Lane title="Approve" tone="wait" count={pending.length} empty="No requests waiting.">
          {pending.map((approval) => (
            <article class="today-card compact" key={approval.id}>
              <div class="card-main">
                <div class="card-title-row">
                  <h3 class="card-title">{approval.summary}</h3>
                  <span class="card-age">{age(approval.createdAt, now)}</span>
                </div>
                {approval.detail && <p class="card-detail mono" title={approval.detail}>{approval.detail}</p>}
                <div class="card-sub-row">
                  <span class="card-source-tag">
                    <span class="card-source-name">{botName(approval.botId) ?? approval.chatTitle}</span>
                  </span>
                  <div class="card-actions">
                    <button class="button lane-go compact-btn" type="button" disabled={deciding[approval.id]} onClick={() => decide(approval, true)}>Approve</button>
                    <button class="button button-soft compact-btn" type="button" disabled={deciding[approval.id]} onClick={() => decide(approval, false)}>Deny</button>
                    <a class="text-action compact-btn" href={`#/chat/${approval.chatId}`}>Chat</a>
                  </div>
                </div>
              </div>
            </article>
          ))}
        </Lane>

        {[{ name: "urgent" as const, title: "Urgent", tone: "bad", list: urgent, stale: 4, empty: "Nothing urgent." },
          { name: "reply" as const, title: "Reply", tone: "info", list: reply, stale: 24, empty: "Nobody is waiting on an answer." }].map((group) => (
          <Lane key={group.name} title={group.title} tone={group.tone} count={group.list.length} empty={loading && !group.list.length ? "Checking…" : group.empty}>
            {group.list.slice(0, LANE_CARDS).map(({ item, source }, index) => {
              const waited = item.at ? (now - item.at) / 3_600_000 : 0;
              const matchTitle = /^([A-Z0-9]+-\d+)\s*·\s*(.*)$/.exec(item.title);
              return (
                <article class="today-card compact" key={`${source.id}-${index}-${item.title}`}>
                  <div class="card-main">
                    <div class="card-title-row">
                      <h3 class="card-title">
                        {matchTitle ? (
                          <>
                            <span class="card-ticket-id">{matchTitle[1]}</span>
                            <span class="card-ticket-text">{matchTitle[2]}</span>
                          </>
                        ) : (
                          item.title
                        )}
                      </h3>
                      <span class={waited >= group.stale ? "card-age stale" : "card-age"}>{age(item.at, now)}</span>
                    </div>
                    <div class="card-sub-row">
                      <span class="card-source-tag">
                        <span class="card-source-name">{source.title}</span>
                        {item.meta && <span class="card-source-meta">{item.meta}</span>}
                      </span>
                      <div class="card-actions">
                        {item.ask && bot && (
                          <button class="button lane-go compact-btn" type="button" title={item.action ?? `Hand to ${bot.name}`} onClick={() => void workspace.send(item.ask as string, { botId: bot.id })}>
                            <Icon name="spark" />
                            <span>{item.action ? item.action.replace(/^Hand to\s+/i, "") : bot.name}</span>
                          </button>
                        )}
                        {source.page && (
                          <a class="button button-soft card-open-link compact-btn" title="Open in Add-on" href={`#/addon/${source.id}${item.ref ? `/${encodeURIComponent(item.ref)}` : ""}`}>
                            Open
                          </a>
                        )}
                      </div>
                    </div>
                  </div>
                </article>
              );
            })}
            {group.list.length > LANE_CARDS && (() => {
              const rest = group.list.slice(LANE_CARDS);
              const home = rest.find(({ source }) => source.page)?.source;
              const label = home ? `${rest.length} more in ${home.title}` : `${rest.length} more`;
              return home ? <a class="lane-more" href={`#/addon/${home.id}`}>{label} <Icon name="chevron" /></a> : <p class="lane-more">{label}</p>;
            })()}
          </Lane>
        ))}

        <Lane title="Bots today" tone="good" count={worked.length} empty="No bot work in the last day.">
          {worked.slice(0, 8).map((chat) => (
            <a class="today-card compact card-link" key={chat.id} href={`#/chat/${chat.id}`}>
              <div class="card-main">
                <div class="card-title-row">
                  <h3 class="card-title">{chat.title}</h3>
                  {chat.running ? <span class="pill pill-run">running</span> : <span class="card-age">{clock(chat.updatedAt)}</span>}
                </div>
                <div class="card-sub-row">
                  <span class="card-source-tag">
                    <span class="card-source-name">{botName(chat.botId) ?? "Bot"}</span>
                  </span>
                </div>
              </div>
            </a>
          ))}
        </Lane>
      </div>

      <div class="today-lower">
        <Todos brief={brief} fail={fail} />
        <section class="today-panel" aria-labelledby="next-title">
          <div class="block-head">
            <h2 id="next-title">Coming up</h2>
            <a class="text-action" href="#/automations">Automations <Icon name="chevron" /></a>
          </div>
          {(() => {
            const next = routines.filter((r) => r.enabled && r.nextRun).sort((a, b) => (a.nextRun ?? 0) - (b.nextRun ?? 0)).slice(0, 5);
            return next.length === 0 ? <p class="host-empty">Nothing scheduled.</p> : (
              <ul class="next-rows">
                {next.map((r) => (
                  <li key={r.id}>
                    <time class="mono">{new Date(r.nextRun as number).toDateString() === new Date(now).toDateString()
                      ? clock(r.nextRun as number)
                      : new Date(r.nextRun as number).toLocaleDateString([], { weekday: "short", hour: "numeric", minute: "2-digit" })}</time>
                    <span>{r.name}{r.botId && botName(r.botId) ? <small> · {botName(r.botId)}</small> : null}</span>
                  </li>
                ))}
              </ul>
            );
          })()}
        </section>
        <Pinned cards={cards} fail={fail} />
      </div>
    </section>
  );
}

function Lane({ title, tone, count, empty, children }: { title: string; tone: string; count: number; empty: string; children: ComponentChildren }) {
  const id = `lane-${title.toLowerCase().replace(/\W+/g, "-")}`;
  return (
    <section class={`today-lane tone-${tone}`} aria-labelledby={id}>
      <header class="lane-header">
        <h2 id={id}><span class="lane-mark" aria-hidden="true" />{title}</h2>
        <span class="lane-count">{count}</span>
      </header>
      <div class="lane-items">
        {count === 0 ? <p class="lane-empty">{empty}</p> : children}
      </div>
    </section>
  );
}

function Ask({ workspace, botId, botName }: { workspace: Workspace; botId?: string; botName?: string }) {
  const [ask, setAsk] = useState("");
  return (
    <form
      class="composer today-ask"
      onSubmit={(event) => {
        event.preventDefault();
        const text = ask.trim();
        if (!text) return;
        // Reuse the bot's chat when there is one, so a quick ask does not start a new thread.
        const existing = botId ? workspace.chats.find((chat) => chat.botId === botId) : undefined;
        const target = botId ? (existing ? { chatId: existing.id } : { botId }) : undefined;
        void workspace.send(text, target).then((ok) => ok && setAsk(""));
      }}
    >
      <label class="sr-only" for="home-ask">Ask {botName ?? "Sysmate"} to do something</label>
      <div class="ask-bot-chip" title={botName ?? "Sysmate"}>
        <Icon name="spark" />
        <span>{botName ?? "Sysmate"}</span>
      </div>
      <input
        id="home-ask"
        class="composer-input ask-input"
        placeholder={`Ask ${botName ?? "Sysmate"} to do something…`}
        maxLength={4000}
        value={ask}
        onInput={(event) => setAsk(event.currentTarget.value)}
      />
      <button id="home-send" class="composer-send ask-send-btn" type="submit" aria-label="Send" disabled={!ask.trim()}>
        <Icon name="arrow" />
      </button>
    </form>
  );
}

function Todos({ brief, fail }: { brief: Workspace["brief"]; fail: Workspace["fail"] }) {
  const [title, setTitle] = useState("");
  const todos = brief.filter((item) => item.kind === "todo");
  return (
    <section class="today-panel" aria-labelledby="todo-title">
      <div class="block-head"><h2 id="todo-title">To do</h2></div>
      <form class="todo-add" onSubmit={(event) => { event.preventDefault(); addTodo(title).then(() => setTitle("")).catch(fail); }}>
        <input id="todo-input" class="todo-input" aria-label="Add a to-do" placeholder="Add a to-do" maxLength={200} value={title} onInput={(event) => setTitle(event.currentTarget.value)} />
        <button class="icon-button todo-go" type="submit" disabled={!title.trim()} aria-label="Add to-do"><Icon name="plus" /></button>
      </form>
      {todos.length === 0 ? <p class="host-empty">Nothing listed.</p> : (
        <ul class="todo-list">
          {todos.map((item) => (
            <li key={item.id}>
              <label>
                <input type="checkbox" aria-label={`Complete ${item.title}`} onChange={() => completeTodo(item.id).catch(fail)} />
                <span>{item.title}</span>
              </label>
              <button class="ghost-icon" type="button" aria-label={`Remove ${item.title}`} onClick={() => dismissBriefItem(item.id).catch(fail)}><Icon name="close" /></button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Pinned({ cards, fail }: { cards: Workspace["cards"]; fail: Workspace["fail"] }) {
  const [adding, setAdding] = useState(false);
  const [cardTitle, setCardTitle] = useState("");
  const [cardText, setCardText] = useState("");
  return (
    <section class="today-panel" aria-labelledby="cards-title">
      <div class="block-head">
        <h2 id="cards-title">Pinned</h2>
        <button id="add-card" class="text-action" type="button" onClick={() => setAdding(!adding)}>{adding ? "Cancel" : "Add a card"}</button>
      </div>
      {adding && (
        <form class="card-form" onSubmit={(event) => { event.preventDefault(); saveCard({ title: cardTitle, text: cardText, style: "text" }).then(() => { setCardTitle(""); setCardText(""); setAdding(false); }).catch(fail); }}>
          <input id="card-title" class="dialog-input" aria-label="Card title" placeholder="Title" maxLength={120} value={cardTitle} onInput={(event) => setCardTitle(event.currentTarget.value)} />
          <textarea id="card-text" class="dialog-input" aria-label="Card text" placeholder="What should this card say?" rows={3} maxLength={4000} value={cardText} onInput={(event) => setCardText(event.currentTarget.value)} />
          <div><button class="button button-soft button-small" type="submit" disabled={!cardTitle.trim()}>Save card</button></div>
        </form>
      )}
      {cards.length === 0 && !adding ? <p class="host-empty">Pin notes here to keep them in view.</p> : (
        <ul class="pinned-grid">
          {cards.map((card) => (
            <li key={card.id} class="pinned-card">
              <strong>{card.title}</strong>
              {card.style === "list" && card.rows.length > 0
                ? <ul>{card.rows.map((row, index) => <li key={index}>{row}</li>)}</ul>
                : card.text && <p>{card.text}</p>}
              <button class="ghost-icon" type="button" aria-label={`Remove ${card.title}`} title="Remove card" onClick={() => deleteCard(card.id).catch(fail)}><Icon name="close" /></button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
