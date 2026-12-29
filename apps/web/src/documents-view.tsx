import { useEffect, useState } from "preact/hooks";
import type { Document } from "@sysmate/contracts";
import { deleteDocument, listDocuments, saveDocument } from "./api";
import { buildDocx } from "./docx";
import { Icon } from "./icon";
import { useUnsavedGuard } from "./unsaved";

const NEW = "__new__";

export function DocumentsView() {
  const [docs, setDocs] = useState<Document[]>();
  const [selected, setSelected] = useState<string>();
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const refresh = () => listDocuments().then(setDocs).catch((failure) => setError((failure as Error).message));
  useEffect(() => { void refresh(); }, []);

  const open = (doc?: Document) => {
    setSelected(doc ? doc.id : NEW);
    setTitle(doc ? doc.title : "");
    setBody(doc ? doc.body : "");
    setError(undefined);
  };

  const save = async () => {
    if (!title.trim()) { setError("Enter a title."); return; }
    setBusy(true);
    setError(undefined);
    try {
      const input = selected === NEW ? { title, body } : { id: selected, title, body };
      const saved = await saveDocument(input);
      await refresh();
      open(saved);
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: string) => {
    if (!window.confirm("Delete this document?")) return;
    setBusy(true);
    setError(undefined);
    try {
      await deleteDocument(id);
      await refresh();
      if ((selected === id) || selected === undefined) open();
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const exportDoc = (doc: Document) => {
    const blob = new Blob([doc.body], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${doc.title.replace(/[^\w.-]+/g, "-")}.md`;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const exportDocx = (doc: Document) => {
    const bytes = buildDocx(doc.title, doc.body);
    const blob = new Blob([bytes.buffer as ArrayBuffer], {
      type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${doc.title.replace(/[^\w.-]+/g, "-")}.docx`;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const current = docs?.find((doc) => doc.id === selected);
  const dirty = selected !== undefined && (selected === NEW
    ? title.trim() !== "" || body.trim() !== ""
    : current !== undefined && (title !== current.title || body !== current.body));
  useUnsavedGuard(dirty);
  const words = body.trim() ? body.trim().split(/\s+/).length : 0;

  /** Opening another document never drops unsaved work without asking. */
  const openChecked = (doc?: Document) => {
    if (dirty && !window.confirm("Discard your unsaved changes?")) return;
    open(doc);
  };

  // Ctrl+S / ⌘S saves the open document, as in any editor.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s" && selected) {
        event.preventDefault();
        if (!busy) void save();
      }
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  });

  return (
    <section id="documents-view" class="view documents-view" aria-labelledby="documents-title">
      <div class="view-title-row">
        <div>
          <h1 id="documents-title">Documents</h1>
          <p>Write and keep notes, plans and drafts on this host.</p>
        </div>
        <button id="new-document" class="button button-soft" type="button" onClick={() => openChecked()}><Icon name="plus" /> New document</button>
      </div>
      {error && <div class="inline-notice" role="alert">{error}</div>}
      <div class="documents-layout">
        <nav class="surface documents-list" aria-label="All documents">
          <div class="surface-heading"><div><h2>All documents</h2></div>{docs && docs.length > 0 && <span class="documents-count">{docs.length}</span>}</div>
          {docs === undefined && <p class="panel-empty">Loading…</p>}
          {docs && docs.length === 0 && <p class="panel-empty">No documents yet. Start one here, or ask a bot to write one in a chat.</p>}
          {docs?.map((doc) => (
            <button
              key={doc.id}
              type="button"
              class={`document-row ${selected === doc.id ? "selected" : ""}`}
              aria-current={selected === doc.id ? "true" : undefined}
              onClick={() => openChecked(doc)}
            >
              <Icon name="file" />
              <span class="document-row-text">
                <span class="document-row-title">{doc.title}</span>
                <span class="document-row-meta">{edited(doc.updatedAt)}</span>
              </span>
            </button>
          ))}
        </nav>
        <div class="surface editor-panel document-editor">
          {selected ? (
            <>
              <header class="editor-toolbar document-toolbar">
                <input
                  id="document-title"
                  class="document-title-input"
                  value={title}
                  placeholder="Untitled document"
                  aria-label="Document title"
                  onInput={(event) => setTitle(event.currentTarget.value)}
                />
                <div class="editor-actions">
                  <span class={`save-state ${dirty ? "unsaved" : ""}`} role="status">
                    {busy ? "Saving…" : dirty ? "Unsaved changes" : selected === NEW ? "" : "Saved"}
                  </span>
                  {current && (
                    <>
                      <button class="icon-button" type="button" aria-label="Download as Word" title="Download as Word (.docx)" onClick={() => exportDocx(current)}><Icon name="file" /></button>
                      <button class="icon-button" type="button" aria-label="Download as Markdown" title="Download as Markdown (.md)" onClick={() => exportDoc(current)}><Icon name="download" /></button>
                      <button class="icon-button danger-icon" type="button" aria-label="Delete document" title="Delete document" disabled={busy} onClick={() => remove(current.id)}><Icon name="trash" /></button>
                    </>
                  )}
                  <button id="save-document" class="button button-primary button-small" type="button" disabled={busy || (!dirty && selected !== NEW)} onClick={save}>Save</button>
                </div>
              </header>
              <textarea
                id="document-body"
                class="document-body"
                value={body}
                placeholder="Start writing. Markdown works: # headings, - lists, **bold**."
                aria-label="Document text"
                onInput={(event) => setBody(event.currentTarget.value)}
              />
              <footer class="editor-footer">
                <span>{words} {words === 1 ? "word" : "words"} · {body.length} characters</span>
                <span>{current ? `Saved ${edited(current.updatedAt)}` : "Not saved yet"} · Ctrl/⌘ S to save</span>
              </footer>
            </>
          ) : (
            <div class="editor-empty">
              <Icon name="book" />
              <h3>No document open</h3>
              <p>Pick one from the list, or start a new one.</p>
              <button class="button button-soft button-small" type="button" onClick={() => open()}><Icon name="plus" /> New document</button>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

/** "just now", "5 min ago", "Nov 3": when it was last saved, as a person would say it. */
function edited(at: number): string {
  const minutes = Math.round((Date.now() - at) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 24 * 60) return `${Math.round(minutes / 60)} h ago`;
  return new Date(at).toLocaleDateString([], { month: "short", day: "numeric", year: new Date(at).getFullYear() === new Date().getFullYear() ? undefined : "numeric" });
}
