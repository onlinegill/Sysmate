import type { FileContent, FileEntry } from "@sysmate/contracts";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { createFile, deleteFile, listFolder, readFile, writeFile } from "./api";
import { Icon } from "./icon";
import { useUnsavedGuard } from "./unsaved";
import type { Workspace } from "./workspace";

const formatSize = (bytes: number) =>
  bytes < 1024 ? `${bytes} B` : bytes < 1024 ** 2 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`;

const parentOf = (path: string) => path.split("/").slice(0, -1).join("/");

function NewFileDialog({ onCreate, onClose }: { onCreate: (name: string) => Promise<string | undefined>; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState("");
  const [error, setError] = useState<string>();
  useEffect(() => dialog.current?.showModal(), []);
  return (
    <dialog ref={dialog} class="app-dialog" aria-labelledby="new-file-title" onClose={onClose}>
      <form
        onSubmit={async (event) => {
          event.preventDefault();
          const failure = await onCreate(name.trim());
          if (failure) setError(failure);
          else onClose();
        }}
      >
        <div class="dialog-top">
          <span class="dialog-symbol"><Icon name="file" /></span>
          <button class="icon-button" type="button" aria-label="Close dialog" onClick={onClose}><Icon name="close" /></button>
        </div>
        <h2 id="new-file-title">Create a file.</h2>
        <p class="dialog-description">Create a plain text file in the current folder.</p>
        <label class="field-label" for="new-file-name">File name</label>
        <input id="new-file-name" class="dialog-input" type="text" placeholder="notes.txt" autocomplete="off" spellcheck={false} required value={name} onInput={(event) => setName(event.currentTarget.value)} />
        {error && <p class="field-error" role="alert">{error}</p>}
        <div class="dialog-actions">
          <button type="button" class="button button-soft" onClick={onClose}>Cancel</button>
          <button type="submit" class="button button-primary">Create file <Icon name="arrow" /></button>
        </div>
      </form>
    </dialog>
  );
}

function ConfirmDelete({ name, onConfirm, onClose }: { name: string; onConfirm: () => void; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => dialog.current?.showModal(), []);
  return (
    <dialog ref={dialog} class="app-dialog" aria-labelledby="delete-file-title" onClose={onClose}>
      <h2 id="delete-file-title">Delete {name}?</h2>
      <p class="dialog-description">This permanently removes the file. It can't be undone.</p>
      <div class="dialog-actions">
        <button type="button" class="button button-soft" onClick={onClose}>Cancel</button>
        <button type="button" class="button button-primary" onClick={() => { onConfirm(); onClose(); }}>Delete</button>
      </div>
    </dialog>
  );
}

export function FilesView({ workspace }: { workspace: Workspace }) {
  const { fail } = workspace;
  const [folder, setFolder] = useState("");
  const [entries, setEntries] = useState<FileEntry[]>();
  const [file, setFile] = useState<FileContent>();
  const [draft, setDraft] = useState("");
  const [status, setStatus] = useState("Choose a text file");
  const [error, setError] = useState<string>();
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const dirty = file !== undefined && draft !== file.content;

  const load = useCallback(
    async (path: string) => {
      try {
        const listing = await listFolder(path);
        setFolder(listing.path);
        setEntries(listing.entries);
        setError(undefined);
      } catch (failure) {
        fail(failure);
        setError((failure as Error).message);
      }
    },
    [fail],
  );

  useEffect(() => void load(""), [load]);

  useUnsavedGuard(dirty);

  const show = (content: FileContent) => {
    setFile(content);
    setDraft(content.content);
    setStatus("Saved");
    setError(undefined);
  };

  const open = async (entry: FileEntry) => {
    if (dirty && !confirm("Discard your unsaved changes?")) return;
    try {
      show(await readFile(entry.path));
    } catch (failure) {
      setError((failure as Error).message);
    }
  };

  const save = async () => {
    if (!file || !dirty) return;
    setStatus("Saving…");
    try {
      show(await writeFile(file.path, draft, file.modified));
      await load(folder);
    } catch (failure) {
      setStatus("Not saved");
      setError((failure as Error).message);
    }
  };

  const create = async (name: string) => {
    try {
      show(await createFile(folder, name));
      // Not awaited: the dialog must close at once so the editor can take input.
      void load(folder);
      return undefined;
    } catch (failure) {
      return (failure as Error).message;
    }
  };

  const remove = async () => {
    if (!file) return;
    try {
      await deleteFile(file.path);
      setFile(undefined);
      setDraft("");
      setStatus("Choose a text file");
      await load(folder);
    } catch (failure) {
      setError((failure as Error).message);
    }
  };

  const fileName = file?.path.split("/").at(-1);

  return (
    <section id="files-view" class="view files-view" aria-labelledby="files-title">
      <div class="view-title-row">
        <div>
          <h1 id="files-title">Files &amp; folders</h1>
          <p>Browse and edit text files in the workspace exposed by your host.</p>
        </div>
        <button id="new-file-button" type="button" class="button button-soft" onClick={() => { if (!dirty || confirm("Discard your unsaved changes?")) setCreating(true); }}>
          <Icon name="plus" /> New file
        </button>
      </div>
      {error && <div class="inline-notice" role="alert">{error}</div>}
      <div class="files-layout">
        <div class="surface file-browser">
          <div class="file-browser-bar">
            <button id="folder-up" class="icon-button" type="button" disabled={!folder} aria-label="Parent directory" title="Parent directory" onClick={() => load(parentOf(folder))}><Icon name="back" /></button>
            <span class="folder-path">{folder || "Workspace root"}</span>
            <button id="files-refresh" class="icon-button" type="button" aria-label="Refresh files" title="Refresh files" onClick={() => load(folder)}><Icon name="refresh" /></button>
          </div>
          <div class="file-list-head"><span>NAME</span><span>SIZE</span></div>
          <div class="file-list">
            {entries === undefined && <div class="empty-small">Loading files…</div>}
            {entries?.length === 0 && <div class="empty-small">This folder is empty.</div>}
            {entries?.map((entry) => (
              <button
                key={entry.path}
                type="button"
                class={entry.path === file?.path ? "file-row selected" : "file-row"}
                disabled={entry.type === "link"}
                title={entry.type === "link" ? "Links can't be opened here" : entry.name}
                data-action="file"
                onClick={() => (entry.type === "folder" ? load(entry.path) : open(entry))}
              >
                <span class="file-row-name">
                  <Icon name={entry.type === "folder" ? "folder" : "file"} />
                  <span>{entry.name}</span>
                </span>
                {entry.type === "file" && <span class="file-size">{formatSize(entry.size)}</span>}
              </button>
            ))}
          </div>
        </div>
        <div class="surface editor-panel">
          <div class="editor-toolbar">
            <div class="editor-file-name"><Icon name="file" /><span id="editor-name">{fileName ?? "No file selected"}</span></div>
            <div class="editor-actions">
              <span id="editor-status">{dirty ? "Unsaved changes" : status}</span>
              {file && (
                <button id="delete-file" class="icon-button" type="button" aria-label="Delete file" title="Delete file" onClick={() => setDeleting(true)}><Icon name="trash" /></button>
              )}
              <button id="save-file" class="button button-primary button-small" type="button" disabled={!dirty} onClick={save}><Icon name="check" /> Save</button>
            </div>
          </div>
          {file ? (
            <textarea
              id="file-editor"
              class="file-editor"
              aria-label="File contents"
              spellcheck={false}
              value={draft}
              onInput={(event) => setDraft(event.currentTarget.value)}
              onKeyDown={(event) => {
                if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
                  event.preventDefault();
                  void save();
                }
              }}
            />
          ) : (
            <div class="editor-empty">
              <Icon name="edit" />
              <h3>No file open</h3>
              <p>Select a text file or create a new one to start editing.</p>
            </div>
          )}
          <div class="editor-footer"><span id="editor-location">{file?.path ?? "No file open"}</span><span>Plain text editor</span></div>
        </div>
      </div>
      {creating && <NewFileDialog onCreate={create} onClose={() => setCreating(false)} />}
      {deleting && <ConfirmDelete name={fileName ?? "this file"} onConfirm={remove} onClose={() => setDeleting(false)} />}
    </section>
  );
}
