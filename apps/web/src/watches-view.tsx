import {
  QUICK_RECIPES, QUICK_RECIPE_LABELS, WATCH_SCENARIOS,
  type Hook, type HookEvent, type QuickRecipe, type Watch, type WatchRun, type WatchRunOutcome, type WatchSource, type WatchSourceTool,
} from "@sysmate/contracts";
import { useEffect, useState } from "preact/hooks";
import {
  deleteHook,
  deleteWatch,
  enableHook,
  enableWatch,
  runHook,
  runWatch,
  saveHook,
  saveWatch,
  watchImage,
  watchModels,
  watchRuns,
  watchSources,
} from "./api";
import { Icon } from "./icon";
import type { Workspace } from "./workspace";

const when = (time: number | null) => (time ? new Date(time).toLocaleString() : "Not scheduled");
/** A watch's end time as the value a datetime picker expects, in the browser's zone. */
const pickerValue = (time: number | null | undefined) => {
  const date = time === null || time === undefined ? new Date(Date.now() + 24 * 60 * 60_000) : new Date(time);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
};

const OUTCOME: Record<WatchRunOutcome, string> = {
  checked: "Checked", unchanged: "No change", fired: "Fired", skipped: "Skipped", failed: "Failed", stopped: "Stopped",
};
const EVENTS: Record<HookEvent, string> = {
  "task.completed": "A background task finishes",
  "routine.finished": "An automation finishes",
  "chat.message": "A new message arrives in a chat",
};

const every = (minutes: number) =>
  minutes >= 60 && minutes % 60 === 0
    ? `Every ${minutes / 60} hour${minutes / 60 === 1 ? "" : "s"}`
    : `Every ${minutes} minute${minutes === 1 ? "" : "s"}`;

const watchLine = (watch: Watch) => {
  const last = watch.notebook.at(-1);
  return last ? `${every(watch.intervalMinutes)} · ${last.yes ? "YES" : "NO"}${last.note ? ` — ${last.note}` : ""}` : `${every(watch.intervalMinutes)} · not checked yet`;
};

/* ------------------------------------------------------------------ *
 * Watches
 * ------------------------------------------------------------------ */

type WatchDraft = Partial<Watch> & { name: string; condition: string; action: string; intervalMinutes: number; source: WatchSource };

const BOT_SOURCE: WatchSource = { kind: "bot", target: "", args: {}, picture: false, signedIn: false };
const PAGE_SOURCE: WatchSource = { kind: "page", target: "", args: {}, picture: false, signedIn: false };
const TOOL_SOURCE: WatchSource = { kind: "tool", target: "", args: {}, picture: false, signedIn: false };

const blankWatch = (): WatchDraft => ({
  name: "",
  condition: "",
  action: "",
  source: PAGE_SOURCE,
  fireWhen: "yes",
  checkModel: null,
  notifyTelegram: true,
  intervalMinutes: 30,
  maxChecks: 1000,
  expiresAt: null,
  stopOnFire: true,
  runWithoutAsking: false,
  confirmations: 1,
  quickRecipe: "model",
  enabled: true,
});

/**
 * Ready-made "when this, then that" watches. The single ground truth in @sysmate/contracts
 * (WATCH_SCENARIOS) also drives the scored scenario test and docs/SCENARIOS.md, so a use case
 * added there is offered, tested and documented at once. Nothing runs until it is saved.
 */
const STARTERS: { label: string; draft: Partial<WatchDraft> }[] = WATCH_SCENARIOS.map((scenario) => ({
  label: scenario.label,
  draft: {
    name: scenario.name,
    condition: scenario.condition,
    source: scenario.source === "page" ? PAGE_SOURCE : scenario.source === "tool" ? TOOL_SOURCE : BOT_SOURCE,
    intervalMinutes: scenario.intervalMinutes,
    fireWhen: scenario.fireWhen,
    stopOnFire: scenario.stopOnFire,
    quickRecipe: scenario.quickRecipe,
  },
}));

const SOURCE_LABEL: Record<WatchSource["kind"], string> = { bot: "The bot finds out", page: "A web page", tool: "An add-on tool" };

