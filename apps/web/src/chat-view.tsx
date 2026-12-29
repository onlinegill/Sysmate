import type { Approval, BrowserStep, Message, ToolCall } from "@sysmate/contracts";
import type { JSX } from "preact";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "preact/hooks";
import { doneBrowserControl, getInsights, openBrowser, setChatModel, takeBrowserControl } from "./api";
import { BrowserLivePicture, BrowserPanel } from "./browser-view";
import { BotFace } from "./bot-face";
import { FolderDialog } from "./folder-dialog";
import { Icon } from "./icon";
import { ConnectAi } from "./connect-ai";
import { Markdown } from "./markdown";
import { speak, speechInputSupported, startDictation, type Dictation } from "./voice";
import type { Workspace } from "./workspace";

const NEAR_BOTTOM_PX = 96;

const STATUS_NOTES: Partial<Record<Message["status"], string>> = {
  stopped: "Stopped.",
  interrupted: "This reply was interrupted.",
};

const APPROVAL_NOTES: Record<Exclude<Approval["status"], "pending">, string> = {
  auto: "Allowed automatically",
  approved: "Allowed",
  denied: "Denied",
  expired: "Expired without an answer",
};

function formatMeta(message: Message) {
  const tokens = (message.inputTokens ?? 0) + (message.outputTokens ?? 0);
  const time = new Date(message.createdAt).toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  });
  return [
    message.model,
    message.durationMs === null ? null : `${(message.durationMs / 1000).toFixed(1)}s`,
    tokens ? `${tokens.toLocaleString()} tokens` : null,
    time,
  ].filter(Boolean).join(" · ");
}

type Decide = (approved: boolean, always?: "chat" | "bot") => void;

function ApprovalCard({ approval, onDecide }: { approval: Approval; onDecide: Decide }) {
  return (
    <div class="approval-card" data-status={approval.status}>
      <div class="approval-head">
        <span class="approval-icon"><Icon name="lock" /></span>
        <strong>{approval.status === "pending" ? `Allow Sysmate to: ${approval.summary}?` : approval.summary}</strong>
      </div>
      <pre class="approval-detail">{approval.detail}</pre>
      {approval.status === "pending" ? (
        <div class="approval-actions">
          <button class="button button-soft button-small" type="button" onClick={() => onDecide(false)}>Deny</button>
          <button class="button button-soft button-small" type="button" data-always="bot" hidden={!approval.botId} onClick={() => onDecide(true, "bot")}>Always allow for this bot</button>
          <button class="button button-soft button-small" type="button" data-always="chat" onClick={() => onDecide(true, "chat")}>Always allow in this chat</button>
          <button class="button button-primary button-small" type="button" onClick={() => onDecide(true)}>Allow once</button>
        </div>
      ) : (
        <p class="approval-result">{APPROVAL_NOTES[approval.status]}</p>
      )}
    </div>
  );
}

