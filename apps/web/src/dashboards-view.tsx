import { useEffect, useState } from "preact/hooks";
import type { Dashboard, DashboardWidget } from "@sysmate/contracts";
import { deleteDashboard, listDashboards, saveDashboard } from "./api";
import { Icon } from "./icon";
import { useUnsavedGuard } from "./unsaved";

const NEW = "__new__";
const uid = () => Math.random().toString(36).slice(2, 10);

/**
 * Dashboards open as a board: widgets laid out as tiles to read at a glance. Edit switches
 * the same board into its editor; Done saves and goes back to the board.
 */
export function DashboardsView() {
  const [boards, setBoards] = useState<Dashboard[]>();
  const [selected, setSelected] = useState<string>();
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState("");
  const [widgets, setWidgets] = useState<DashboardWidget[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const refresh = () => listDashboards().then((list) => { setBoards(list); return list; }).catch((failure) => { setError((failure as Error).message); return undefined; });
  useEffect(() => { void refresh(); }, []);

  const current = boards?.find((board) => board.id === selected);

  const open = (board?: Dashboard) => {
    setSelected(board ? board.id : NEW);
    setEditing(!board);
    setTitle(board ? board.title : "");
    setWidgets(board ? board.widgets : []);
    setError(undefined);
  };

  const dirty = editing && (selected === NEW
    ? title.trim() !== "" || widgets.length > 0
    : current !== undefined && (title !== current.title || JSON.stringify(widgets) !== JSON.stringify(current.widgets)));
  useUnsavedGuard(dirty);

  /** Opening another dashboard never drops unsaved edits without asking. */
  const openChecked = (board?: Dashboard) => {
    if (dirty && !window.confirm("Discard your unsaved changes?")) return;
    open(board);
  };

  const startEdit = () => {
    if (!current) return;
    setTitle(current.title);
    setWidgets(current.widgets);
    setEditing(true);
  };

  const cancelEdit = () => {
    if (current) open(current);
    else { setSelected(undefined); setEditing(false); }
  };

  const addWidget = (kind: DashboardWidget["kind"]) => {
    setWidgets([...widgets, { id: uid(), kind, title: "", text: "", rows: [] }]);
  };

  const patchWidget = (id: string, patch: Partial<DashboardWidget>) => {
    setWidgets(widgets.map((widget) => widget.id === id ? { ...widget, ...patch } : widget));
  };

  const removeWidget = (id: string) => {
    setWidgets(widgets.filter((widget) => widget.id !== id));
  };

  const moveWidget = (id: string, step: -1 | 1) => {
    const index = widgets.findIndex((widget) => widget.id === id);
    const target = index + step;
    if (index < 0 || target < 0 || target >= widgets.length) return;
    const next = [...widgets];
    [next[index], next[target]] = [next[target] as DashboardWidget, next[index] as DashboardWidget];
    setWidgets(next);
  };

  const save = async () => {
    if (!title.trim()) { setError("Give the dashboard a title."); return; }
    setBusy(true);
    setError(undefined);
    try {
      // Blank list lines are dropped, so a list never shows empty rows.
      const clean = widgets.map((widget) => widget.kind === "list" ? { ...widget, rows: (widget.rows ?? []).map((row) => row.trim()).filter(Boolean) } : widget);
      const input = selected === NEW ? { title, widgets: clean } : { id: selected, title, widgets: clean };
      const saved = await saveDashboard(input);
      await refresh();
      open(saved);
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: string) => {
    if (!window.confirm("Delete this dashboard?")) return;
    setBusy(true);
    setError(undefined);
    try {
      await deleteDashboard(id);
      await refresh();
      setSelected(undefined);
      setEditing(false);
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section id="dashboards-view" class="view dashboards-view" aria-labelledby="dashboards-title">
      <div class="view-title-row">
        <div>
          <h1 id="dashboards-title">Dashboards</h1>
          <p>Pin text and lists to keep an eye on what matters.</p>
        </div>
        <button id="new-dashboard" class="button button-soft" type="button" onClick={() => openChecked()}><Icon name="plus" /> New dashboard</button>
      </div>
      {error && <div class="inline-notice" role="alert">{error}</div>}
      <div class="documents-layout">
        <nav class="surface documents-list" aria-label="All dashboards">
          <div class="surface-heading"><div><h2>All dashboards</h2></div>{boards && boards.length > 0 && <span class="documents-count">{boards.length}</span>}</div>
          {boards === undefined && <p class="panel-empty">Loading…</p>}
          {boards && boards.length === 0 && <p class="panel-empty">No dashboards yet. Start one here, or ask a bot to build one in a chat.</p>}
          {boards?.map((board) => (
            <button
              key={board.id}
              type="button"
              class={`document-row ${selected === board.id ? "selected" : ""}`}
              aria-current={selected === board.id ? "true" : undefined}
              onClick={() => openChecked(board)}
            >
              <Icon name="chart" />
              <span class="document-row-text">
                <span class="document-row-title">{board.title}</span>
                <span class="document-row-meta">{board.widgets.length} {board.widgets.length === 1 ? "widget" : "widgets"} · {ago(board.updatedAt)}</span>
              </span>
            </button>
          ))}
        </nav>

        {!selected && (
          <div class="surface editor-panel document-editor">
            <div class="editor-empty">
              <Icon name="chart" />
              <h3>No dashboard open</h3>
              <p>Pick one from the list, or start a new one.</p>
              <button class="button button-soft button-small" type="button" onClick={() => openChecked()}><Icon name="plus" /> New dashboard</button>
            </div>
          </div>
        )}

        {selected && !editing && current && (
          <article class="board" aria-labelledby="board-title">
            <header class="board-head">
              <div class="board-head-copy">
                <h2 id="board-title">{current.title}</h2>
                <p>{current.widgets.length} {current.widgets.length === 1 ? "widget" : "widgets"} · updated {ago(current.updatedAt)}</p>
              </div>
              <button class="button button-soft button-small" type="button" onClick={startEdit}><Icon name="edit" /> Edit</button>
            </header>
            {current.widgets.length === 0 ? (
              <div class="board-empty">
                <Icon name="chart" />
                <p>This dashboard has no widgets yet.</p>
                <button class="button button-soft button-small" type="button" onClick={startEdit}><Icon name="plus" /> Add widgets</button>
              </div>
            ) : (
              <div class="board-grid">
                {current.widgets.map((widget) => <Tile key={widget.id} widget={widget} />)}
              </div>
            )}
          </article>
        )}

        {selected && editing && (
          <div class="surface editor-panel document-editor">
            <header class="editor-toolbar document-toolbar">
              <input id="dashboard-title" class="document-title-input" value={title} placeholder="Untitled dashboard" aria-label="Dashboard title" onInput={(event) => setTitle(event.currentTarget.value)} />
              <div class="editor-actions">
                {selected !== NEW && (
                  <button class="icon-button danger-icon" type="button" aria-label="Delete dashboard" title="Delete dashboard" disabled={busy} onClick={() => remove(selected)}><Icon name="trash" /></button>
                )}
                <button class="button button-soft button-small" type="button" disabled={busy} onClick={cancelEdit}>Cancel</button>
                <button id="save-dashboard" class="button button-primary button-small" type="button" disabled={busy} onClick={save}>{busy ? "Saving…" : "Done"}</button>
              </div>
            </header>
            <div class="widgets-editor">
              {widgets.length === 0 && <p class="panel-empty">No widgets yet. Add a note or a list below.</p>}
              {widgets.map((widget, index) => (
                <div class="widget-editor" key={widget.id}>
                  <div class="widget-editor-head">
                    <span class="widget-kind">{widget.kind === "text" ? "Note" : "List"}</span>
                    <input class="widget-title-input" value={widget.title ?? ""} placeholder="Widget title" aria-label="Widget title" onInput={(event) => patchWidget(widget.id, { title: event.currentTarget.value })} />
                    <button class="icon-button" type="button" aria-label="Move up" title="Move up" disabled={index === 0} onClick={() => moveWidget(widget.id, -1)}><Icon name="chevron" class="chevron-up" /></button>
                    <button class="icon-button" type="button" aria-label="Move down" title="Move down" disabled={index === widgets.length - 1} onClick={() => moveWidget(widget.id, 1)}><Icon name="chevron" class="chevron-down" /></button>
                    <button class="icon-button danger-icon" type="button" aria-label="Remove widget" title="Remove widget" onClick={() => removeWidget(widget.id)}><Icon name="trash" /></button>
                  </div>
                  {widget.kind === "text" ? (
                    <textarea class="dialog-input widget-text" rows={3} value={widget.text ?? ""} placeholder="What it should say" aria-label="Widget text" onInput={(event) => patchWidget(widget.id, { text: event.currentTarget.value })} />
                  ) : (
                    <textarea class="dialog-input widget-text" rows={4} value={(widget.rows ?? []).join("\n")} placeholder="One item per line" aria-label="List items, one per line" onInput={(event) => patchWidget(widget.id, { rows: event.currentTarget.value.split("\n") })} />
                  )}
                </div>
              ))}
              <div class="widget-add">
                <button class="button button-soft button-small" type="button" onClick={() => addWidget("text")}><Icon name="plus" /> Note</button>
                <button class="button button-soft button-small" type="button" onClick={() => addWidget("list")}><Icon name="plus" /> List</button>
              </div>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

/** One widget as it reads on the board: a note, or a list with its count. */
function Tile({ widget }: { widget: DashboardWidget }) {
  const rows = (widget.rows ?? []).map((row) => row.trim()).filter(Boolean);
  const text = (widget.text ?? "").trim();
  return (
    <section class={`board-tile ${widget.kind}`}>
      <header class="board-tile-head">
        <Icon name={widget.kind === "list" ? "layers" : "file"} />
        <h3>{widget.title?.trim() || (widget.kind === "list" ? "List" : "Note")}</h3>
        {widget.kind === "list" && <span class="board-count">{rows.length}</span>}
      </header>
      {widget.kind === "list" ? (
        rows.length
          ? <ul class="board-list">{rows.map((row, index) => <li key={index}>{row}</li>)}</ul>
          : <p class="board-tile-empty">Nothing on this list.</p>
      ) : (
        text ? <p class={text.length <= 80 ? "board-note short" : "board-note"}>{text}</p> : <p class="board-tile-empty">This note is empty.</p>
      )}
    </section>
  );
}

/** "just now", "5 min ago", "Nov 3": when it last changed, as a person would say it. */
function ago(at: number): string {
  const minutes = Math.round((Date.now() - at) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 24 * 60) return `${Math.round(minutes / 60)} h ago`;
  return new Date(at).toLocaleDateString([], { month: "short", day: "numeric" });
}
