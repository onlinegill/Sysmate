import type { Goal, GoalActivity, GoalDetail } from "@sysmate/contracts";
import { useEffect, useState } from "preact/hooks";
import { createGoal, getGoal, logGoal, setGoalStatus, updateGoal } from "./api";
import { Icon } from "./icon";
import type { Workspace } from "./workspace";

const idFromHash = () => /^#\/goals\/([\w-]+)$/.exec(location.hash)?.[1];
const day = (time: number | null) => (time ? new Date(time).toLocaleDateString() : "No due date");
const moment = (time: number) => new Date(time).toLocaleString();
/** A due date as the value a datetime picker expects, in the browser's zone. */
const pickerValue = (time: number | null) => {
  const date = time === null ? new Date(Date.now() + 7 * 86_400_000) : new Date(time);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
};
const dueFromPicker = (value: string): number | null => {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
};

function Editor({ goal, workspace, onDone }: { goal?: Goal; workspace: Workspace; onDone: (saved?: Goal) => void }) {
  const [title, setTitle] = useState(goal?.title ?? "");
  const [description, setDescription] = useState(goal?.description ?? "");
  const [due, setDue] = useState(pickerValue(goal?.dueAt ?? null));
  const [attention, setAttention] = useState(goal?.attention ?? false);
  const [error, setError] = useState<string>();

  const submit = async (event: SubmitEvent) => {
    event.preventDefault();
    const dueAt = dueFromPicker(due);
    try {
      const saved = goal
        ? await updateGoal(goal.id, { title, description, dueAt, attention })
        : await createGoal({ title, description, dueAt, attention });
      setError(undefined);
      onDone(saved);
    } catch (failure) {
      setError((failure as Error).message);
    }
  };

  return (
    <form class="goal-editor" onSubmit={submit}>
      <label class="field-label" for="goal-title">Goal</label>
      <input id="goal-title" class="dialog-input" value={title} onInput={(event) => setTitle(event.currentTarget.value)} placeholder="What are you working towards?" required />
      <label class="field-label" for="goal-description">What completing it means</label>
      <textarea id="goal-description" class="dialog-input" rows={4} value={description} onInput={(event) => setDescription(event.currentTarget.value)} placeholder="Optional. How you will know it is done." />
      <label class="field-label" for="goal-due">Due</label>
      <input id="goal-due" type="datetime-local" class="dialog-input" value={due} onChange={(event) => setDue(event.currentTarget.value)} />
      <label class="goal-attention">
        <input type="checkbox" checked={attention} onChange={(event) => setAttention(event.currentTarget.checked)} />
        Keep this in front of me
      </label>
      {error && <p class="field-error" role="alert">{error}</p>}
      <div class="dialog-actions">
        <button type="button" class="button button-soft" onClick={() => onDone()}>Cancel</button>
        <button type="submit" class="button button-primary">{goal ? "Save goal" : "Track goal"}</button>
      </div>
    </form>
  );
}

function Detail({ goal, workspace, onEdit }: { goal: Goal; workspace: Workspace; onEdit: () => void }) {
  const [detail, setDetail] = useState<GoalDetail>();
  const [note, setNote] = useState("");
  const [error, setError] = useState<string>();

  const load = () => getGoal(goal.id).then(setDetail).catch(workspace.fail);
  useEffect(() => { void load(); }, [goal.id]);

  const act = (action: () => Promise<unknown>) =>
    action().then(() => { setError(undefined); return load(); }).then(workspace.refreshGoals).catch((failure: Error) => setError(failure.message));

  const addNote = (event: SubmitEvent) => {
    event.preventDefault();
    const text = note.trim();
    if (!text) return;
    void act(async () => {
      await logGoal(goal.id, text);
      setNote("");
    });
  };

  return (
    <>
      <header class="detail-head">
        <div>
          <h2>{goal.title}</h2>
          <span class={goal.status === "active" ? "state-chip on" : "state-chip"}>{goal.status === "active" ? "Active" : "Complete"}</span>
          {goal.attention && <span class="state-chip on">In front of you</span>}
        </div>
        <div class="directory-actions">
          <button id="goal-status" class="button button-primary" type="button" onClick={() => act(() => setGoalStatus(goal.id, goal.status === "active" ? "completed" : "active"))}>
            {goal.status === "active" ? <><Icon name="check" /> Complete</> : <><Icon name="refresh" /> Reopen</>}
          </button>
          <button id="goal-attention" class="button button-soft" type="button" onClick={() => act(() => updateGoal(goal.id, { attention: !goal.attention }))}>
            {goal.attention ? "Take off the board" : "Keep in front of me"}
          </button>
          <button id="goal-edit" class="button button-soft" type="button" onClick={onEdit}>Edit</button>
        </div>
      </header>
      {goal.description && <p class="bot-instructions">{goal.description}</p>}
      <dl class="fact-list">
        <div><dt>Due</dt><dd>{day(goal.dueAt)}</dd></div>
        <div><dt>Started</dt><dd>{moment(goal.createdAt)}</dd></div>
        <div><dt>Last change</dt><dd>{moment(goal.updatedAt)}</dd></div>
      </dl>
      <form class="goal-note" onSubmit={addNote}>
        <label class="field-label" for="goal-note">Add an update</label>
        <textarea id="goal-note" class="dialog-input" rows={3} value={note} onInput={(event) => setNote(event.currentTarget.value)} placeholder="What happened since last time?" />
        <div class="dialog-actions">
          <button type="submit" class="button button-primary">Log it</button>
        </div>
      </form>
      {error && <p class="field-error" role="alert">{error}</p>}
      <div class="goal-timeline">
        {(detail?.activity ?? []).map((item: GoalActivity) => (
          <div key={item.id} class="goal-activity">
            <span class="goal-activity-note">{item.note}</span>
            <small>{moment(item.createdAt)}</small>
          </div>
        ))}
        {!detail?.activity.length && <p class="empty-small">Nothing logged on this goal yet.</p>}
      </div>
    </>
  );
}

