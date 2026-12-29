import type { MediaItem, MediaKind } from "@sysmate/contracts";
import { useEffect, useState } from "preact/hooks";
import { deleteMedia, drawPicture, speakLine } from "./api";
import { Icon } from "./icon";
import type { Workspace } from "./workspace";

const KIND_LABELS: Record<MediaKind, string> = {
  audio: "Clip",
  image: "Picture",
};

const moment = (time: number) => new Date(time).toLocaleString([], { month: "numeric", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
const size = (bytes: number) => `${Math.max(1, Math.round(bytes / 1024))} kB`;

/** `#/media/audio` and `#/media/pictures` narrow the list; anything else shows everything. */
const filterFromHash = (): MediaKind | undefined => {
  if (/^#\/media\/audio/.test(location.hash)) return "audio";
  if (/^#\/media\/pictures/.test(location.hash)) return "image";
  return undefined;
};

export function MediaView({ workspace }: { workspace: Workspace }) {
  const { media, settings, fail } = workspace;
  const [filter, setFilter] = useState<MediaKind | undefined>(filterFromHash());
  const [spoken, setSpoken] = useState("");
  const [wanted, setWanted] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string>();
  const [error, setError] = useState<string>();

  const voiceOn = settings?.["sysmate.voice.engine"] === "on";
  const picturesOn = settings?.["sysmate.images.enabled"] === "on";

  useEffect(() => {
    const onHash = () => setFilter(filterFromHash());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  /** Run one media action and show what went wrong in the panel instead of the global toast. */
  /** Resolves true when the task worked, so a form keeps its prompt after a failure. */
  const act = async (task: () => Promise<unknown>, done?: string): Promise<boolean> => {
    setBusy(true);
    setError(undefined);
    setNote(undefined);
    try {
      await task();
      workspace.refreshMedia();
      if (done) setNote(done);
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "That did not work.");
      return false;
    } finally {
      setBusy(false);
    }
  };

  const items = filter === undefined ? media : media.filter((item) => item.kind === filter);

  return (
    <section id="media-view" class="view directory-view">
      <div class="view-title-row">
        <div>
          <h1>Made by Sysmate</h1>
          <p>Clips Sysmate said out loud and pictures Sysmate drew for this profile.</p>
        </div>
        <nav class="surface-switch media-modes" aria-label="Filter what Sysmate made">
          <a class={filter === undefined ? "surface-switch-tab active" : "surface-switch-tab"} href="#/media" aria-current={filter === undefined ? "page" : undefined}>
            All
          </a>
          <a class={filter === "audio" ? "surface-switch-tab active" : "surface-switch-tab"} href="#/media/audio" aria-current={filter === "audio" ? "page" : undefined}>
            Clips
          </a>
          <a class={filter === "image" ? "surface-switch-tab active" : "surface-switch-tab"} href="#/media/pictures" aria-current={filter === "image" ? "page" : undefined}>
            Pictures
          </a>
        </nav>
      </div>

      {error ? <p class="field-error">{error}</p> : null}
      {note ? <p class="media-note">{note}</p> : null}

      <div class="surface media-make">
        <form
          class="media-form"
          onSubmit={(event) => {
            event.preventDefault();
            void act(() => speakLine(spoken), "Sysmate made the clip.").then((ok) => { if (ok) setSpoken(""); });
          }}
        >
          <label class="media-field">
            <span>Say it out loud</span>
            <input
              id="media-speak"
              class="dialog-input"
              maxLength={2000}
              value={spoken}
              placeholder="What should Sysmate say?"
              disabled={busy || !voiceOn}
              onInput={(event) => setSpoken(event.currentTarget.value)}
            />
          </label>
          <button class="button button-primary" type="submit" disabled={busy || !voiceOn || spoken.trim().length === 0}>
            <Icon name="voice" /> Speak
          </button>
          {voiceOn ? null : <small class="media-hint">Sysmate's own voice is switched off. Turn it on in Settings.</small>}
        </form>

        <form
          class="media-form"
          onSubmit={(event) => {
            event.preventDefault();
            void act(() => drawPicture(wanted), "Sysmate drew the picture.").then((ok) => { if (ok) setWanted(""); });
          }}
        >
          <label class="media-field">
            <span>Draw a picture</span>
            <input
              id="media-draw"
              class="dialog-input"
              maxLength={800}
              value={wanted}
              placeholder="Describe the picture you want."
              disabled={busy || !picturesOn}
              onInput={(event) => setWanted(event.currentTarget.value)}
            />
          </label>
          <button class="button button-soft" type="submit" disabled={busy || !picturesOn || wanted.trim().length === 0}>
            <Icon name="paint" /> Draw
          </button>
          {picturesOn ? null : <small class="media-hint">Picture making is switched off. Turn it on in Settings.</small>}
        </form>
      </div>

      <div class="surface media-panel">
        <div class="settings-inline">
          <small id="media-count" class={media.length === 0 ? undefined : "media-facts"}>
            {media.length === 0 ? "Sysmate has not made anything yet." : filter === undefined ? `${media.length} made` : `${items.length} of ${media.length} shown`}
          </small>
        </div>
        {items.length === 0 && (
          <div class="panel-empty">Ask Sysmate to say something or draw something, here or in a chat, and it lands here.</div>
        )}
        {items.map((item: MediaItem) => (
          <div key={item.id} class="media-item">
            {item.kind === "audio" ? (
              <audio class="media-audio" controls preload="metadata" src={item.url} />
            ) : (
              <a class="media-picture" href={item.url} target="_blank" rel="noreferrer noopener">
                <img class="media-thumb" src={item.url} alt={item.prompt} loading="lazy" />
              </a>
            )}
            <div class="media-body">
              <strong>{item.prompt}</strong>
              <small>
                {KIND_LABELS[item.kind]} <span class="media-facts">{size(item.bytes)} · {moment(item.createdAt)}</span>
              </small>
            </div>
            <button class="ghost-icon" type="button" data-action="delete" aria-label={`Delete ${KIND_LABELS[item.kind].toLowerCase()}`} title="Delete" onClick={() => void act(() => deleteMedia(item.id), "Deleted.")}>
              <Icon name="trash" />
            </button>
          </div>
        ))}
      </div>
    </section>
  );
}
