import type { ConsolidationRun, Memory } from "@sysmate/contracts";
import type { JSX } from "preact";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { addMemory, consolidateMemory, deleteMemory, listMemories, memoryConsolidations, updateMemory } from "./api";
import { Icon } from "./icon";
import type { Workspace } from "./workspace";

/* A memory box starts at 2 rows and grows with what you write, up to the max-height
   `.memory-textarea` sets in day.css, then it scrolls. */

/** Fit a textarea to its content: 2 rows at rest, up to the max-height its stylesheet sets, then it
   scrolls. It also runs on mount, so a prefilled edit shows all of itself instead of starting clipped. */
function useGrow(value: string) {
  const box = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    // Collapse first: measured against the previous height, scrollHeight reports that height back and
    // the box only ever grows.
    element.style.height = "auto";
    const { borderTopWidth, borderBottomWidth, maxHeight } = getComputedStyle(element);
    // scrollHeight is content + padding, but the height we set is border-box: add the frame back, or a
    // box that just fits its text shows a scrollbar and clips the last line.
    const frame = parseFloat(borderTopWidth) + parseFloat(borderBottomWidth);
    const cap = parseFloat(maxHeight);
    const fit = element.scrollHeight + frame;
    element.style.height = `${Number.isFinite(cap) ? Math.min(fit, cap) : fit}px`;
  }, [value]);
  return box;
}

/** Enter writes a line inside the box; Cmd/Ctrl+Enter saves the form it sits in — as far as the form's
   own Save button allows it. */
function saveOnCommandEnter(event: JSX.TargetedKeyboardEvent<HTMLTextAreaElement>) {
  if (!(event.metaKey || event.ctrlKey) || event.key !== "Enter") return;
  const form = event.currentTarget.form;
  if (!form || form.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled) return;
  event.preventDefault();
  form.requestSubmit();
}

/** What one tidy-up did, in the owner's words. */
const tidySummary = (run: ConsolidationRun): string => {
  if (run.error) return `The last tidy-up stopped: ${run.error}`;
  if (!run.merged) return `${run.trigger === "daily" ? "The daily tidy-up" : "That tidy-up"} found nothing to fold (${run.scanned} read).`;
  const groups = run.groupsMerged === 1 ? "1 group" : `${run.groupsMerged} groups`;
  return `${run.trigger === "daily" ? "The daily tidy-up" : "That tidy-up"} folded ${run.merged} duplicate${run.merged === 1 ? "" : "s"} out of ${groups}.`;
};

export function MemoryView({ workspace }: { workspace: Workspace }) {
  const { fail, memoryEvents } = workspace;
  const [memories, setMemories] = useState<Memory[]>();
  const [text, setText] = useState("");
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<{ id: string; content: string }>();
  const [runs, setRuns] = useState<ConsolidationRun[]>();
  const [tidying, setTidying] = useState(false);
  const refresh = useCallback(() => listMemories().then(setMemories).catch(fail), [fail]);
  // The tidy-up log is a nicety: an empty profile has no runs, and that is not a failure to report.
  const refreshRuns = useCallback(() => memoryConsolidations().then(setRuns).catch(() => undefined), []);
  useEffect(() => void refresh(), [refresh, memoryEvents]);
  // A server-side tidy-up changes the rows, so the log reloads with them.
  useEffect(() => void refreshRuns(), [refreshRuns, memoryEvents]);
  const tidy = async () => {
    setTidying(true);
    try {
      await consolidateMemory();
      await Promise.all([refresh(), refreshRuns()]);
    } catch (cause) {
      fail(cause);
    } finally {
      setTidying(false);
    }
  };
  const addBox = useGrow(text);
  const editBox = useGrow(editing?.content ?? "");
  const shown = memories?.filter((item) => item.content.toLowerCase().includes(query.trim().toLowerCase()));
  const lastRun = runs?.[0];

  return (
    <section id="memory-view" class="view directory-view">
      <div class="view-title-row">
        <div>
          <h1>Memory</h1>
          <p>Facts your bots can recall. You can read, change or delete all of them.</p>
        </div>
      </div>
      <div class="surface memory-list">
        <form class="settings-inline" onSubmit={(event) => { event.preventDefault(); addMemory(text).then(() => { setText(""); return refresh(); }).catch(fail); }}>
          <textarea id="memory-input" class="dialog-input memory-textarea" aria-label="Add a memory" placeholder="Add something to remember" maxLength={2000} rows={2} ref={addBox} value={text} onInput={(event) => setText(event.currentTarget.value)} onKeyDown={saveOnCommandEnter} />
          <button class="button button-soft button-small" type="submit" disabled={!text.trim()}>Save</button>
        </form>
        <input class="dialog-input" type="search" aria-label="Search memory" placeholder="Search memory" value={query} onInput={(event) => setQuery(event.currentTarget.value)} />
        {shown?.length === 0 && <div class="panel-empty">{query ? "Nothing matches." : "Nothing saved yet. Ask a bot to remember something and it appears here."}</div>}
        {shown?.map((item) => (
          <div key={item.id} class="memory-row">
            {editing?.id === item.id ? (
              <form class="settings-inline" onSubmit={(event) => { event.preventDefault(); updateMemory(item.id, editing.content).then(() => { setEditing(undefined); return refresh(); }).catch(fail); }}>
                <textarea class="dialog-input memory-textarea" aria-label="Edit memory" maxLength={2000} rows={2} ref={editBox} value={editing.content} onInput={(event) => setEditing({ id: item.id, content: event.currentTarget.value })} onKeyDown={saveOnCommandEnter} />
                <button class="button button-soft button-small" type="submit">Save</button>
              </form>
            ) : (
              <>
                <span><strong>{item.content}</strong><small>{item.source}</small></span>
                <button class="ghost-icon" type="button" data-action="edit" aria-label="Edit memory" title="Edit" onClick={() => setEditing({ id: item.id, content: item.content })}><Icon name="edit" /></button>
                <button class="ghost-icon" type="button" data-action="delete" aria-label="Delete memory" title="Delete" onClick={() => deleteMemory(item.id).then(refresh).catch(fail)}><Icon name="trash" /></button>
              </>
            )}
          </div>
        ))}
      </div>
      <div class="surface memory-tidy">
        <div class="settings-inline">
          <button id="tidy-memory" class="button button-soft button-small" type="button" disabled={tidying} onClick={() => void tidy()}>
            {tidying ? "Tidying…" : "Tidy up now"}
          </button>
          <small id="tidy-summary">
            {lastRun ? `${tidySummary(lastRun)} · ${new Date(lastRun.createdAt).toLocaleString()}` : "Sysmate folds repeated memories into one once a day. Nothing tidied yet."}
          </small>
        </div>
        {lastRun?.detail.map((group) => (
          <div key={group.kept} class="memory-row">
            <span>
              <strong>{group.keptContent}</strong>
              <small>Kept. Folded away: {group.merged.map((item) => item.content).join(" · ")}</small>
            </span>
          </div>
        ))}
      </div>
    </section>
  );
}