/** What the tool expects, as a one-line hint: its input names and what each is for. */
const toolHint = (tool: WatchSourceTool | undefined) => {
  const properties = (tool?.schema as { properties?: Record<string, { description?: string; type?: string }> } | undefined)?.properties ?? {};
  const names = Object.entries(properties).map(([key, value]) => `${key}${value.description ? `: ${value.description}` : ""}`);
  return names.length ? `Inputs — ${names.join(" · ")}` : "This tool needs no inputs.";
};

function WatchEditor({ watch, workspace, onDone }: { watch?: Watch; workspace: Workspace; onDone: (saved?: Watch) => void }) {
  const [draft, setDraft] = useState<WatchDraft>(watch ?? blankWatch());
  const [error, setError] = useState<string>();
  const [until, setUntil] = useState(() => pickerValue(watch?.expiresAt));
  const [tools, setTools] = useState<WatchSourceTool[]>();
  const [models, setModels] = useState<{ models: string[]; online: string[]; defaultModel: string | null }>({ models: [], online: [], defaultModel: null });
  const [args, setArgs] = useState(() => (watch?.source.kind === "tool" ? JSON.stringify(watch.source.args, null, 2) : "{}"));
  const change = (changes: Partial<WatchDraft>) => setDraft({ ...draft, ...changes });
  const setSource = (changes: Partial<WatchSource>) => change({ source: { ...draft.source, ...changes } });
  // Only the owner may watch a tool; for anyone else the list is refused and the choice is hidden.
  useEffect(() => { watchSources().then(setTools).catch(() => setTools([])); watchModels().then(setModels).catch(() => undefined); }, []);
  const tool = tools?.find((item) => item.name === draft.source.target);
  const quick = draft.source.kind !== "bot";

  return (
    <form
      class="directory-form watch-form"
      onSubmit={async (event) => {
        event.preventDefault();
        try {
          let source = draft.source;
          if (source.kind === "tool") {
            try {
              source = { ...source, args: JSON.parse(args || "{}") as Record<string, unknown> };
            } catch {
              throw new Error("The tool inputs are not valid JSON.");
            }
          }
          const moment = Date.parse(until);
          onDone(await saveWatch({ ...draft, source, expiresAt: draft.expiresAt === null ? null : Number.isNaN(moment) ? null : moment }));
        } catch (failure) {
          setError((failure as Error).message);
        }
      }}
    >
      <h2>{watch ? "Edit watch" : "New watch"}</h2>
      {!watch && (
        <div class="watch-starters" role="group" aria-label="Start from">
          {STARTERS.filter((starter) => starter.draft.source?.kind !== "tool" || (tools?.length ?? 0) > 0).map((starter) => (
            <button key={starter.label} type="button" class="watch-starter" onClick={() => setDraft({ ...draft, ...starter.draft, source: { ...(starter.draft.source ?? draft.source), target: draft.source.kind === starter.draft.source?.kind ? draft.source.target : "" } })}>{starter.label}</button>
          ))}
        </div>
      )}
      <label class="field-label" for="watch-name">Name</label>
      <input id="watch-name" class="dialog-input" required maxLength={120} value={draft.name} onInput={(event) => change({ name: event.currentTarget.value })} />

      <label class="field-label" for="watch-source">Look at</label>
      <select id="watch-source" class="dialog-input" value={draft.source.kind} onChange={(event) => {
        const kind = event.currentTarget.value as WatchSource["kind"];
        change({ source: kind === "page" ? PAGE_SOURCE : kind === "tool" ? TOOL_SOURCE : BOT_SOURCE });
      }}>
        <option value="page">{SOURCE_LABEL.page}</option>
        {((tools?.length ?? 0) > 0 || draft.source.kind === "tool") && <option value="tool">{SOURCE_LABEL.tool}</option>}
        <option value="bot">{SOURCE_LABEL.bot}</option>
      </select>
      {draft.source.kind === "page" && (
        <>
          <label class="field-label" for="watch-url">Page address</label>
          <input id="watch-url" class="dialog-input" type="url" required placeholder="https://" maxLength={2048} value={draft.source.target} onInput={(event) => setSource({ target: event.currentTarget.value })} />
          <label class="team-member-choice always-allow-choice">
            <input id="watch-picture" type="checkbox" checked={draft.source.picture} onChange={(event) => setSource({ picture: event.currentTarget.checked })} />
            <span>Also look at a picture of the page <small>needs a model that can see</small></span>
          </label>
          <label class="team-member-choice always-allow-choice">
            <input id="watch-signed-in" type="checkbox" checked={draft.source.signedIn} onChange={(event) => setSource({ signedIn: event.currentTarget.checked })} />
            <span>Use my browser sign-ins <small>for pages behind a login</small></span>
          </label>
        </>
      )}
      {draft.source.kind === "tool" && (
        <>
          <label class="field-label" for="watch-tool">Tool</label>
          <select id="watch-tool" class="dialog-input" required value={draft.source.target} onChange={(event) => setSource({ target: event.currentTarget.value })}>
            <option value="">Choose a tool</option>
            {(tools ?? []).map((item) => <option key={item.name} value={item.name}>{item.server} · {item.title}</option>)}
          </select>
          {tool && <p class="field-help">{toolHint(tool)}</p>}
          <label class="field-label" for="watch-args">Tool inputs</label>
          <textarea id="watch-args" class="dialog-input watch-args" rows={3} spellcheck={false} value={args} onInput={(event) => setArgs(event.currentTarget.value)} />
          <p class={tool && !tool.readOnly ? "field-help watch-warning" : "field-help"}>
            {tool && !tool.readOnly
              ? "This tool can change things. Saving this watch is your approval: it runs exactly these inputs every check, without asking. Use a read-only command."
              : "Runs exactly these inputs every check. Only you can set this up."}
          </p>
        </>
      )}
      {draft.source.kind === "bot" && <p class="field-help">The bot uses its own tools to find out, in a chat of its own each check. Slower and heavier than a page or a tool.</p>}

      <label class="field-label" for="watch-condition">Ask every check</label>
      <textarea id="watch-condition" class="dialog-input" required rows={3} maxLength={16_000} value={draft.condition} onInput={(event) => change({ condition: event.currentTarget.value })} />
      <p class="field-help">{quick ? "When the page or tool looks the same as last time, Sysmate skips the question. Each answer is kept in the watch's notebook, so you can ask things like \"lower than before\"." : "Each answer is kept in the watch's notebook, so later checks can compare."}</p>
      <label class="field-label" for="watch-fire-when">Act when the answer</label>
      <select id="watch-fire-when" class="dialog-input" value={draft.fireWhen ?? "yes"} onChange={(event) => change({ fireWhen: event.currentTarget.value === "no" ? "no" : "yes" })}>
        <option value="yes">Turns YES</option>
        <option value="no">Turns NO (it finished or stopped)</option>
      </select>
      <label class="field-label" for="watch-confirmations">Confirm before firing</label>
      <select id="watch-confirmations" class="dialog-input" value={String(draft.confirmations ?? 1)} onChange={(event) => change({ confirmations: Number(event.currentTarget.value) })}>
        <option value="1">One answer is enough</option>
        <option value="2">Two checks in a row</option>
        <option value="3">Three checks in a row</option>
      </select>
      <p class="field-help">Waiting for the same answer twice or three times stops one odd reading from setting the watch off.</p>
      {quick && (
        <>
          <label class="field-label" for="watch-quick-recipe">Quick check</label>
          <select id="watch-quick-recipe" class="dialog-input" value={draft.quickRecipe ?? "model"} onChange={(event) => change({ quickRecipe: event.currentTarget.value as QuickRecipe })}>
            {QUICK_RECIPES.map((recipe) => <option key={recipe} value={recipe}>{QUICK_RECIPE_LABELS[recipe]}</option>)}
          </select>
          <p class="field-help">A local check reads one number or status and decides without a model. It works even when the model server is off, and never sends the page to a vendor. If it cannot read the fact, Sysmate asks a model instead.</p>
        </>
      )}
      {quick && (
        <>
          <label class="field-label" for="watch-check-model">Answered by</label>
          <select id="watch-check-model" class="dialog-input" value={draft.checkModel ?? ""} onChange={(event) => change({ checkModel: event.currentTarget.value || null })}>
            <option value="">{models.defaultModel ? `Default model (${models.defaultModel})` : "Default model"}</option>
            {models.models.filter((name) => name !== models.defaultModel).map((name) => <option key={name} value={name}>{name}</option>)}
            {models.online.length > 0 && (
              <optgroup label="Online: the page or tool text leaves your network">
                {models.online.map((name) => <option key={name} value={name}>{name}</option>)}
              </optgroup>
            )}
          </select>
          <p class={draft.checkModel && models.online.includes(draft.checkModel) ? "field-help watch-warning" : "field-help"}>
            {draft.checkModel && models.online.includes(draft.checkModel)
              ? "An online model: what this watch reads is sent to that company each check."
              : "A model on your own server. A small, fast one is best."}
          </p>
        </>
      )}

      <label class="team-member-choice always-allow-choice">
        <input id="watch-telegram" type="checkbox" checked={draft.notifyTelegram === true} onChange={(event) => change({ notifyTelegram: event.currentTarget.checked })} />
        <span>Alert me on Telegram{draft.source.picture ? ", with the picture" : ""}</span>
      </label>
      <label class="field-label" for="watch-action">Then have the bot do this <small>optional</small></label>
      <textarea id="watch-action" class="dialog-input" rows={3} maxLength={16_000} value={draft.action} placeholder="For example: open a ticket, or draft a reply" onInput={(event) => change({ action: event.currentTarget.value })} />
      <label class="field-label" for="watch-bot">Run as</label>
      <select id="watch-bot" class="dialog-input" value={draft.botId ?? ""} onChange={(event) => change({ botId: event.currentTarget.value || null })}>
        <option value="">Sysmate</option>
        {workspace.bots.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
      </select>
      <label class="team-member-choice always-allow-choice">
        <input id="watch-run-without-asking" type="checkbox" checked={draft.runWithoutAsking === true} onChange={(event) => change({ runWithoutAsking: event.currentTarget.checked })} />
        <span>Bot runs without asking</span>
      </label>

      <label class="field-label" for="watch-interval">Check</label>
      <select id="watch-interval" class="dialog-input" value={String(draft.intervalMinutes)} onChange={(event) => change({ intervalMinutes: Number(event.currentTarget.value) })}>
        {[1, 5, 15, 30, 60, 120, 360, 720, 1440].map((minutes) => <option key={minutes} value={minutes}>{every(minutes)}</option>)}
      </select>
      <label class="team-member-choice always-allow-choice">
        <input id="watch-stop-on-fire" type="checkbox" checked={draft.stopOnFire !== false} onChange={(event) => change({ stopOnFire: event.currentTarget.checked })} />
        <span>Switch itself off once it fires</span>
      </label>
      <label class="field-label" for="watch-checks">Stop after</label>
      <input id="watch-checks" class="dialog-input" type="number" min={1} max={10000} step={1} value={draft.maxChecks ?? 1000} onInput={(event) => change({ maxChecks: Number(event.currentTarget.value) })} />
      <p class="field-help">Checks it is allowed before it gives up on its own.</p>
      <label class="team-member-choice always-allow-choice">
        <input id="watch-until" type="checkbox" checked={draft.expiresAt !== null} onChange={(event) => change({ expiresAt: event.currentTarget.checked ? Date.parse(until) || Date.now() + 24 * 60 * 60_000 : null })} />
        <span>Stop checking by a set time</span>
      </label>
      {draft.expiresAt !== null && (
        <>
          <label class="field-label" for="watch-until-at">Stop at</label>
          <input id="watch-until-at" class="dialog-input" type="datetime-local" required value={until} onChange={(event) => { setUntil(event.currentTarget.value); change({ expiresAt: Date.parse(event.currentTarget.value) || draft.expiresAt }); }} />
        </>
      )}
      {error && <p class="field-error" role="alert">{error}</p>}
      <div class="dialog-actions">
        <button type="button" class="button button-soft" onClick={() => onDone()}>Cancel</button>
        <button type="submit" class="button button-primary">Save watch</button>
      </div>
    </form>
  );
}

const sourceLine = (watch: Watch) => {
  if (watch.source.kind === "page") return `${watch.source.target}${watch.source.picture ? " · with a picture" : ""}${watch.source.signedIn ? " · signed in" : ""}`;
  if (watch.source.kind === "tool") return `${watch.source.target} ${JSON.stringify(watch.source.args)}`;
  return `${SOURCE_LABEL.bot}, with its tools`;
};

/** A firing's picture, fetched only when asked for. */
function RunPicture({ runId }: { runId: string }) {
  const [image, setImage] = useState<string>();
  const [failed, setFailed] = useState(false);
  if (image) return <img class="watch-picture" src={image} alt="What the watch saw" />;
  return (
    <button type="button" class="button button-soft watch-picture-button" onClick={(event) => {
      event.preventDefault();
      event.stopPropagation();
      watchImage(runId).then((found) => setImage(found.image)).catch(() => setFailed(true));
    }}>{failed ? "Picture is gone" : "Show picture"}</button>
  );
}

function WatchDetail({ watch, workspace, onEdit }: { watch: Watch; workspace: Workspace; onEdit: () => void }) {
  const [runs, setRuns] = useState<WatchRun[]>([]);
  const [error, setError] = useState<string>();
  // A different watch never shows the last one's history while its own loads.
  useEffect(() => setRuns([]), [watch.id]);
  useEffect(() => {
    let active = true;
    watchRuns(watch.id).then((next) => { if (active) setRuns(next); }).catch(workspace.fail);
    return () => { active = false; };
  }, [watch.id, workspace.watchEvents, workspace.fail]);
  const act = (action: () => Promise<unknown>) => action().then(() => setError(undefined)).then(workspace.refreshWatches).catch((failure: Error) => setError(failure.message));
  const target = watch.fireWhen === "no" ? "NO" : "YES";

  return (
    <>
      <header class="detail-head">
        <div>
          <h2>{watch.name}</h2>
          <span class={watch.enabled ? "state-chip on" : "state-chip"}>{watch.enabled ? "On" : "Stopped"}</span>
        </div>
        <div class="directory-actions">
          <button id="run-watch" class="button button-primary" type="button" onClick={() => act(() => runWatch(watch.id))}><Icon name="play" /> Check now</button>
          <button id="toggle-watch" class="button button-soft" type="button" onClick={() => act(() => enableWatch(watch.id, !watch.enabled))}>{watch.enabled ? "Stop" : "Turn on"}</button>
          <button id="edit-watch" class="button button-soft" type="button" onClick={onEdit}>Edit</button>
          <button id="delete-watch" class="icon-button danger" type="button" aria-label="Delete watch" title="Delete" onClick={() => act(async () => { await deleteWatch(watch.id); location.hash = "#/automations/watch"; })}><Icon name="trash" /></button>
        </div>
      </header>
      <p class="bot-instructions">{watch.condition}</p>
      <dl class="fact-list">
        <div><dt>Looks at</dt><dd class="watch-source-line">{sourceLine(watch)}</dd></div>
        <div><dt>Acts when</dt><dd>The answer turns {target}</dd></div>
        <div><dt>Then</dt><dd>{[watch.notifyTelegram ? "Alerts Telegram" : "", watch.action].filter(Boolean).join(" · ") || "Nothing"}</dd></div>
        <div><dt>Next check</dt><dd id="watch-next">{watch.enabled ? when(watch.nextRun) : "Stopped"}</dd></div>
        <div><dt>Checks used</dt><dd id="watch-count">{watch.runCount} of {watch.maxChecks} · fired {watch.firedCount}</dd></div>
        <div><dt>Stops</dt><dd>{watch.expiresAt ? `By ${when(watch.expiresAt)}` : "Never, until its checks run out"}</dd></div>
        <div><dt>After firing</dt><dd>{watch.stopOnFire ? "Switches itself off" : "Keeps checking"}</dd></div>
        {watch.action && <div><dt>Approvals</dt><dd id="watch-asking">{watch.runWithoutAsking ? "Bot runs without asking" : "Bot asks before each tool call"}</dd></div>}
      </dl>
      {watch.lastError && <p class="field-error" role="alert">{watch.lastError}</p>}
      {error && <p class="field-error" role="alert">{error}</p>}
      {watch.notebook.length > 0 && (
        <>
          <h3 class="routine-history-title">Notebook</h3>
          <ol class="watch-notebook">
            {[...watch.notebook].reverse().map((note) => (
              <li key={note.at}>
                <span class={note.yes ? "watch-answer yes" : "watch-answer"}>{note.yes ? "YES" : "NO"}</span>
                <span class="watch-note">{note.note || "—"}</span>
                <small>{new Date(note.at).toLocaleString()}</small>
              </li>
            ))}
          </ol>
        </>
      )}
      <h3 class="routine-history-title">History</h3>
      {runs.length === 0 && <p class="empty-small">This hasn't checked yet.</p>}
      {runs.map((run) => (
        <a key={run.id} class="routine-run" data-status={run.outcome === "fired" ? "completed" : run.outcome === "failed" ? "failed" : "skipped"} href={run.chatId ? `#/chat/${run.chatId}` : undefined}>
          <span><strong>{OUTCOME[run.outcome]}</strong><small>{new Date(run.createdAt).toLocaleString()}</small></span>
          {run.summary && <small class="routine-summary">{run.summary}</small>}
          {run.detail && (
            <small class="routine-summary">
              {run.detail.reason}
              {run.detail.via === "extraction" ? " · local check" : ""}
              {run.detail.model ? ` · ${run.detail.model}` : ""}
              {run.detail.confirmations && run.detail.confirmations.needed > 1 ? ` · ${run.detail.confirmations.seen} of ${run.detail.confirmations.needed} checks` : ""}
            </small>
          )}
          {run.hasImage && <RunPicture runId={run.id} />}
        </a>
      ))}
    </>
  );
}

export function WatchesPanel({ workspace, selected, editing, onEdit }: {
  workspace: Workspace;
  selected?: string;
  editing?: "new" | "edit";
  onEdit: (next?: "new" | "edit") => void;
}) {
  const watch = workspace.watches.find((item) => item.id === selected);
  const finish = (saved?: Watch) => {
    onEdit(undefined);
    void workspace.refreshWatches();
    if (saved) location.hash = `#/automations/watch/${saved.id}`;
  };

  return (
    <div class="directory-layout">
      <div class="surface directory-list">
        <div class="directory-list-content">
          {workspace.watches.length === 0 && (
            <div class="automation-list-empty">
              <span class="automation-empty-mark"><Icon name="clock" /></span>
              <strong>No watches yet</strong>
              <p>When something happens on a page, a server or in a tool, Sysmate tells you or acts.</p>
            </div>
          )}
          {workspace.watches.map((item) => (
            <a key={item.id} class={item.id === selected ? "directory-row selected" : "directory-row"} href={`#/automations/watch/${item.id}`}>
              <span class="directory-row-text">
                <span class="directory-row-name">{item.name}</span>
                <small>{watchLine(item)}</small>
              </span>
              <i class={item.enabled ? "state-dot on" : "state-dot"} title={item.enabled ? "On" : "Stopped"} />
            </a>
          ))}
        </div>
      </div>
      <div id="watch-detail" class="surface directory-detail">
        {editing ? (
          <WatchEditor key={editing} watch={editing === "edit" ? watch : undefined} workspace={workspace} onDone={finish} />
        ) : watch ? (
          <WatchDetail watch={watch} workspace={workspace} onEdit={() => onEdit("edit")} />
        ) : (
          <div class="automation-detail-empty">
            <span class="automation-empty-mark"><Icon name="clock" /></span>
            <h2>{workspace.watches.length ? "Choose a watch" : "Watch for a change"}</h2>
            <p>{workspace.watches.length ? "Select a watch to inspect its condition, next check and run history." : "Create a watch to have Sysmate keep an eye on something and act when it becomes true."}</p>
            {workspace.watches.length === 0 && <button class="button button-primary" type="button" onClick={() => onEdit("new")}><Icon name="plus" /> Create watch</button>}
          </div>
        )}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * Hooks
 * ------------------------------------------------------------------ */

type HookDraft = Partial<Hook> & { name: string; prompt: string; event: HookEvent };

const blankHook = (): HookDraft => ({
  name: "",
  prompt: "",
  event: "task.completed",
  chatId: null,
  runWithoutAsking: false,
  enabled: true,
});

function HookEditor({ hook, workspace, onDone }: { hook?: Hook; workspace: Workspace; onDone: (saved?: Hook) => void }) {
  const [draft, setDraft] = useState<HookDraft>(hook ?? blankHook());
  const [error, setError] = useState<string>();
  const change = (changes: Partial<HookDraft>) => setDraft({ ...draft, ...changes });

  return (
    <form
      class="directory-form"
      onSubmit={async (event) => {
        event.preventDefault();
        try {
          onDone(await saveHook(draft));
        } catch (failure) {
          setError((failure as Error).message);
        }
      }}
    >
      <h2>{hook ? "Edit hook" : "New hook"}</h2>
      <label class="field-label" for="hook-name">Name</label>
      <input id="hook-name" class="dialog-input" required maxLength={120} value={draft.name} onInput={(event) => change({ name: event.currentTarget.value })} />
      <label class="field-label" for="hook-event">When</label>
      <select id="hook-event" class="dialog-input" value={draft.event} onChange={(event) => change({ event: event.currentTarget.value as HookEvent })}>
        {Object.entries(EVENTS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>
      {draft.event === "chat.message" && (
        <>
          <label class="field-label" for="hook-chat">Which chat</label>
          <select id="hook-chat" class="dialog-input" value={draft.chatId ?? ""} onChange={(event) => change({ chatId: event.currentTarget.value || null })}>
            <option value="">Choose a conversation</option>
            {workspace.chats.map((chat) => <option key={chat.id} value={chat.id}>{chat.title}</option>)}
          </select>
        </>
      )}
      <label class="field-label" for="hook-prompt">Then do this</label>
      <textarea id="hook-prompt" class="dialog-input" required rows={4} maxLength={16_000} value={draft.prompt} onInput={(event) => change({ prompt: event.currentTarget.value })} />
      <p class="field-help">Sysmate is told what happened, then runs this prompt in a chat of its own.</p>
      <label class="field-label" for="hook-bot">Run as</label>
      <select id="hook-bot" class="dialog-input" value={draft.botId ?? ""} onChange={(event) => change({ botId: event.currentTarget.value || null })}>
        <option value="">Sysmate</option>
        {workspace.bots.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
      </select>
      <label class="team-member-choice always-allow-choice">
        <input id="hook-run-without-asking" type="checkbox" checked={draft.runWithoutAsking === true} onChange={(event) => change({ runWithoutAsking: event.currentTarget.checked })} />
        <span>Run without asking</span>
      </label>
      {error && <p class="field-error" role="alert">{error}</p>}
      <div class="dialog-actions">
        <button type="button" class="button button-soft" onClick={() => onDone()}>Cancel</button>
        <button type="submit" class="button button-primary">Save hook</button>
      </div>
    </form>
  );
}

function HookDetail({ hook, workspace, onEdit }: { hook: Hook; workspace: Workspace; onEdit: () => void }) {
  const [error, setError] = useState<string>();
  const act = (action: () => Promise<unknown>) => action().then(() => setError(undefined)).then(workspace.refreshHooks).catch((failure: Error) => setError(failure.message));
  const watched = workspace.chats.find((chat) => chat.id === hook.chatId);

  return (
    <>
      <header class="detail-head">
        <div>
          <h2>{hook.name}</h2>
          <span class={hook.enabled ? "state-chip on" : "state-chip"}>{hook.enabled ? "On" : "Paused"}</span>
        </div>
        <div class="directory-actions">
          <button id="run-hook" class="button button-primary" type="button" onClick={() => act(() => runHook(hook.id))}><Icon name="play" /> Run now</button>
          <button id="toggle-hook" class="button button-soft" type="button" onClick={() => act(() => enableHook(hook.id, !hook.enabled))}>{hook.enabled ? "Pause" : "Turn on"}</button>
          <button id="edit-hook" class="button button-soft" type="button" onClick={onEdit}>Edit</button>
          <button id="delete-hook" class="icon-button danger" type="button" aria-label="Delete hook" title="Delete" onClick={() => act(async () => { await deleteHook(hook.id); location.hash = "#/automations/hook"; })}><Icon name="trash" /></button>
        </div>
      </header>
      <p class="bot-instructions">{hook.prompt}</p>
      <dl class="fact-list">
        <div><dt>When</dt><dd id="hook-event-label">{EVENTS[hook.event]}</dd></div>
        {hook.event === "chat.message" && <div><dt>Chat</dt><dd>{watched?.title ?? "That conversation is gone"}</dd></div>}
        <div><dt>Fired</dt><dd id="hook-count">{hook.fireCount} time{hook.fireCount === 1 ? "" : "s"} · {hook.lastFiredAt ? new Date(hook.lastFiredAt).toLocaleString() : "not yet"}</dd></div>
        <div><dt>Approvals</dt><dd id="hook-asking">{hook.runWithoutAsking ? "Runs without asking" : "Asks before each tool call"}</dd></div>
      </dl>
      {hook.lastError && <p class="field-error" role="alert">{hook.lastError}</p>}
      {error && <p class="field-error" role="alert">{error}</p>}
      {hook.lastChatId && (
        <a class="routine-run" href={`#/chat/${hook.lastChatId}`}>
          <span><strong>Last firing</strong><small>{hook.lastFiredAt ? new Date(hook.lastFiredAt).toLocaleString() : ""}</small></span>
        </a>
      )}
    </>
  );
}

export function HooksPanel({ workspace, selected, editing, onEdit }: {
  workspace: Workspace;
  selected?: string;
  editing?: "new" | "edit";
  onEdit: (next?: "new" | "edit") => void;
}) {
  const hook = workspace.hooks.find((item) => item.id === selected);
  const finish = (saved?: Hook) => {
    onEdit(undefined);
    void workspace.refreshHooks();
    if (saved) location.hash = `#/automations/hook/${saved.id}`;
  };

  return (
    <div class="directory-layout">
      <div class="surface directory-list">
        <div class="directory-list-content">
          {workspace.hooks.length === 0 && (
            <div class="automation-list-empty">
              <span class="automation-empty-mark"><Icon name="bolt" /></span>
              <strong>No hooks yet</strong>
              <p>React to events inside Sysmate and start a prompt the moment something happens.</p>
            </div>
          )}
          {workspace.hooks.map((item) => (
            <a key={item.id} class={item.id === selected ? "directory-row selected" : "directory-row"} href={`#/automations/hook/${item.id}`}>
              <span class="directory-row-text">
                <span class="directory-row-name">{item.name}</span>
                <small>{EVENTS[item.event]}</small>
              </span>
              <i class={item.enabled ? "state-dot on" : "state-dot"} title={item.enabled ? "On" : "Paused"} />
            </a>
          ))}
        </div>
      </div>
      <div id="hook-detail" class="surface directory-detail">
        {editing ? (
          <HookEditor key={editing} hook={editing === "edit" ? hook : undefined} workspace={workspace} onDone={finish} />
        ) : hook ? (
          <HookDetail hook={hook} workspace={workspace} onEdit={() => onEdit("edit")} />
        ) : (
          <div class="automation-detail-empty">
            <span class="automation-empty-mark"><Icon name="bolt" /></span>
            <h2>{workspace.hooks.length ? "Choose a hook" : "React when things happen"}</h2>
            <p>{workspace.hooks.length ? "Select a hook to inspect its event, prompt and run history." : "Create a hook to start a prompt when an event happens inside Sysmate."}</p>
            {workspace.hooks.length === 0 && <button class="button button-primary" type="button" onClick={() => onEdit("new")}><Icon name="plus" /> Create hook</button>}
          </div>
        )}
      </div>
    </div>
  );
}
