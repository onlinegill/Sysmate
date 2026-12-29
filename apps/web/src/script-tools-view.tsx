import { useEffect, useState } from "preact/hooks";
import { deleteScriptTool, getScriptTool, listScriptTools, runScriptTool, saveScriptTool, type ScriptToolInfo } from "./api";
import { Icon } from "./icon";
import { useUnsavedGuard } from "./unsaved";
import type { Workspace } from "./workspace";

type Draft = { id?: string; name: string; description: string; inputs: string; script: string };
const EMPTY: Draft = { name: "", description: "", inputs: "{\n  \"properties\": {},\n  \"required\": []\n}", script: "" };

export function ScriptToolsView({ workspace }: { workspace: Workspace }) {
  const [items, setItems] = useState<ScriptToolInfo[]>([]);
  const [draft, setDraft] = useState<Draft>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [testOutput, setTestOutput] = useState("");
  // What the server holds for the open tool, so a test run never runs an older script than the one on screen.
  const [saved, setSaved] = useState<Draft>();
  const changed = (a?: Draft, b?: Draft) => !a || !b || a.name !== b.name || a.description !== b.description || a.inputs !== b.inputs || a.script !== b.script;
  const unsaved = draft !== undefined && changed(draft, saved);
  useUnsavedGuard(unsaved);

  const confirmDiscard = () => !unsaved || window.confirm("Discard your unsaved changes?");

  const refresh = () => listScriptTools().then(setItems).catch((failure: Error) => setError(failure.message));
  useEffect(() => { void refresh(); }, []);

  const edit = async (id: string) => {
    if (!confirmDiscard()) return;
    try {
      setError("");
      setTestOutput("");
      const tool = await getScriptTool(id);
      setDraft(tool);
      setSaved(tool);
    } catch (failure) {
      setError((failure as Error).message);
    }
  };

  const submit = async (event: Event) => {
    event.preventDefault();
    if (!draft) return;
    setBusy(true);
    setError("");
    try {
      await saveScriptTool(draft);
      setDraft(undefined);
      setSaved(undefined);
      setTestOutput("");
      await refresh();
      workspace.refreshTools();
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: string) => {
    if (!window.confirm("Delete this script tool? Bots will no longer see it.")) return;
    try {
      await deleteScriptTool(id);
      await refresh();
      workspace.refreshTools();
    } catch (failure) {
      setError((failure as Error).message);
    }
  };

  /** Tests what is on screen: unsaved edits are saved first, then the saved tool runs. */
  const testRun = async () => {
    if (!draft?.id) return;
    setBusy(true);
    setTestOutput("Running…");
    try {
      if (unsaved) {
        const stored = await saveScriptTool(draft);
        setSaved(stored);
        setDraft({ ...draft, id: stored.id });
        void refresh();
        workspace.refreshTools();
      }
      const { output } = await runScriptTool(draft.id, {});
      setTestOutput(output);
    } catch (failure) {
      setTestOutput((failure as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section id="script-tools-view" class="view" aria-labelledby="script-tools-title">
      <div class="view-title-row">
        <div>
          <h1 id="script-tools-title">Script tools</h1>
          <p>Local Python tools your bots can call. Each runs in its own folder, not a sandbox, and asks your approval first.</p>
        </div>
        <div class="directory-title-actions">
          <button
            id="new-script-tool"
            class="button button-soft"
            type="button"
            onClick={() => {
              if (!confirmDiscard()) return;
              setDraft({ ...EMPTY });
              setSaved({ ...EMPTY });
              setTestOutput("");
              setError("");
            }}
          ><Icon name="plus" /> New tool</button>
        </div>
      </div>

      {error && <p class="field-error" role="alert">{error}</p>}

      {draft && (
        <form id="script-tool-form" class="settings-group skill-form" onSubmit={submit}>
          <label class="field-label" for="script-tool-name">Name</label>
          <input id="script-tool-name" class="dialog-input" placeholder="daily_weather_report" required maxLength={64} value={draft.name} onInput={(event) => setDraft({ ...draft, name: event.currentTarget.value })} />
          <label class="field-label" for="script-tool-desc">Description</label>
          <input id="script-tool-desc" class="dialog-input" placeholder="List the 5 most recent tickets." required maxLength={2000} value={draft.description} onInput={(event) => setDraft({ ...draft, description: event.currentTarget.value })} />
          <label class="field-label" for="script-tool-inputs">Inputs (JSON)</label>
          <textarea id="script-tool-inputs" class="dialog-input" rows={4} spellcheck={false} value={draft.inputs} onInput={(event) => setDraft({ ...draft, inputs: event.currentTarget.value })} />
          <label class="field-label" for="script-tool-script">Python script</label>
          <textarea id="script-tool-script" class="dialog-input script-editor" rows={14} spellcheck={false} placeholder={'import sys, json\n\nargs = json.loads(sys.argv[sys.argv.index("--input") + 1])\nprint("hello", args.get("name", "world"))'} value={draft.script} onInput={(event) => setDraft({ ...draft, script: event.currentTarget.value })} />
          <p class="field-help">Reads its arguments from a JSON string after <code>--input</code>. Prints the result to stdout. Runs in its own folder, not a sandbox, with a 30s timeout.</p>
          <div class="settings-actions">
            {draft.id && <button class="button button-soft button-small" type="button" disabled={busy} onClick={testRun}>{unsaved ? "Save and test run" : "Test run"}</button>}
            <button class="button button-primary button-small" type="submit" disabled={busy}>Save tool</button>
            <button class="button button-soft button-small" type="button" onClick={() => { if (!confirmDiscard()) return; setDraft(undefined); setSaved(undefined); setTestOutput(""); }}>Cancel</button>
          </div>
          {draft.id && testOutput !== "" && (
            <pre class="script-test-output">{testOutput}</pre>
          )}
        </form>
      )}

      {items.length === 0 && !draft ? (
        <div class="directory-empty">
          <span class="directory-empty-mark"><Icon name="terminal" /></span>
          <div class="directory-empty-copy">
            <h2>No script tools yet</h2>
            <p>Create a local Python tool and make it available to the bots you trust. Each tool runs in its own folder and asks for approval first.</p>
          </div>
        </div>
      ) : (
        <div class="settings-group">
          {items.map((item) => (
            <div key={item.id} class="settings-row" data-script-tool={item.id}>
              <span>
                <strong>{item.name}</strong>
                <small>{item.description}</small>
              </span>
              <span class="settings-actions">
                <button class="button button-soft button-small" type="button" onClick={() => void edit(item.id)}>Edit</button>
                <button class="button button-soft button-small" type="button" onClick={() => void remove(item.id)}>Delete</button>
              </span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