/** A collapsible row that groups several already-resolved tool calls into one line. */
function ResolvedApprovals({ approvals }: { approvals: Approval[] }) {
  const [open, setOpen] = useState(false);
  const status = approvals[0]?.status ?? "approved";
  const label = status === "pending" ? "" : APPROVAL_NOTES[status] ?? "";
  return (
    <div class="approval-card approval-group" data-status={status}>
      <button type="button" class="approval-group-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span class="approval-icon"><Icon name="lock" /></span>
        <strong>{approvals.length} tool {approvals.length === 1 ? "call" : "calls"} · {label}</strong>
        <Icon name="chevron" class={open ? "icon-flip-left" : ""} />
      </button>
      {open && (
        <div class="approval-group-body">
          {approvals.map((a) => (
            <div class="approval-group-row" key={a.id}>
              <strong>{a.summary}</strong>
              {a.detail && <pre class="approval-detail">{a.detail}</pre>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** Renders approvals: pending ones as full action cards, resolved ones grouped and collapsed. */
function ApprovalList({ approvals, onDecide }: {
  approvals: Approval[];
  onDecide: (id: string, approved: boolean, always?: "chat" | "bot") => void;
}) {
  const pending = approvals.filter((a) => a.status === "pending");
  const groups: Approval[][] = [];
  for (const a of approvals) {
    if (a.status === "pending") continue;
    const last = groups[groups.length - 1];
    if (last && a.status === (last[0]?.status ?? "")) last.push(a);
    else groups.push([a]);
  }
  return (
    <>
      {groups.map((g, i) => {
        const single = g.length === 1 ? g[0] : undefined;
        return single ? (
          <ApprovalCard key={single.id} approval={single} onDecide={(approved, always) => onDecide(single.id, approved, always)} />
        ) : (
          <ResolvedApprovals key={i} approvals={g} />
        );
      })}
      {pending.map((a) => (
        <ApprovalCard key={a.id} approval={a} onDecide={(approved, always) => onDecide(a.id, approved, always)} />
      ))}
    </>
  );
}

const isBrowserCall = (call: ToolCall) => call.name.startsWith("browser_");

const STEP_NAMES: Record<string, [doing: string, done: string]> = {
  browser_open: ["Opening a page", "Opened a page"],
  browser_snapshot: ["Reading the page", "Read the page"],
  browser_click: ["Clicking", "Clicked"],
  browser_click_at: ["Clicking", "Clicked"],
  browser_click_text: ["Clicking", "Clicked"],
  browser_keys: ["Pressing keys", "Pressed keys"],
  browser_type: ["Typing", "Typed"],
  browser_sign_in: ["Signing in", "Signed in"],
  browser_totp: ["Entering 2FA code", "Entered 2FA code"],
};

function stepName(call: ToolCall, step?: BrowserStep) {
  const [doing, done] = STEP_NAMES[call.name] ?? ["Using the browser", "Used the browser"];
  if (!step) return `${doing}…`;
  return step.ok ? done : `${doing} failed`;
}

const siteOf = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
};

/** The owner's chosen browser card size, shared by every card, so a resize sticks. */
const CARD_SIZE_KEY = "sysmate.browserCard.size";
const savedCardSize = (): { width?: string; height?: string } => {
  try {
    const raw = JSON.parse(localStorage.getItem(CARD_SIZE_KEY) ?? "{}") as { width?: unknown; height?: unknown };
    const px = (value: unknown) => (typeof value === "number" && value >= 200 && value <= 4000 ? `${Math.round(value)}px` : undefined);
    return { width: px(raw.width), height: px(raw.height) };
  } catch {
    return {}; // storage blocked: the default size
  }
};

/**
 * Drag the card's lower-right corner to make it bigger or smaller. The browser sets the size
 * inline as you drag; it is kept for the next cards. Taking control uses the full width.
 */
function useResizableCard(card: { current: HTMLElement | null }, fixed: boolean) {
  useLayoutEffect(() => {
    const element = card.current;
    if (!element) return;
    if (fixed) {
      element.style.width = "";
      element.style.height = "";
      return;
    }
    const size = savedCardSize();
    if (size.width) element.style.width = size.width;
    if (size.height) element.style.height = size.height;
    let timer = 0;
    const observer = new ResizeObserver(() => {
      // Only a drag sets these inline; the layout alone never does.
      if (!element.style.width && !element.style.height) return;
      clearTimeout(timer);
      timer = window.setTimeout(() => {
        try {
          localStorage.setItem(CARD_SIZE_KEY, JSON.stringify({ width: element.offsetWidth, height: element.offsetHeight }));
        } catch {
          // the size still applies to this card
        }
      }, 300);
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
      clearTimeout(timer);
    };
  }, [card, fixed]);
}

/** One card for a run of browser steps: live while the bot works, a saved picture afterwards. */
function BrowserCard({ calls, steps, active, workspace }: {
  calls: ToolCall[];
  steps: Map<string, BrowserStep>;
  active: boolean;
  workspace: Workspace;
}) {
  const [showSteps, setShowSteps] = useState(false);
  const [chosen, setChosen] = useState<string>();
  const session = workspace.browsers.at(-1);
  const controlling = Boolean(session?.ownerControl);
  const [mine, setMine] = useState(false);
  const last = calls.at(-1) as ToolCall;
  const finished = calls.map((call) => steps.get(call.id)).filter((step): step is BrowserStep => Boolean(step));
  const pictured = chosen ? steps.get(chosen) : finished.filter((step) => step.image).at(-1);
  const failed = finished.at(-1)?.ok === false;
  // Stay on the live stream across the whole run so the canvas never unmounts between steps.
  const live = active && Boolean(session) && !chosen;
  const newest = finished.at(-1);
  const [starting, setStarting] = useState(false);
  const [startUrl, setStartUrl] = useState<string>();
  // The bot's browser closes when Sysmate restarts. Taking control then starts a fresh one on the
  // page the card shows, so the button never turns into a trip to the Browser page.
  const take = async () => {
    try {
      if (session) {
        setMine(true);
        await takeBrowserControl(session.id);
        return;
      }
      setStarting(true);
      const fresh = await openBrowser();
      setStartUrl(newest?.url);
      setMine(true);
      await takeBrowserControl(fresh.id);
    } catch (failure) {
      setMine(false);
      workspace.fail(failure);
    } finally {
      setStarting(false);
    }
  };
  const done = () => {
    setMine(false);
    if (session) void doneBrowserControl(session.id).catch(workspace.fail);
  };
  const card = useRef<HTMLElement>(null);
  useResizableCard(card, mine && controlling);
  return (
    <section ref={card} class={`browser-card${mine && controlling ? " controlling" : ""}`} aria-label="Browser">
      <header class="browser-card-head">
        <span class="browser-card-icon"><Icon name="globe" /></span>
        <span class="browser-card-text">
          <strong>Browser</strong>
          <span>{stepName(last, steps.get(last.id))}{newest?.url ? ` · ${siteOf(newest.url)}` : ""}</span>
        </span>
        {/* The controls ride in the header row, so the picture gets the card's height. */}
        <span class="browser-card-actions">
          {calls.length > 1 && (
            <button type="button" class="button button-soft button-small" aria-expanded={showSteps} onClick={() => setShowSteps(!showSteps)}>
              {calls.length} steps <Icon name="chevron" />
            </button>
          )}
          {mine && controlling
            ? <button type="button" class="button button-primary button-small" onClick={done}>Done</button>
            : <button type="button" class="button button-soft button-small" disabled={starting} onClick={() => void take()}>{starting ? "Starting…" : "Take control"}</button>}
        </span>
        {active ? <span class="browser-card-spinner" role="status" aria-label="Working" /> : (
          <span class={failed ? "browser-card-state failed" : "browser-card-state"}><Icon name={failed ? "alert" : "check"} /></span>
        )}
      </header>
      {mine && controlling && session ? (
        <div class="browser-card-control"><BrowserPanel id={session.id} firstUrl={startUrl} onClose={done} /></div>
      ) : (
        <div class="browser-card-frame">
          {live && session ? <BrowserLivePicture id={session.id} fallback={pictured} /> : pictured?.image ? (
            <img class="browser-card-picture" alt={pictured.title || "Browser page"} src={`data:image/jpeg;base64,${pictured.image}`} />
          ) : <div class="browser-card-skeleton">{active ? "" : <span>No picture was saved for this step.</span>}</div>}
          {active && <span class="browser-card-live">Live</span>}
        </div>
      )}
      {showSteps && (
        <ol class="browser-card-steps">
          {calls.map((call) => {
            const step = steps.get(call.id);
            return (
              <li key={call.id}>
                <button type="button" class={chosen === call.id ? "selected" : ""} disabled={!step?.image} onClick={() => setChosen(chosen === call.id ? undefined : call.id)}>
                  <span>{stepName(call, step)}</span>
                  {step?.url && <small>{siteOf(step.url)}</small>}
                </button>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}

function ChatMessage({ message }: {
  message: Message;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number>();
  useEffect(() => () => clearTimeout(timer.current), []);
  const fromUser = message.role === "user";
  const author = message.author ?? "Sysmate";
  const note = STATUS_NOTES[message.status];
  const empty = !message.content && !message.error && !note;
  if (empty) return null;
  const copyMessage = async () => {
    try {
      await navigator.clipboard.writeText(message.content);
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard blocked in insecure context.
    }
  };
  return (
    <article class={`chat-message chat-message-${fromUser ? "user" : "assistant"}`}>
      <div class="chat-message-avatar">{fromUser ? "You" : author.slice(0, 1).toUpperCase()}</div>
      <div class="chat-message-content">
        <div class="chat-message-head">
          <div class="chat-message-label">{fromUser ? "You" : author}</div>
          {!fromUser && message.content && (
            <button
              type="button"
              class="chat-msg-copy"
              aria-label={copied ? "Copied reply" : "Copy reply"}
              title={copied ? "Copied" : "Copy reply"}
              onClick={() => void copyMessage()}
            >
              <Icon name={copied ? "check" : "copy"} />
              <span>{copied ? "Copied" : "Copy"}</span>
            </button>
          )}
        </div>
        <div class="chat-message-markdown"><Markdown text={message.content} /></div>
        {message.error && <p class="field-error" role="alert">{message.error}</p>}
        {note && <p class="chat-message-note">{note}</p>}
        {!fromUser && message.status === "complete" && <p class="chat-message-meta">{formatMeta(message)}</p>}
      </div>
    </article>
  );
}

function ConfirmDialog(props: {
  title: string;
  text: string;
  action: string;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => dialog.current?.showModal(), []);
  return (
    <dialog ref={dialog} class="app-dialog" aria-labelledby={titleId} onClose={props.onClose}>
      <h2 id={titleId}>{props.title}</h2>
      <p class="dialog-description">{props.text}</p>
      <div class="dialog-actions">
        <button type="button" class="button button-soft" onClick={props.onClose}>Cancel</button>
        <button type="button" class="button button-primary" onClick={() => { props.onConfirm(); props.onClose(); }}>{props.action}</button>
      </div>
    </dialog>
  );
}

function Composer({ workspace, running, partner, showJump, onJump }: {
  workspace: Workspace;
  running: boolean;
  partner?: string;
  showJump: boolean;
  onJump: () => void;
}) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [listening, setListening] = useState(false);
  const dictation = useRef<Dictation>();
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const canDictate = workspace.settings?.["sysmate.voice.input"] === "on" && speechInputSupported();

  const toggleDictation = () => {
    if (dictation.current) {
      dictation.current.stop();
      return;
    }
    const before = text;
    dictation.current = startDictation(
      (spoken) => setText(before ? `${before} ${spoken}` : spoken),
      () => {
        dictation.current = undefined;
        setListening(false);
      },
    );
    setListening(Boolean(dictation.current));
  };

  const toggleDictationRef = useRef(toggleDictation);
  toggleDictationRef.current = toggleDictation;

  useEffect(() => {
    if (!canDictate) return undefined;
    const shortcut = (event: KeyboardEvent) => {
      if (event.ctrlKey && event.shiftKey && event.key.toLowerCase() === "m") {
        event.preventDefault();
        toggleDictationRef.current();
      }
    };
    addEventListener("keydown", shortcut);
    return () => removeEventListener("keydown", shortcut);
  }, [canDictate]);

  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, [text]);

  // A slash command's answer is information, not an error: a quiet note above the box.
  const [info, setInfo] = useState<string>();
  const say = (message: string) => setInfo(message);

  // Slash commands are answered here, never sent to the model: /new fresh session,
  // /model [name] set this chat's model, /stop stop the reply, /clear empty the chat,
  // /usage this chat's token use, /help list them. Unknown slash text is a message.
  const runSlash = async (message: string): Promise<boolean> => {
    const [command, ...rest] = message.slice(1).split(/\s+/);
    const name = (command ?? "").toLowerCase();
    const arg = rest.join(" ");
    if (name === "new") {
      // The open chat's own bot or team; the address only names it before the chat exists.
      const hash = location.hash;
      const open = workspace.chatId ? workspace.chats.find((entry) => entry.id === workspace.chatId) : undefined;
      const team = open?.teamId ?? /team=([\w-]+)/.exec(hash)?.[1];
      const bot = open?.botId ?? /bot=([\w-]+)/.exec(hash)?.[1];
      location.hash = team ? `#/chat?team=${team}&new=1` : bot ? `#/chat?bot=${bot}&new=1` : "#/chat?new=1";
      return true;
    }
    if (name === "stop") {
      workspace.stop();
      return true;
    }
    if (name === "clear") {
      workspace.clear();
      return true;
    }
    if (name === "help") {
      say("Commands: /new fresh session · /model [name] choose model · /status this chat at a glance · /stop stop reply · /clear empty this chat · /usage token use here · /insights [days] recent work · /help this list");
      return true;
    }
    if (name === "status") {
      let inside = 0;
      let answer = 0;
      for (const entry of workspace.messages) {
        inside += entry.inputTokens ?? 0;
        answer += entry.outputTokens ?? 0;
      }
      const chat = workspace.chatId ? workspace.chats.find((entry) => entry.id === workspace.chatId) : undefined;
      say(
        `Host: ${workspace.live ? "connected" : "reconnecting"} · Model: ${chat?.model ?? workspace.model ?? "(default)"} · Bots: ${workspace.bots.filter((bot) => bot.profileId === workspace.activeProfile).length} · This chat: ${inside.toLocaleString()} in · ${answer.toLocaleString()} out`,
      );
      return true;
    }
    if (name === "usage") {
      let inside = 0;
      let answer = 0;
      for (const entry of workspace.messages) {
        inside += entry.inputTokens ?? 0;
        answer += entry.outputTokens ?? 0;
      }
      say(inside || answer
        ? `This chat: ${inside.toLocaleString()} in · ${answer.toLocaleString()} out · ${(inside + answer).toLocaleString()} total`
        : "Nothing sent yet, so there is no token use to add up.");
      return true;
    }
    if (name === "insights") {
      const span = (arg || "7").toLowerCase();
      const parsed = Number(span);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 90) {
        say("Use /insights with a number of days, like /insights 30 (1–90).");
        return true;
      }
      try {
        const summary = await getInsights(parsed);
        const days = parsed;
        if (!summary.replies && !summary.approvalsAsked) {
          say(`Nothing in the last ${days} ${days === 1 ? "day" : "days"} yet.`);
          return true;
        }
        const parts = [
          `${summary.replies} ${summary.replies === 1 ? "reply" : "replies"} across ${summary.chatsActive} ${summary.chatsActive === 1 ? "chat" : "chats"}`,
          `${summary.tokensIn.toLocaleString()} in · ${summary.tokensOut.toLocaleString()} out`,
        ];
        if (summary.approvalsAsked) {
          parts.push(`${summary.approvalsAsked} approvals asked (${summary.approvalsApproved} yes, ${summary.approvalsDenied} no, ${summary.approvalsAuto} auto)`);
        }
        if (summary.approvalsPending) parts.push(`${summary.approvalsPending} still waiting`);
        say(`Past ${days} ${days === 1 ? "day" : "days"}: ${parts.join(" · ")}`);
      } catch (failure) {
        workspace.fail(failure);
      }
      return true;
    }
    if (name === "model") {
      const chatId = workspace.chatId;
      if (!chatId) {
        say("Start the chat first, then /model names its model.");
        return true;
      }
      const chat = workspace.chats.find((entry) => entry.id === chatId);
      const available = workspace.models.models;
      if (!arg) {
        say(`Model now: ${chat?.model ?? workspace.model ?? workspace.models.defaultModel ?? "(default)"}. Available: ${available.join(", ") || "none yet"}. Type /model <name>.`);
        return true;
      }
      const match = available.find((model) => model.toLowerCase() === arg.toLowerCase()) ?? available.find((model) => model.toLowerCase().endsWith(arg.toLowerCase()));
      if (!match) {
        say(`"${arg}" is not an available model. Available: ${available.join(", ") || "none yet"}.`);
        return true;
      }
      try {
        // The server publishes chat.updated, so the header follows on its own.
        await setChatModel(chatId, match);
      } catch (failure) {
        workspace.fail(failure);
      }
      return true;
    }
    return false;
  };

  // While the bot works, a message joins its work (it reads it on its next step); Stop is its
  // own button, so typing never ends the run.
  const submit = async () => {
    const message = text.trim();
    if (!message || sending) return;
    setInfo(undefined);
    if (message.startsWith("/") && (await runSlash(message))) {
      setText("");
      return;
    }
    setSending(true);
    if (await workspace.send(message)) setText("");
    setSending(false);
  };

  const unavailable = !workspace.model;
  const hint = text.startsWith("/") ? "Slash command — Enter runs it"
    : running ? (partner ?? "The bot") + " is working · Enter adds to what it is doing"
    : unavailable ? "No model is ready. Set one up in Settings, Models."
    : workspace.live ? "Enter to send · Shift+Enter for a new line"
    : "Reconnecting…";

  return (
    <div class="chat-composer-wrap">
      {showJump && (
        <button type="button" class="chat-jump-latest" onClick={onJump} aria-label="Jump to latest message">
          <Icon name="arrow" /> Jump to latest
        </button>
      )}
      {info && (
        <div class="composer-info" role="status">
          <span>{info}</span>
          <button type="button" class="icon-button" aria-label="Dismiss" title="Dismiss" onClick={() => setInfo(undefined)}><Icon name="close" /></button>
        </div>
      )}
      <form class="chat-composer" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        <label class="sr-only" for="chat-input">Message {partner ?? "Sysmate"}</label>
        <textarea
          ref={inputRef}
          id="chat-input"
          rows={2}
          placeholder={partner ? "Message " + partner + "…" : "Message Sysmate…"}
          maxLength={16_000}
          value={text}
          onInput={(event) => setText(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
              event.preventDefault();
              void submit();
            }
          }}
        />
        <div class="chat-composer-tools">
          <span class="composer-hint"><span>{hint}</span></span>
          {canDictate && (
            <button id="chat-mic" class={listening ? "icon-button selected" : "icon-button"} type="button" aria-pressed={listening} aria-label={listening ? "Stop dictation" : "Dictate a message"} title={listening ? "Stop dictation" : "Dictate (Ctrl Shift M)"} onClick={toggleDictation}><Icon name="mic" /></button>
          )}
          {running && (
            <button id="chat-stop" type="button" class="icon-button chat-stop-button" aria-label="Stop the reply" title="Stop the reply" onClick={() => workspace.stop()}>
              <Icon name="stop" />
            </button>
          )}
          <button
            id="chat-send"
            type="submit"
            class="chat-send-button"
            aria-label={running ? "Send to the bot while it works" : "Send message"}
            title={running ? "Send to the bot while it works" : "Send message"}
            // Slash commands answer locally, so they run even with no model ready.
            disabled={!text.trim() || sending || (unavailable && !text.trimStart().startsWith("/"))}
          >
            <Icon name="send" />
          </button>
        </div>
      </form>
    </div>
  );
}

export function ChatView({ online, workspace }: { online?: boolean; workspace: Workspace }) {
  const { chats, chatId, messages, approvals, models, browserSteps } = workspace;
  const [confirming, setConfirming] = useState<"clear" | "delete">();
  const [choosingFolder, setChoosingFolder] = useState(false);
  // Automation-run transcripts (no bot/team partner) open collapsed to a header.
  const [expandedAutomation, setExpandedAutomation] = useState(false);
  useEffect(() => setExpandedAutomation(false), [chatId]);
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const [showJump, setShowJump] = useState(false);

  const chat = chats.find((item) => item.id === chatId);
  const botId = chat ? chat.botId : workspace.owner.botId;
  const teamId = chat ? chat.teamId : workspace.owner.teamId;
  const partnerBot = workspace.bots.find((bot) => bot.id === botId);
  const partner = partnerBot?.name
    ?? workspace.teams.find((team) => team.id === teamId)?.name;
  const isAutomation = chat?.automated === true && !partner;
  // A brand-new bot chat starts on the bot's own model, so the selector matches the first reply.
  const seededBot = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (chatId) { seededBot.current = undefined; return; }
    if (!partnerBot?.model || seededBot.current === partnerBot.id) return;
    seededBot.current = partnerBot.id;
    workspace.setModel(partnerBot.model);
  }, [chatId, partnerBot?.id, partnerBot?.model]);
  const running = Boolean(chat?.running);
  const folder = chat ? chat.folder : workspace.draftFolder?.folder ?? null;
  const autoEdit = chat ? chat.autoEdit : workspace.draftFolder?.autoEdit ?? false;
  const visible = messages.filter((message) => message.role !== "tool");
  const automationSummary = isAutomation
    ? [...visible].reverse().find((m) => m.role === "assistant" && m.content)?.content.replace(/\s+/g, " ").slice(0, 160) ?? ""
    : "";
  // Steps with nothing said between them share one card, shown after the last of them.
  const browserRuns = new Map<string, ToolCall[]>();
  let run: ToolCall[] = [];
  let runEnd: string | undefined;
  for (const message of visible) {
    const calls = message.toolCalls.filter(isBrowserCall);
    if (message.content && (message.role === "user" || calls.length > 0 || run.length > 0)) {
      if (runEnd) browserRuns.set(runEnd, run);
      run = [];
      runEnd = undefined;
    }
    if (calls.length > 0) {
      run = [...run, ...calls];
      runEnd = message.id;
    }
  }
  if (runEnd) browserRuns.set(runEnd, run);
  const lastRun = [...browserRuns.keys()].at(-1);
  const lastMessage = visible.at(-1);
  // Keep the newest browser run live across silent tool turns until a later message writes text.
  const browserActive = Boolean(chat?.running) && Boolean(lastRun) && (lastRun === lastMessage?.id || !lastMessage?.content);
  const spoken = useRef<string>();
  useEffect(() => {
    const finished = lastMessage?.role === "assistant" && lastMessage.status === "complete" && lastMessage.content;
    // A reply opened from history is not news, so only a reply that just finished is read.
    if (finished && spoken.current === "waiting" && workspace.settings?.["sysmate.voice.replies"] === "on") {
      speak(lastMessage.content, workspace.settings["sysmate.voice.name"]);
    }
    if (lastMessage?.status === "streaming") spoken.current = "waiting";
    else spoken.current = undefined;
  }, [lastMessage?.id, lastMessage?.status]);
  const thinking = running && (!lastMessage?.content || lastMessage.status !== "streaming");

  useLayoutEffect(() => {
    const element = scroller.current;
    if (element && pinned.current) element.scrollTop = element.scrollHeight;
  }, [messages, approvals, thinking]);

  useEffect(() => {
    pinned.current = true;
    setShowJump(false);
  }, [chatId]);

  const jumpToLatest = () => {
    const element = scroller.current;
    if (!element) return;
    pinned.current = true;
    setShowJump(false);
    element.scrollTo({ top: element.scrollHeight, behavior: "smooth" });
  };

  return (
    <section id="chat-view" class="view chat-view" aria-labelledby="chat-title">
      <div class="chat-workspace chat-workspace-no-rail">
        <div class="conversation-main">
          <div class="chat-header">
            <div class="chat-header-identity">
              {partnerBot && <BotFace icon={partnerBot.icon} color={partnerBot.color} size={32} />}
              <div>
                <h1 id="chat-title">{chat?.title ?? (partner ? `Chat with ${partner}` : "New conversation")}</h1>
                <span id="chat-subtitle">{folder ?? partner ?? (chat ? "Saved on this host" : "Start a conversation")}</span>
              </div>
            </div>
            <div class="chat-header-actions">
              {chat && (
                <button id="chat-always-allow" type="button" role="switch" aria-checked={chat.alwaysAllow} class={chat.alwaysAllow ? "chat-always-allow on" : "chat-always-allow"} aria-label="Always allow tool calls in this chat" title={chat.alwaysAllow ? "Tool calls in this chat run without asking. Click to ask again." : "Always allow tool calls in this chat"} onClick={() => workspace.setAlwaysAllow(!chat.alwaysAllow)}>
                  <Icon name="bolt" />
                  {chat.alwaysAllow && <span>Always allow on</span>}
                </button>
              )}
              <button id="chat-folder" type="button" class={folder ? "icon-button folder-set" : "icon-button"} aria-label={folder ? `Project folder: ${folder}` : "Choose a project folder"} title={folder ?? "Choose a project folder"} disabled={running} onClick={() => setChoosingFolder(true)}><Icon name="folder" /></button>
              <label class="sr-only" for="chat-model-select">Chat model</label>
              <span
                class={`chat-host-dot ${online === undefined ? "" : online ? "online" : "offline"}`}
                title={online === undefined ? "Checking host" : online ? "Host connected" : "Host offline"}
              />
              <select
                id="chat-model-select"
                class="chat-model-select"
                aria-label="Model or provider"
                value={workspace.model}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  workspace.setModel(value);
                  // Auto-save the choice so it stays as this chat's model until changed.
                  if (chat) {
                    void setChatModel(chat.id, value || null)
                      .then((updated) =>
                        workspace.setChats((items) => items.map((c) => (c.id === updated.id ? { ...c, model: updated.model } : c))),
                      )
                      .catch(workspace.fail);
                  }
                }}
              >
                {models.models.length === 0 && <option value="">No model ready</option>}
                {workspace.model && !models.models.includes(workspace.model) && <option value={workspace.model}>{workspace.model} (not available)</option>}
                {models.models.map((name) => <option key={name} value={name}>{name}</option>)}
              </select>
              {chat && (
                <>
                  <button id="clear-chat" type="button" class="icon-button" aria-label="Clear chat" title="Clear chat" onClick={() => setConfirming("clear")}><Icon name="eraser" /></button>
                  <button id="delete-chat" type="button" class="icon-button" aria-label="Delete conversation" title="Delete conversation" onClick={() => setConfirming("delete")}><Icon name="trash" /></button>
                </>
              )}
              <a class="icon-button" href="#/terminal/new" aria-label="Open a terminal" title="Open terminal"><Icon name="terminal" /></a>
            </div>
          </div>
          <div
            class="chat-scroll"
            ref={scroller}
            onScroll={(event) => {
              const element = event.currentTarget;
              const atBottom = element.scrollTop + element.clientHeight >= element.scrollHeight - NEAR_BOTTOM_PX;
              pinned.current = atBottom;
              setShowJump(!atBottom);
            }}
          >
            {isAutomation && !expandedAutomation && visible.length > 0 ? (
              <div class="automation-panel">
                <span class="automation-panel-icon"><Icon name="clock" /></span>
                <div class="automation-panel-main">
                  <strong>{chat?.title ?? "Automation run"}</strong>
                  <small>{messages.length} {messages.length === 1 ? "step" : "steps"}</small>
                  <p>{automationSummary || "The run finished."}</p>
                </div>
                <button type="button" class="button button-soft button-small" onClick={() => setExpandedAutomation(true)}>Show full run</button>
              </div>
            ) : (
              <div class="chat-message-list" role="log" aria-label="Conversation messages" aria-live="polite">
                {workspace.error && <p class="field-error" role="alert">{workspace.error}</p>}
                {visible.length === 0 && chat && workspace.loadedChat !== chat.id ? null : visible.length === 0 ? (
                  <div class="chat-empty">
                    {partnerBot ? (
                      <div class="bot-face-hero"><BotFace icon={partnerBot.icon} color={partnerBot.color} size={72} /></div>
                    ) : (
                      <span class="chat-empty-mark"><Icon name="sysmate" /></span>
                    )}
                    <span class="chat-empty-eyebrow">{chat ? "SESSION READY" : partnerBot ? "YOUR AGENT" : "LOCAL AI WORKSPACE"}</span>
                    <h2>{chat ? "Conversation cleared" : partnerBot ? partnerBot.name : "What would you like to work on?"}</h2>
                    <p>{chat ? "This conversation is clear. Send a message below to continue." : partnerBot ? `Ask ${partnerBot.name} to work with your files, browser, terminal and automations — all from your own machine.` : "Ask Sysmate to work with your files, browser, terminal and automations — all from your own machine."}</p>
                    {workspace.needsModel && <ConnectAi />}
                    {!chat && !partnerBot && (
                      <div class="chat-empty-capabilities" aria-label="Available workspace tools">
                        <span><Icon name="folder" /> Files</span>
                        <span><Icon name="globe" /> Browser</span>
                        <span><Icon name="terminal" /> Terminal</span>
                        <span><Icon name="clock" /> Automations</span>
                      </div>
                    )}
                  </div>
                ) : (
                  visible.flatMap((message) => {
                    const msgApprovals = approvals.filter((approval) => message.toolCalls.some((call) => call.id === approval.toolCallId));
                    const runCalls = browserRuns.get(message.id);
                    const items: JSX.Element[] = [
                      <ChatMessage key={message.id} message={message} />,
                    ];
                    if (runCalls) {
                      items.push(
                        <BrowserCard
                          key={`browser-${runCalls[0]?.id ?? message.id}`}
                          calls={runCalls}
                          steps={browserSteps}
                          active={browserActive && message.id === lastRun}
                          workspace={workspace}
                        />,
                      );
                    }
                    if (msgApprovals.length > 0) {
                      items.push(
                        <ApprovalList
                          key={`approvals-${message.id}`}
                          approvals={msgApprovals}
                          onDecide={workspace.decide}
                        />,
                      );
                    }
                    return items;
                  })
                )}
                {(() => {
                  const leftover = approvals.filter((approval) => !messages.some((message) => message.toolCalls.some((call) => call.id === approval.toolCallId)));
                  return <ApprovalList approvals={leftover} onDecide={(id, approved, always) => workspace.decide(id, approved, always)} />;
                })()}
                {thinking && <div class="chat-thinking">{partnerBot ? partnerBot.name + " is responding…" : "Sysmate is responding…"}</div>}
                {isAutomation && expandedAutomation && (
                  <button type="button" class="button button-soft button-small automation-collapse" onClick={() => setExpandedAutomation(false)}><Icon name="back" /> Collapse</button>
                )}
              </div>
            )}
          </div>
          <Composer key={chatId ?? "new"} workspace={workspace} running={running} partner={partner} showJump={showJump && visible.length > 0} onJump={jumpToLatest} />
        </div>
      </div>
      {choosingFolder && (
        <FolderDialog
          folder={folder}
          autoEdit={autoEdit}
          chatId={chat?.id}
          onDraft={workspace.setDraftFolder}
          onSaved={(saved) => workspace.setChats((items) => items.map((item) => (item.id === saved.id ? saved : item)))}
          onClose={() => setChoosingFolder(false)}
        />
      )}
      {confirming === "clear" && (
        <ConfirmDialog title="Clear this chat?" text="This removes every message in this conversation. It can't be undone." action="Clear chat" onConfirm={workspace.clear} onClose={() => setConfirming(undefined)} />
      )}
      {confirming === "delete" && (
        <ConfirmDialog title="Delete this conversation?" text="This removes the conversation and all its messages. It can't be undone." action="Delete" onConfirm={workspace.remove} onClose={() => setConfirming(undefined)} />
      )}
    </section>
  );
}