export function GoalsView({ workspace }: { workspace: Workspace }) {
  const [selected, setSelected] = useState(idFromHash());
  const [editing, setEditing] = useState<"new" | "edit">();

  useEffect(() => {
    const update = () => setSelected(idFromHash());
    addEventListener("hashchange", update);
    return () => removeEventListener("hashchange", update);
  }, []);
  const goal = workspace.goals.find((item) => item.id === selected);

  const finish = (saved?: Goal) => {
    setEditing(undefined);
    void workspace.refreshGoals();
    if (saved) location.hash = `#/goals/${saved.id}`;
  };

  return (
    <section id="goals-view" class="view directory-view">
      <div class="view-title-row">
        <div>
          <h1>Goals</h1>
          <p>Commitments you want tracked, each with a timeline of what happened to it.</p>
        </div>
        <button id="new-goal" class="button button-soft" type="button" onClick={() => setEditing("new")}><Icon name="plus" /> New goal</button>
      </div>
      <div class="directory-layout">
        <div class="surface directory-list">
          <div class="directory-list-content">
            {workspace.goals.length === 0 && (
              <div class="goal-list-empty">
                <span class="directory-empty-mark"><Icon name="work" /></span>
                <div class="directory-empty-copy">
                  <h2>No goals yet</h2>
                  <p>Keep important outcomes visible. Your bots can use your active goals as context when they help you.</p>
                </div>
                <button class="button button-primary" type="button" onClick={() => setEditing("new")}><Icon name="plus" /> Track your first goal</button>
              </div>
            )}
            {workspace.goals.map((item) => (
              <a key={item.id} class={item.id === selected ? "directory-row selected" : "directory-row"} href={`#/goals/${item.id}`}>
                <span class="directory-row-text">
                  <span class="directory-row-name">{item.title}</span>
                  <small>{item.status === "completed" ? "Complete" : day(item.dueAt)}</small>
                </span>
                <i class={item.status === "active" ? "state-dot on" : "state-dot"} title={item.status === "active" ? "Active" : "Complete"} />
              </a>
            ))}
          </div>
        </div>
        <div id="goal-detail" class="surface directory-detail">
          {editing ? (
            <Editor key={editing} goal={editing === "edit" ? goal : undefined} workspace={workspace} onDone={finish} />
          ) : goal ? (
            <Detail key={goal.id} goal={goal} workspace={workspace} onEdit={() => setEditing("edit")} />
          ) : (
            <div class="automation-detail-empty">
              <span class="automation-empty-mark"><Icon name="work" /></span>
              <h2>{workspace.goals.length ? "Choose a goal" : "Keep the important things in view"}</h2>
              <p>{workspace.goals.length ? "Select a goal to review its status, due date and progress notes." : "Create a goal to give yourself and your bots a shared view of what you're working towards."}</p>
              {workspace.goals.length === 0 && <button class="button button-primary" type="button" onClick={() => setEditing("new")}><Icon name="plus" /> Track a goal</button>}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
