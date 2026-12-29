import { randomUUID } from "node:crypto";
import type { FeedItem, FeedKind, ServerEvent } from "@sysmate/contracts";
import type { Db } from "./db.js";
import { UserError } from "./errors.js";
import type { SettingsStore } from "./settings.js";

const TICK_MS = 60_000;
/** How many finished things to look at per signal, per profile, per pass. */
const LOOKBACK = 50;
/** How many items one profile's feed keeps before the oldest fall off. */
const KEPT_ITEMS = 200;
const MAX_LIST = 100;
const DEFAULT_LIST = 30;
const TITLE_LENGTH = 120;
/** Feed bodies are the bot's own words — long enough for a full report, and the
 *  panel collapses them to a preview until opened. Newlines survive so the
 *  expanded reading view keeps the bot's own shape. */
const BODY_LENGTH = 8000;

const KINDS = new Set<string>(["task", "reminder", "watch", "goal", "memory"]);

/** One thing worth telling the owner about, before it is checked against what the feed already has. */
type Candidate = { source: string; kind: FeedKind; title: string; body: string; createdAt: number };

type ItemRow = {
  id: string;
  source: string;
  kind: string;
  title: string;
  body: string;
  created_at: number;
  read_at: number | null;
};

const toFeedItem = (row: ItemRow): FeedItem => ({
  id: row.id,
  source: row.source,
  kind: KINDS.has(row.kind) ? (row.kind as FeedKind) : "task",
  title: row.title,
  body: row.body,
  createdAt: row.created_at,
  readAt: row.read_at,
});

