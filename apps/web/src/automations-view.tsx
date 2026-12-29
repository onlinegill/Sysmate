import type { Routine, RoutineRun } from "@sysmate/contracts";
import { useEffect, useState } from "preact/hooks";
import { deleteRoutine, enableRoutine, routineRuns, runRoutine, saveRoutine, saveWatch } from "./api";
import { describeCron } from "./schedule";
import { Icon } from "./icon";
import type { Workspace } from "./workspace";
import { HooksPanel, WatchesPanel } from "./watches-view";
import { TemplateBar } from "./templates";

const cronFromSchedule = (repeat: string, time: string, days: string[]): string => {
  const [h = 9, m = 0] = time.split(":").map((part) => Number(part));
  switch (repeat) {
    case "hour15": return "*/15 * * * *";
    case "hour": return "0 * * * *";
    case "day": return `${m} ${h} * * *`;
    case "week": return `${m} ${h} * * ${days.length ? days.join(",") : "*"}`;
    case "month": return `${m} ${h} 1 * *`;
    default: return "";
  }
};
const STATUS: Record<RoutineRun["status"], string> = {
  running: "Running", completed: "Completed", failed: "Failed", skipped: "Skipped", interrupted: "Interrupted",
};
const TRIGGER: Record<RoutineRun["trigger"], string> = {
  schedule: "On schedule", manual: "Run now", missed: "Missed, ran after restart", chain: "After another automation",
};

