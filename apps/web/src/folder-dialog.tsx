import type { Chat, FolderBrowse } from "@sysmate/contracts";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { browseFolders, createFolder, setChatFolder } from "./api";
import { Icon } from "./icon";

export function FolderDialog(props: {
  folder: string | null;
  autoEdit: boolean;
  chatId?: string;
  onDraft: (draft: { folder: string; autoEdit: boolean } | undefined) => void;
  onSaved: (chat: Chat) => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [chosen, setChosen] = useState(props.folder);
  const [browsing, setBrowsing] = useState(false);
  const [listing, setListing] = useState<FolderBrowse>();
  const [address, setAddress] = useState("");
  const [picked, setPicked] = useState<string>();
  const [naming, setNaming] = useState(false);
  const [newName, setNewName] = useState("");
  const [autoEdit, setAutoEdit] = useState(props.autoEdit);
  const [error, setError] = useState<string>();
  const latest = useRef(0);

  useEffect(() => dialog.current?.showModal(), []);

  // Only the newest request counts, so a slow first load can't overwrite a later one.
  const open = useCallback(async (target?: string) => {
    latest.current += 1;
    const request = latest.current;
    try {
      const next = await browseFolders(target);
      if (request !== latest.current) return false;
      setListing(next);
      setAddress(next.path);
      setPicked(undefined);
      setError(undefined);
      return true;
    } catch (failure) {
      if (request === latest.current) setError((failure as Error).message);
      return false;
    }
  }, []);

  const browse = async () => {
    setBrowsing(true);
    setError(undefined);
    // The saved folder may be gone, so fall back to the top.
    if (!(await open(chosen ?? undefined)) && chosen) await open();
  };

  const apply = async (folder: string | null) => {
    try {
      if (props.chatId) props.onSaved(await setChatFolder(props.chatId, folder, autoEdit));
      else props.onDraft(folder ? { folder, autoEdit } : undefined);
      props.onClose();
    } catch (failure) {
      setError((failure as Error).message);
    }
  };

  const create = async () => {
    if (!listing) return;
    try {
      const created = await createFolder(`${listing.path}/${newName.trim()}`);
      setNewName("");
      setNaming(false);
      if (await open(listing.path)) setPicked(created.path.split("/").pop());
    } catch (failure) {
      setError((failure as Error).message);
    }
  };

  const selection = !listing ? undefined : picked ? `${listing.path}/${picked}` : listing.allowed ? listing.path : undefined;
  const select = () => {
    if (!selection) return;
    setChosen(selection);
    setBrowsing(false);
    setError(undefined);
  };

  const close = <button class="icon-button" type="button" aria-label="Close dialog" onClick={props.onClose}><Icon name="close" /></button>;
  const newFolder = <button id="folder-new" type="button" class="button button-soft button-small" onClick={() => setNaming(true)}><Icon name="plus" /><span>New folder</span></button>;

  return (
    <dialog ref={dialog} class={browsing ? "app-dialog folder-dialog folder-browsing" : "app-dialog folder-dialog"} aria-labelledby="folder-title" onClose={props.onClose}>
      {browsing ? (
        <>
          <div class="folder-browser-top">
            <button id="folder-back" class="icon-button" type="button" aria-label="Back to project folder" onClick={() => { setBrowsing(false); setError(undefined); }}><Icon name="back" /></button>
            <h2 id="folder-title">Choose a folder</h2>
            {newFolder}
            {close}
          </div>
          <form class="folder-address" onSubmit={(event) => { event.preventDefault(); void open(address); }}>
            <button id="folder-up" class="icon-button" type="button" aria-label="Up one level" title="Up one level" disabled={!listing?.parent} onClick={() => listing?.parent && open(listing.parent)}><Icon name="arrow" /></button>
            <input id="folder-path" class="dialog-input" aria-label="Folder path" placeholder={listing ? `${listing.root}/site` : ""} spellcheck={false} autocomplete="off" value={address} onInput={(event) => setAddress(event.currentTarget.value)} />
            <button class="button button-soft button-small" type="submit">Go</button>
          </form>
          {naming && (
            <form class="folder-naming" onSubmit={(event) => { event.preventDefault(); void create(); }}>
              <Icon name="folder" />
              <input id="new-folder-name" class="dialog-input" aria-label="New folder name" placeholder="New folder name" autocomplete="off" spellcheck={false} autofocus value={newName} onInput={(event) => setNewName(event.currentTarget.value)} />
              <button class="button button-primary button-small" type="submit" disabled={!newName.trim()}>Create</button>
              <button class="button button-soft button-small" type="button" onClick={() => { setNaming(false); setNewName(""); }}>Cancel</button>
            </form>
          )}
          <div class="folder-space">
            {listing?.folders.map((name) => (
              <div key={name} class={picked === name ? "folder-tile picked" : "folder-tile"}>
                <button type="button" class="folder-tile-main" aria-pressed={picked === name} title={name} onClick={() => setPicked(name)} onDblClick={() => open(`${listing.path}/${name}`)}>
                  <Icon name="folder" /><span>{name}</span>
                </button>
                <button type="button" class="folder-tile-enter" aria-label={`Open ${name}`} title="Open" onClick={() => open(`${listing.path}/${name}`)}><Icon name="chevron" /></button>
              </div>
            ))}
            {listing?.folders.length === 0 && (
              <div class="folder-space-empty">
                <Icon name="folder" />
                <strong>{listing.path === listing.root ? "No projects yet" : "No folders inside this one"}</strong>
                <span>Create a folder and the bot can work in it.</span>
              </div>
            )}
          </div>
          {listing?.contextFile ? (
            <p class="folder-context"><Icon name="file" />AGENTS.md found — its instructions apply to every reply in this folder.</p>
          ) : null}
          {error && <p class="field-error" role="alert">{error}</p>}
          <div class="folder-browser-foot">
            <span id="folder-selection" title={selection}>{selection ?? "Select a folder, or create a new one."}</span>
            <button type="button" class="button button-soft" onClick={() => { setBrowsing(false); setError(undefined); }}>Cancel</button>
            <button id="folder-select" type="button" class="button button-primary" disabled={!selection} onClick={select}>Select</button>
          </div>
        </>
      ) : (
        <>
          <div class="dialog-top">
            <span class="dialog-symbol"><Icon name="folder" /></span>
            {close}
          </div>
          <h2 id="folder-title">Project folder</h2>
          <p class="dialog-description">The bot works inside this folder on your host. It can't reach files outside it, except by running commands you approve.</p>
          <div class="folder-current">
            <Icon name="folder" />
            <span id="folder-chosen" title={chosen ?? undefined}>{chosen ?? "No folder chosen"}</span>
            <button id="folder-open" type="button" class={chosen ? "button button-soft button-small" : "button button-primary button-small"} onClick={() => void browse()}>Open</button>
          </div>
          <label class="folder-auto">
            <input id="folder-auto-edit" type="checkbox" checked={autoEdit} onChange={(event) => setAutoEdit(event.currentTarget.checked)} />
            <span><strong>Auto-approve file edits in this folder</strong><small>Commands and deletes still ask. You won't review each change first.</small></span>
          </label>
          {error && <p class="field-error" role="alert">{error}</p>}
          <div class="dialog-actions">
            {props.folder && <button id="remove-folder" type="button" class="button button-soft" onClick={() => apply(null)}>Remove folder</button>}
            <button type="button" class="button button-soft" onClick={props.onClose}>Cancel</button>
            <button id="use-folder" type="button" class="button button-primary" disabled={!chosen} onClick={() => apply(chosen)}>Use this folder</button>
          </div>
        </>
      )}
    </dialog>
  );
}