/** One line, no newlines, with an ellipsis when it runs long. */
const clip = (value: string | null | undefined, max: number): string => {
  const text = (value ?? "").replace(/\s+/g, " ").trim();
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(1, max - 1))}…`;
};

/** The full body, trimmed, with the owner's own line breaks kept, capped only
 *  so one runaway result cannot flood the feed. */
const fullBody = (value: string | null | undefined): string => {
  const text = (value ?? "").trim();
  if (text.length <= BODY_LENGTH) return text;
  return `${text.slice(0, Math.max(1, BODY_LENGTH - 1))}…`;
};

const firstLine = (value: string | null | undefined): string => clip((value ?? "").split("\n")[0], TITLE_LENGTH);

/**
 * Sysmate's own news feed. Nothing here is invented: every item comes from work that already happened in
 * this profile — a task that finished, a reminder that ran, a watch that fired, a note on a goal, a
 * memory tidy-up. Each item is keyed by what produced it, so the same news is never posted twice.
 */
export class Feed {
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly db: Db,
    private readonly settings: SettingsStore,
    private readonly publish: (event: ServerEvent) => void,
    private readonly tickMs = TICK_MS,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick().catch(() => undefined), this.tickMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  private async tick(): Promise<void> {
    if (this.settings.all()["sysmate.feed.enabled"] !== "on") return;
    const profiles = (await this.db.prepare("SELECT id FROM profiles").all()) as { id: string }[];
    for (const profile of profiles) await this.collect(profile.id).catch(() => undefined);
  }

  /** Look over this profile's finished work right now, whatever the schedule says. */
  async refresh(profileId: string): Promise<{ added: number; items: FeedItem[] }> {
    const added = await this.collect(profileId);
    return { added, items: (await this.list(profileId)).items };
  }

  async list(profileId: string, limit = DEFAULT_LIST): Promise<{ items: FeedItem[]; unread: number }> {
    const count = Math.max(1, Math.min(MAX_LIST, Math.trunc(limit) || DEFAULT_LIST));
    const rows = (await this.db
      .prepare("SELECT * FROM feed_items WHERE profile_id = ? ORDER BY created_at DESC LIMIT ?")
      .all(profileId, count)) as ItemRow[];
    const unread = (await this.db
      .prepare("SELECT COUNT(*) AS unread FROM feed_items WHERE profile_id = ? AND read_at IS NULL")
      .get(profileId)) as { unread: number };
    return { items: rows.map(toFeedItem), unread: Number(unread?.unread ?? 0) };
  }

  async unread(profileId: string): Promise<number> {
    const row = (await this.db
      .prepare("SELECT COUNT(*) AS unread FROM feed_items WHERE profile_id = ? AND read_at IS NULL")
      .get(profileId)) as { unread: number } | undefined;
    return Number(row?.unread ?? 0);
  }

  /** Mark one item read. Reading it again changes nothing. */
  async read(id: string, profileId: string, now = Date.now()): Promise<FeedItem> {
    const row = (await this.db.prepare("SELECT * FROM feed_items WHERE id = ? AND profile_id = ?").get(id, profileId)) as
      | ItemRow
      | undefined;
    if (!row) throw new UserError("not_found", "That item is not in this profile.");
    if (row.read_at === null) {
      await this.db.prepare("UPDATE feed_items SET read_at = ? WHERE id = ? AND profile_id = ?").run(now, id, profileId);
      this.publish({ type: "feed.updated" });
      return toFeedItem({ ...row, read_at: now });
    }
    return toFeedItem(row);
  }

  async readAll(profileId: string, now = Date.now()): Promise<number> {
    const result = await this.db
      .prepare("UPDATE feed_items SET read_at = ? WHERE profile_id = ? AND read_at IS NULL")
      .run(now, profileId);
    if (result.changes) this.publish({ type: "feed.updated" });
    return result.changes;
  }

  /** Read this profile's finished work and add whatever the feed has not already seen. */
  private async collect(profileId: string): Promise<number> {
    const found = [
      ...(await this.finishedTasks(profileId)),
      ...(await this.finishedReminders(profileId)),
      ...(await this.firedWatches(profileId)),
      ...(await this.goalNotes(profileId)),
      ...(await this.tidiedMemory(profileId)),
    ];
    let added = 0;
    let changed = 0;
    for (const item of found) {
      if (!item.title) continue;
      // A re-collected source refreshes its words (older, clipped bodies heal to
      // full text) but never duplicates the item or touches its read state. Only a
      // row that did not exist counts as new: xmax is 0 for an insert, not an update.
      const row = await this.db
        .prepare(
          `INSERT INTO feed_items (id, profile_id, source, kind, title, body, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (profile_id, source) DO UPDATE SET body = EXCLUDED.body, title = EXCLUDED.title
           WHERE feed_items.body <> EXCLUDED.body OR feed_items.title <> EXCLUDED.title
           RETURNING (xmax = 0) AS inserted`,
        )
        .get(randomUUID(), profileId, item.source, item.kind, item.title, item.body, item.createdAt) as { inserted: boolean } | undefined;
      if (row) changed += 1;
      if (row?.inserted) added += 1;
    }
    if (!changed) return 0;
    await this.db
      .prepare(
        `DELETE FROM feed_items WHERE profile_id = ? AND id NOT IN
         (SELECT id FROM feed_items WHERE profile_id = ? ORDER BY created_at DESC LIMIT ${KEPT_ITEMS})`,
      )
      .run(profileId, profileId);
    this.publish({ type: "feed.updated" });
    return added;
  }

  private async finishedTasks(profileId: string): Promise<Candidate[]> {
    const rows = (await this.db
      .prepare(
        `SELECT id, prompt, result, bot_name, finished_at FROM tasks
         WHERE profile_id = ? AND status = 'done' ORDER BY finished_at DESC LIMIT ${LOOKBACK}`,
      )
      .all(profileId)) as { id: string; prompt: string; result: string | null; bot_name: string; finished_at: number | null }[];
    return rows.map((row) => ({
      source: `task:${row.id}`,
      kind: "task" as const,
      title: firstLine(row.prompt) || "A background task finished",
      body: fullBody(`${row.bot_name} finished the task. ${row.result ?? ""}`),
      createdAt: row.finished_at ?? 0,
    }));
  }

  private async finishedReminders(profileId: string): Promise<Candidate[]> {
    const rows = (await this.db
      .prepare(
        `SELECT run.id, routine.name, run.summary, run.started_at FROM routine_runs run
         JOIN routines routine ON routine.id = run.routine_id
         WHERE routine.profile_id = ? AND run.status = 'completed' ORDER BY run.started_at DESC LIMIT ${LOOKBACK}`,
      )
      .all(profileId)) as { id: string; name: string; summary: string | null; started_at: number }[];
    return rows.map((row) => ({
      source: `reminder:${row.id}`,
      kind: "reminder" as const,
      title: `${row.name} ran`,
      body: fullBody(row.summary),
      createdAt: row.started_at,
    }));
  }

  private async firedWatches(profileId: string): Promise<Candidate[]> {
    const rows = (await this.db
      .prepare(
        `SELECT run.id, watch.name, run.summary, run.created_at FROM watch_runs run
         JOIN watches watch ON watch.id = run.watch_id
         WHERE watch.profile_id = ? AND run.outcome = 'fired' ORDER BY run.created_at DESC LIMIT ${LOOKBACK}`,
      )
      .all(profileId)) as { id: string; name: string; summary: string | null; created_at: number }[];
    return rows.map((row) => ({
      source: `watch:${row.id}`,
      kind: "watch" as const,
      title: `${row.name} fired`,
      body: fullBody(row.summary),
      createdAt: row.created_at,
    }));
  }

  private async goalNotes(profileId: string): Promise<Candidate[]> {
    const rows = (await this.db
      .prepare(
        `SELECT note.id, goal.title, note.note, note.created_at FROM goal_activity note
         JOIN goals goal ON goal.id = note.goal_id
         WHERE goal.profile_id = ? ORDER BY note.created_at DESC LIMIT ${LOOKBACK}`,
      )
      .all(profileId)) as { id: string; title: string; note: string; created_at: number }[];
    return rows.map((row) => ({
      source: `goal:${row.id}`,
      kind: "goal" as const,
      title: `Goal: ${row.title}`,
      body: fullBody(row.note),
      createdAt: row.created_at,
    }));
  }

  private async tidiedMemory(profileId: string): Promise<Candidate[]> {
    const rows = (await this.db
      .prepare(
        `SELECT id, merged, groups_merged, created_at FROM consolidation_runs
         WHERE profile_id = ? AND merged > 0 ORDER BY created_at DESC LIMIT ${LOOKBACK}`,
      )
      .all(profileId)) as { id: string; merged: number; groups_merged: number; created_at: number }[];
    return rows.map((row) => ({
      source: `memory:${row.id}`,
      kind: "memory" as const,
      title: "Memory tidied up",
      body: `${row.merged} repeated ${row.merged === 1 ? "note was" : "notes were"} folded into ${row.groups_merged} ${row.groups_merged === 1 ? "entry" : "entries"}.`,
      createdAt: row.created_at,
    }));
  }
}