type Mode = "routine" | "watch" | "hook";
const MODES: { id: Mode; label: string; href: string }[] = [
  { id: "routine", label: "Routines", href: "#/automations" },
  { id: "watch", label: "Watches", href: "#/automations/watch" },
  { id: "hook", label: "Hooks", href: "#/automations/hook" },
];
/** Routines sit at #/automations/<id>; watches and hooks at #/automations/watch/<id> and #/automations/hook/<id>. */
const routeFromHash = (): { mode: Mode; id?: string } => {
  const [first, second] = location.hash.replace(/^#\/automations\/?/, "").split("/").filter(Boolean);
  if (first === "watch") return { mode: "watch", id: second };
  if (first === "hook") return { mode: "hook", id: second };
  return { mode: "routine", id: first };
};
const when = (time: number | null) => (time ? new Date(time).toLocaleString() : "Not scheduled");
/** A one-time reminder's moment as the value a datetime picker expects, in the browser's zone. */
const pickerValue = (time: number | null | undefined) => {
  const date = time === null || time === undefined ? new Date(Date.now() + 3_600_000) : new Date(time);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
};
const scheduleLabel = (routine: Routine) =>
  routine.runAfter
    ? "After another automation"
    : routine.scheduleKind === "once"
      ? `Once, at ${when(routine.runAt)}`
      : describeCron(routine.cron);

type Draft = Partial<Routine> & { name: string; instruction: string; cron: string; timeZone: string };

const blank = (): Draft => ({
  name: "", instruction: "", cron: "0 9 * * *", scheduleKind: "cron", runAt: null, enabled: false, delivery: "chat", runWithoutAsking: false,
  timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
});

const scheduleFields = (cron: string) => {
  const [minute = "0", hour = "9", , , weekday = ""] = cron.trim().split(/\s+/);
  const h = Number(hour);
  const m = Number(minute);
  const pad = (value: number) => String(value).padStart(2, "0");
  return {
    time: Number.isInteger(h) && Number.isInteger(m) && h >= 0 && h <= 23 && m >= 0 && m <= 59 ? `${pad(h)}:${pad(m)}` : "09:00",
    days: /^[1-7](,[1-7])*$/.test(weekday) ? weekday.split(",") : [],
  };
};

function Editor({ routine, workspace, onDone }: { routine?: Routine; workspace: Workspace; onDone: (saved?: Routine) => void }) {
  const [draft, setDraft] = useState<Draft>(routine ?? blank());
  const [error, setError] = useState<string>();
  const change = (changes: Partial<Draft>) => setDraft({ ...draft, ...changes });
  const others = workspace.routines.filter((item) => item.id !== routine?.id);
  const starting = routine ?? blank();
  const initialSchedule = scheduleFields(starting.cron);

  const [repeat, setRepeat] = useState<string>(() => {
    if (starting.scheduleKind === "once") return "once";
    const cron = starting.cron;
    if (cron.startsWith("*/15")) return "hour15";
    if (cron === "0 * * * *") return "hour";
    if (/^\d+ \d+ \* \* \*$/.test(cron)) return "day";
    if (/^\d+ \d+ \* \* [1-7](,[1-7])*$/.test(cron)) return "week";
    if (/^\d+ \d+ 1 \* \*$/.test(cron)) return "month";
    return "custom";
  });
  const [time, setTime] = useState(initialSchedule.time);
  const [days, setDays] = useState<string[]>(initialSchedule.days);
  const [at, setAt] = useState(() => pickerValue((routine ?? blank()).runAt));

  return (
    <form
      class="directory-form"
      onSubmit={async (event) => {
        event.preventDefault();
        if (!draft.runAfter && repeat === "week" && days.length === 0) {
          setError("Choose at least one day for a weekly automation.");
          return;
        }
        setError(undefined);
        try {
          onDone(await saveRoutine(draft));
        } catch (failure) {
          setError((failure as Error).message);
        }
      }}
    >
      <h2>{routine ? "Edit automation" : "New automation"}</h2>
      <label class="field-label" for="routine-name">Name</label>
      <input id="routine-name" class="dialog-input" required maxLength={120} value={draft.name} onInput={(event) => change({ name: event.currentTarget.value })} />
      <label class="field-label" for="routine-instruction">What should it do?</label>
      <textarea id="routine-instruction" class="dialog-input" required rows={4} maxLength={16_000} value={draft.instruction} onInput={(event) => change({ instruction: event.currentTarget.value })} />
      <label class="field-label" for="routine-after">When</label>
      <select id="routine-after" class="dialog-input" value={draft.runAfter ?? ""} onChange={(event) => change({ runAfter: event.currentTarget.value || null })}>
        <option value="">On a schedule</option>
        {others.map((item) => <option key={item.id} value={item.id}>After {item.name} succeeds</option>)}
      </select>
      {!draft.runAfter && (
        <>
          <label class="field-label" for="routine-repeat">Repeats</label>
          <select id="routine-repeat" class="dialog-input" value={repeat} onChange={(event) => { const next = event.currentTarget.value; setRepeat(next); change(next === "once" ? { scheduleKind: "once", cron: "", runAt: draft.runAt ?? Date.parse(pickerValue(draft.runAt)) } : { scheduleKind: "cron", cron: cronFromSchedule(next, time, days) }); }}>
            <option value="hour15">Every 15 minutes</option>
            <option value="hour">Every hour</option>
            <option value="day">Daily</option>
            <option value="week">Weekly</option>
            <option value="month">Monthly</option>
            <option value="custom">Custom (advanced)</option>
            <option value="once">Once, at a set time</option>
          </select>
          {(repeat === "day" || repeat === "week") && (
            <>
              <label class="field-label" for="routine-time">At time</label>
              <input id="routine-time" type="time" class="dialog-input" required value={time} onChange={(event) => { const next = event.currentTarget.value; setTime(next); change({ cron: cronFromSchedule(repeat, next, days) }); }} />
            </>
          )}
          {repeat === "week" && (
            <div class="routine-days" role="group" aria-label="Days of the week">
              {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((label, i) => (
                <label key={label} class="routine-day">
                  <input type="checkbox" checked={days.includes(String(i + 1))} onChange={(event) => { const next = event.currentTarget.checked ? [...days, String(i + 1)].sort((a, b) => Number(a) - Number(b)) : days.filter((d) => d !== String(i + 1)); setDays(next); setError(undefined); change({ cron: cronFromSchedule(repeat, time, next) }); }} />
                  {label}
                </label>
              ))}
            </div>
          )}
          {repeat === "custom" && (
            <>
              <label class="field-label" for="routine-cron">Cron schedule</label>
              <input id="routine-cron" class="dialog-input" required maxLength={100} spellcheck={false} value={draft.cron} onInput={(event) => change({ cron: event.currentTarget.value })} />
            </>
          )}
          {repeat === "once" && (
            <>
              <label class="field-label" for="routine-run-at">Date and time</label>
              <input id="routine-run-at" type="datetime-local" class="dialog-input" required value={at} onChange={(event) => { const next = event.currentTarget.value; setAt(next); const moment = Date.parse(next); change({ runAt: Number.isNaN(moment) ? null : moment }); }} />
              <p class="field-help">It runs once, at this moment, then switches itself off.</p>
            </>
          )}
          <label class="field-label" for="routine-zone">Time zone</label>
          <input id="routine-zone" class="dialog-input" required maxLength={64} spellcheck={false} value={draft.timeZone} onInput={(event) => change({ timeZone: event.currentTarget.value })} />
        </>
      )}
      <label class="field-label" for="routine-bot">Run as</label>
      <select id="routine-bot" class="dialog-input" value={draft.botId ?? ""} onChange={(event) => change({ botId: event.currentTarget.value || null })}>
        <option value="">Sysmate</option>
        {workspace.bots.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
      </select>
      <label class="field-label" for="routine-delivery">Send the result to</label>
      <select id="routine-delivery" class="dialog-input" value={draft.delivery} onChange={(event) => change({ delivery: event.currentTarget.value as Routine["delivery"] })}>
        <option value="chat">Its own chat</option>
        <option value="brief">Its own chat and the Home brief</option>
      </select>
      <label class="team-member-choice always-allow-choice">
        <input id="routine-run-without-asking" type="checkbox" checked={draft.runWithoutAsking === true} onChange={(event) => change({ runWithoutAsking: event.currentTarget.checked })} />
        <span>Run without asking</span>
      </label>
      <p class="field-help">{draft.runWithoutAsking ? "The tools this bot has run without asking each time. Secret files and saved sign-ins still ask." : "Tools that ask first wait for your approval, even when nobody is watching. A request with no answer expires after an hour."}</p>
      {error && <p class="field-error" role="alert">{error}</p>}
      <div class="dialog-actions">
        <button type="button" class="button button-soft" onClick={() => onDone()}>Cancel</button>
        <button type="submit" class="button button-primary">Save automation</button>
      </div>
    </form>
  );
}

function Detail({ routine, workspace, onEdit }: { routine: Routine; workspace: Workspace; onEdit: () => void }) {
  const [runs, setRuns] = useState<RoutineRun[]>([]);
  const [error, setError] = useState<string>();
  useEffect(() => {
    let active = true;
    setRuns([]);
    routineRuns(routine.id)
      .then((next) => { if (active) setRuns(next); })
      .catch((failure) => { if (active) workspace.fail(failure); });
    return () => { active = false; };
  }, [routine.id, workspace.routineEvents, workspace.fail]);
  const act = (action: () => Promise<unknown>) => action().then(() => setError(undefined)).then(workspace.refreshRoutines).catch((failure: Error) => setError(failure.message));

  return (
    <>
      <header class="detail-head">
        <div>
          <h2>{routine.name}</h2>
          <span class={routine.enabled ? "state-chip on" : "state-chip"}>{routine.enabled ? "On" : "Paused"}</span>
        </div>
        <div class="directory-actions">
          <button id="run-routine" class="button button-primary" type="button" onClick={() => act(() => runRoutine(routine.id))}><Icon name="play" /> Run now</button>
          <button id="toggle-routine" class="button button-soft" type="button" onClick={() => act(() => enableRoutine(routine.id, !routine.enabled))}>{routine.enabled ? "Pause" : "Turn on"}</button>
          <button id="edit-routine" class="button button-soft" type="button" onClick={onEdit}>Edit</button>
          <button id="delete-routine" class="icon-button danger" type="button" aria-label="Delete automation" title="Delete" onClick={() => act(async () => { await deleteRoutine(routine.id); location.hash = "#/automations"; })}><Icon name="trash" /></button>
        </div>
      </header>
      <p class="bot-instructions">{routine.instruction}</p>
      <dl class="fact-list">
        <div><dt>Schedule</dt><dd>{routine.runAfter ? `After ${workspace.routines.find((item) => item.id === routine.runAfter)?.name ?? "another automation"}` : scheduleLabel(routine)}</dd></div>
        <div><dt>Next run</dt><dd id="routine-next">{routine.enabled ? (routine.runAfter ? "After the previous one" : when(routine.nextRun)) : "Paused"}</dd></div>
        <div><dt>Approvals</dt><dd id="routine-asking">{routine.runWithoutAsking ? "Runs without asking" : "Asks before each tool call"}</dd></div>
        <div><dt>Time zone</dt><dd>{routine.timeZone.replaceAll("_", " ")}</dd></div>
      </dl>
      {routine.lastError && <p class="field-error" role="alert">{routine.lastError}</p>}
      {error && <p class="field-error" role="alert">{error}</p>}
      <h3 class="routine-history-title">History</h3>
      {runs.length === 0 && <p class="empty-small">This hasn't run yet.</p>}
      {runs.map((run) => (
        <a key={run.id} class="routine-run" data-status={run.status} href={run.chatId ? `#/chat/${run.chatId}` : undefined}>
          <span><strong>{STATUS[run.status]}</strong><small>{new Date(run.startedAt).toLocaleString()} · {TRIGGER[run.trigger]}</small></span>
          {run.summary && <small class="routine-summary">{run.summary}</small>}
        </a>
      ))}
    </>
  );
}

function RoutinesPanel({ workspace, selected, editing, onEdit }: {
  workspace: Workspace;
  selected?: string;
  editing?: "new" | "edit";
  onEdit: (next?: "new" | "edit") => void;
}) {
  const routine = workspace.routines.find((item) => item.id === selected);
  const finish = (saved?: Routine) => {
    onEdit(undefined);
    void workspace.refreshRoutines();
    if (saved) location.hash = `#/automations/${saved.id}`;
  };

  return (
    <div class="directory-layout">
      <div class="surface directory-list">
        <div class="directory-list-content">
          {workspace.routines.length === 0 && (
            <div class="automation-list-empty">
              <span class="automation-empty-mark"><Icon name="clock" /></span>
              <strong>No automations yet</strong>
              <p>Create a routine to schedule work on your host, even when this tab is closed.</p>
            </div>
          )}
          {workspace.routines.map((item) => (
            <a key={item.id} class={item.id === selected ? "directory-row selected" : "directory-row"} href={`#/automations/${item.id}`}>
              <span class="directory-row-text">
                <span class="directory-row-name">{item.name}</span>
                <small>{scheduleLabel(item)}</small>
              </span>
              <i class={item.enabled ? "state-dot on" : "state-dot"} title={item.enabled ? "On" : "Paused"} />
            </a>
          ))}
        </div>
      </div>
      <div id="routine-detail" class="surface directory-detail">
        {editing ? (
          <Editor key={editing} routine={editing === "edit" ? routine : undefined} workspace={workspace} onDone={finish} />
        ) : routine ? (
          <Detail key={routine.id} routine={routine} workspace={workspace} onEdit={() => onEdit("edit")} />
        ) : (
          <div class="automation-detail-empty">
            <span class="automation-empty-mark"><Icon name="calendar" /></span>
            <h2>{workspace.routines.length ? "Choose an automation" : "Give Sysmate a routine"}</h2>
            <p>{workspace.routines.length ? "Select a routine from the list to inspect its schedule, settings and run history." : "Create your first automation to let Sysmate handle recurring work for you."}</p>
            {workspace.routines.length === 0 && <button class="button button-primary" type="button" onClick={() => onEdit("new")}><Icon name="plus" /> Create automation</button>}
          </div>
        )}
      </div>
    </div>
  );
}

const NEW_LABEL: Record<Mode, string> = { routine: "New automation", watch: "New watch", hook: "New hook" };

export function AutomationsView({ workspace }: { workspace: Workspace }) {
  const [route, setRoute] = useState(routeFromHash);
  const [editing, setEditing] = useState<"new" | "edit">();
  useEffect(() => {
    const update = () => {
      setRoute(routeFromHash());
      setEditing(undefined);
    };
    addEventListener("hashchange", update);
    return () => removeEventListener("hashchange", update);
  }, []);

  return (
    <section id="automations-view" class="view directory-view">
      <div class="view-title-row">
        <div>
          <h1>Automations</h1>
          <p>Work that runs on a schedule, on a condition, or the moment something happens.</p>
        </div>
        <div class="directory-title-actions">
          {route.mode === "watch" && (
            <TemplateBar kind="watch" item={workspace.watches.find((item) => item.id === route.id)} onImported={async (data) => {
              const saved = await saveWatch(data);
              void workspace.refreshWatches();
              location.hash = `#/automations/watch/${saved.id}`;
            }} />
          )}
          <button id="new-routine" class="button button-soft" type="button" onClick={() => setEditing("new")}><Icon name="plus" /> {NEW_LABEL[route.mode]}</button>
        </div>
      </div>
      <nav class="surface-switch automation-modes" aria-label="Kinds of automation">
        {MODES.map((item) => (
          <a
            key={item.id}
            class={item.id === route.mode ? "surface-switch-tab active" : "surface-switch-tab"}
            href={item.href}
            aria-current={item.id === route.mode ? "page" : undefined}
          >
            {item.label}
          </a>
        ))}
      </nav>
      {route.mode === "routine" && <RoutinesPanel workspace={workspace} selected={route.id} editing={editing} onEdit={setEditing} />}
      {route.mode === "watch" && <WatchesPanel workspace={workspace} selected={route.id} editing={editing} onEdit={setEditing} />}
      {route.mode === "hook" && <HooksPanel workspace={workspace} selected={route.id} editing={editing} onEdit={setEditing} />}
    </section>
  );
}
