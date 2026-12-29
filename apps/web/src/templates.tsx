import type { TemplateKind } from "@sysmate/contracts";
import { buildTemplate, parseTemplate, templateFilename } from "@sysmate/contracts";
import { useRef, useState } from "preact/hooks";

/**
 * Export/import a bot or a watch as a small JSON file. Export scrubs contact details and
 * credentials before anything is written; import never restores approval grants or ids.
 */
export function TemplateBar({ kind, item, onImported }: {
  kind: TemplateKind;
  item?: Record<string, unknown>;
  onImported: (data: Record<string, unknown>) => Promise<unknown>;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [note, setNote] = useState<string>();
  const [busy, setBusy] = useState(false);

  const exportNow = () => {
    if (!item) return;
    const { file, redactions } = buildTemplate(kind, item);
    const name = typeof item.name === "string" ? item.name : kind;
    const url = URL.createObjectURL(new Blob([JSON.stringify(file, null, 2)], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = templateFilename(kind, name);
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
    setNote(redactions
      ? `Exported. ${redactions} contact detail${redactions === 1 ? "" : "s"} or credential${redactions === 1 ? "" : "s"} removed.`
      : "Exported.");
  };

  const importNow = async (file: File | undefined) => {
    if (!file) return;
    setBusy(true);
    try {
      const data = parseTemplate(await file.text(), kind);
      await onImported(data);
      setNote(`Imported ${String(data.name)}. Approvals stay off until you turn them on.`);
    } catch (failure) {
      setNote((failure as Error).message);
    } finally {
      setBusy(false);
      if (input.current) input.current.value = "";
    }
  };

  return (
    <span class="template-bar">
      <input ref={input} type="file" accept="application/json,.json" hidden onChange={(event) => void importNow(event.currentTarget.files?.[0])} />
      <button id={`${kind}-export-template`} class="button button-soft button-small" type="button" disabled={!item}
        title={item ? `Download this ${kind} as a template` : `Select a ${kind} to export it`}
        onClick={exportNow}>
        Export
      </button>
      <button id={`${kind}-import-template`} class="button button-soft button-small" type="button" disabled={busy} onClick={() => input.current?.click()}>
        Import
      </button>
      {note && <small class="field-help template-note" role="status">{note}</small>}
    </span>
  );
}
