import type { FeedItem, FeedKind, Idea } from "@sysmate/contracts";
import { useEffect, useState } from "preact/hooks";
import { deleteIdea, dismissIdea, generateIdeas, readAllFeed, readFeedItem, refreshFeed, saveIdea } from "./api";
import { Icon } from "./icon";
import type { Workspace } from "./workspace";

const KIND_LABELS: Record<FeedKind, string> = {
  task: "Task",
  reminder: "Reminder",
  watch: "Watch",
  goal: "Goal",
  memory: "Memory",
};

const moment = (time: number) => new Date(time).toLocaleString();

/** `#/feed/ideas` shows what Sysmate would like to do next; anything else shows what has happened. */
const modeFromHash = (): "feed" | "ideas" => (/^#\/feed\/ideas/.test(location.hash) ? "ideas" : "feed");

export function FeedView({ workspace }: { workspace: Workspace }) {
  const { feed, feedUnread, ideas, fail } = workspace;
  const [mode, setMode] = useState<"feed" | "ideas">(modeFromHash());
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string>();
  const [error, setError] = useState<string>();
  const [openId, setOpenId] = useState<string>();

  useEffect(() => {
    const onHash = () => setMode(modeFromHash());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  /** Run one feed action and show what went wrong in the panel instead of the global toast. */
  const act = async (task: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    setError(undefined);
    setNote(undefined);
    try {
      await task();
      if (done) setNote(done);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "That did not work.");
    } finally {
      setBusy(false);
    }
  };

  const groups: [string, Idea[]][] = [
    ["Worth a look", ideas.filter((idea) => idea.state === "new")],
    ["Kept", ideas.filter((idea) => idea.state === "saved")],
    ["Set aside", ideas.filter((idea) => idea.state === "dismissed")],
  ];

  return (
    <section id="feed-view" class="view directory-view">
      <div class="view-title-row">
        <div>
          <h1>Feed</h1>
          <p>What has finished, what fired and what Sysmate thinks is worth doing next.</p>
        </div>
        <nav class="surface-switch feed-modes" aria-label="Switch between the feed and ideas">
          <a class={mode === "feed" ? "surface-switch-tab active" : "surface-switch-tab"} href="#/feed" aria-current={mode === "feed" ? "page" : undefined}>
            Feed
          </a>
          <a class={mode === "ideas" ? "surface-switch-tab active" : "surface-switch-tab"} href="#/feed/ideas" aria-current={mode === "ideas" ? "page" : undefined}>
            Ideas
          </a>
        </nav>
      </div>

      {error ? <p class="field-error">{error}</p> : null}
      {note ? <p class="feed-note">{note}</p> : null}

      {mode === "feed" ? (
        <div class="surface feed-panel">
          <div class="settings-inline">
            <button class="button button-soft button-small" type="button" disabled={busy} onClick={() => void act(() => refreshFeed().then(workspace.refreshFeed), "Looked over what has finished.")}>
              <Icon name="refresh" /> Look again
            </button>
            <button class="button button-soft button-small" type="button" disabled={busy || feedUnread === 0} onClick={() => void act(() => readAllFeed().then(workspace.refreshFeed), "Marked everything read.")}>
              <Icon name="check" /> Mark all read
            </button>
            <small id="feed-count">
              {feed.length === 0 ? "Nothing has finished yet." : `${feed.length} shown · ${feedUnread} unread`}
            </small>
          </div>
          {feed.length === 0 && (
            <div class="feed-empty">
              <span class="feed-empty-mark"><Icon name="bell" /></span>
              <div class="feed-empty-copy">
                <strong>Nothing has finished yet</strong>
                <p>Completed tasks, reminders, watch results and goal updates will collect here as Sysmate works.</p>
              </div>
            </div>
          )}
          {feed.map((item: FeedItem) => {
            const open = openId === item.id;
            return (
              <div key={item.id} class={`${item.readAt === null ? "feed-item unread" : "feed-item"}${open ? " open" : ""}`}>
                <button
                  class="feed-item-main"
                  type="button"
                  aria-expanded={item.body ? open : undefined}
                  aria-controls={item.body && open ? `feed-body-${item.id}` : undefined}
                  title={item.body ? (open ? "Hide the full text" : "Read the full text") : "Mark as read"}
                  onClick={() => {
                    if (!item.body) {
                      if (item.readAt === null) void act(() => readFeedItem(item.id).then(workspace.refreshFeed));
                      return;
                    }
                    setOpenId(open ? undefined : item.id);
                    // Opening is reading: mark it in the background without blocking the click.
                    if (!open && item.readAt === null) void act(() => readFeedItem(item.id).then(workspace.refreshFeed));
                  }}
                >
                  <span class="feed-title-row">
                    <strong>{item.title}</strong>
                    {item.body ? <Icon name="chevron" class="feed-chev" /> : null}
                  </span>
                  {item.body && !open ? <small class="feed-preview">{item.body}</small> : null}
                  {item.body && open ? <span id={`feed-body-${item.id}`} class="feed-body">{item.body}</span> : null}
                </button>
                <span class={`feed-kind feed-kind-${item.kind}`}>{KIND_LABELS[item.kind]}</span>
                <small class="feed-time">{moment(item.createdAt)}</small>
              </div>
            );
          })}
        </div>
      ) : (
        <div class="surface feed-panel">
          <div class="settings-inline">
            <button id="generate-ideas" class="button button-soft button-small" type="button" disabled={busy} onClick={() => void act(() => generateIdeas(), "Sysmate is thinking it over. New ideas appear here.")}>
              <Icon name="spark" /> Ask Sysmate for ideas
            </button>
            <small id="idea-count">
              {ideas.length === 0 ? "No ideas yet. Ask Sysmate and it will suggest some from your goals and memories." : `${ideas.length} ideas`}
            </small>
          </div>
          {groups.map(([label, list]) =>
            list.length === 0 ? null : (
              <div class="idea-group" key={label}>
                <h2 class="idea-group-title">{label}</h2>
                {list.map((idea: Idea) => (
                  <div class="idea-card" key={idea.id}>
                    <span>
                      <strong>{idea.title}</strong>
                      {idea.pitch ? <small>{idea.pitch}</small> : null}
                    </span>
                    {idea.state === "new" ? (
                      <button class="button button-soft button-small" type="button" disabled={busy} onClick={() => void act(() => saveIdea(idea.id))}>Keep</button>
                    ) : null}
                    {idea.state !== "dismissed" ? (
                      <button class="button button-soft button-small" type="button" disabled={busy} onClick={() => void act(() => dismissIdea(idea.id))}>Set aside</button>
                    ) : null}
                    <button class="ghost-icon" type="button" data-action="delete" aria-label={`Delete idea ${idea.title}`} title="Delete" onClick={() => void act(() => deleteIdea(idea.id))}>
                      <Icon name="trash" />
                    </button>
                  </div>
                ))}
              </div>
            ),
          )}
        </div>
      )}
    </section>
  );
}
