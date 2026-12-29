import { randomUUID } from "node:crypto";
import type {
  ConsolidationGroup,
  ConsolidationMerge,
  ConsolidationRun,
  Memory,
  ServerEvent,
} from "@sysmate/contracts";
import type { Db } from "./db.js";
import { UserError } from "./errors.js";
import { MemoryStore, words } from "./memory-store.js";
import type { SettingsStore } from "./settings.js";

const TICK_MS = 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** How many of a memory's words have to appear in another one before they count as the same note. */
const MIN_SHARED_WORDS = 2;
/** …and how much of the shorter of the two those words have to cover. */
const SHARED_RATIO = 0.75;
/** A pass reads the most recently touched memories and stops after this many. */
const MAX_SCAN = 500;
const KEPT_RUNS = 20;
const MAX_LOG_LIMIT = 50;
/** How much of each memory the log keeps, and how long the whole log line may get. */
const LOG_TEXT_LENGTH = 200;
const LOG_LENGTH = 6000;

type Row = {
  id: string;
  profile_id: string;
  trigger: string;
  scanned: number;
  merged: number;
  groups_merged: number;
  detail: string;
  error: string | null;
  created_at: number;
};

/** Read the log back. A half-written line reads as an empty pass instead of throwing. */
const groups = (text: string): ConsolidationGroup[] => {
  try {
    const parsed = JSON.parse(text) as unknown;
    return Array.isArray(parsed) ? (parsed as ConsolidationGroup[]) : [];
  } catch {
    return [];
  }
};

const toRun = (row: Row): ConsolidationRun => ({
  id: row.id,
  trigger: row.trigger === "daily" ? "daily" : "manual",
  scanned: row.scanned,
  merged: row.merged,
  groupsMerged: row.groups_merged,
  detail: groups(row.detail),
  error: row.error,
  createdAt: row.created_at,
});

/**
 * Two memories are the same note written twice when nearly all of the shorter one's words appear in
 * the longer one. Sharing a couple of common words is not enough, so "likes filter coffee" and
 * "likes chai" stay apart.
 */
const nearDuplicate = (a: Set<string>, b: Set<string>): boolean => {
  const [shorter, longer] = a.size <= b.size ? [a, b] : [b, a];
  if (!shorter.size) return false;
  let shared = 0;
  for (const word of shorter) if (longer.has(word)) shared += 1;
  return shared >= MIN_SHARED_WORDS && shared / shorter.size >= SHARED_RATIO;
};

/** Keep whole groups until the line is full, so the log always parses. */
const logDetail = (found: ConsolidationGroup[]): string => {
  const kept: ConsolidationGroup[] = [];
  let length = 2;
  for (const group of found) {
    const size = JSON.stringify(group).length + 1;
    if (length + size > LOG_LENGTH) break;
    kept.push(group);
    length += size;
  }
  return JSON.stringify(kept);
};

/**
 * Folds a profile's near-duplicate memories into one. The fullest wording survives, the group keeps
 * the date the first of them was noted, and the folded-away rows stay in the database pointing at
 * what survived — a tidy-up never throws a memory out.
 *
 * It is idempotent: a folded memory is no longer listed, so the next pass has nothing left to fold.
 */
export class Consolidator {
  private timer?: NodeJS.Timeout;
  private readonly running = new Set<string>();

  constructor(
    private readonly db: Db,
    private readonly memories: MemoryStore,
    private readonly settings: SettingsStore,
    private readonly publish: (event: ServerEvent) => void,
    private readonly tickMs = TICK_MS,
    private readonly intervalMs = DAY_MS,
  ) {}

  start(): void {
    this.timer = setInterval(() => void this.tick().catch(() => undefined), this.tickMs);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  /** Once a day for every profile that has enough memory to be worth tidying. */
  private async tick(now = Date.now()): Promise<void> {
    if (this.settings.all()["sysmate.memory.consolidation"] !== "on") return;
    const lastRun = new Map(
      (
        await this.db
          .prepare("SELECT profile_id, MAX(created_at) AS ran FROM consolidation_runs GROUP BY profile_id")
          .all()
      ).map((record) => {
        const row = record as { profile_id: string; ran: number };
        return [row.profile_id, row.ran] as const;
      }),
    );
    const profiles = (await this.db
      .prepare(
        `SELECT p.id FROM profiles p
         WHERE (SELECT COUNT(*) FROM memories m WHERE m.profile_id = p.id AND m.merged_into IS NULL) >= 2`,
      )
      .all()) as { id: string }[];
    for (const { id } of profiles) {
      const ran = lastRun.get(id);
      if (ran !== undefined && now - ran < this.intervalMs) continue;
      await this.consolidate(id, "daily", now).catch(() => undefined);
    }
  }

  /** Tidy one profile right now. */
  async run(profileId: string, now = Date.now()): Promise<ConsolidationRun> {
    if (this.running.has(profileId)) throw new UserError("busy", "Sysmate is already tidying this memory.");
    return await this.consolidate(profileId, "manual", now);
  }

  /** This profile's tidy-ups, newest first. */
  async log(profileId: string, limit = 10): Promise<ConsolidationRun[]> {
    const rows = (await this.db
      .prepare("SELECT * FROM consolidation_runs WHERE profile_id = ? ORDER BY created_at DESC LIMIT ?")
      .all(profileId, Math.max(1, Math.min(MAX_LOG_LIMIT, Math.trunc(limit) || 10)))) as Row[];
    return rows.map(toRun);
  }

  private async consolidate(profileId: string, trigger: "daily" | "manual", now: number): Promise<ConsolidationRun> {
    if (this.running.has(profileId)) {
      const [previous] = await this.log(profileId, 1);
      return previous ?? { id: "", trigger, scanned: 0, merged: 0, groupsMerged: 0, detail: [], error: null, createdAt: now };
    }
    this.running.add(profileId);
    const found: ConsolidationGroup[] = [];
    let scanned = 0;
    let merged = 0;
    let error: string | null = null;
    try {
      const all = (await this.memories.list(profileId)).slice(0, MAX_SCAN);
      scanned = all.length;
      const lexicon = new Map(all.map((memory) => [memory.id, words(memory.content)]));
      const claimed = new Set<string>();
      for (const memory of all) {
        if (claimed.has(memory.id)) continue;
        // Candidates come from the same ranking the memory search uses.
        const candidates = await this.memories.search(profileId, memory.content, MAX_SCAN);
        const group: Memory[] = [memory];
        for (const candidate of candidates) {
          if (candidate.id === memory.id || claimed.has(candidate.id)) continue;
          const other = lexicon.get(candidate.id);
          if (!other || !nearDuplicate(lexicon.get(memory.id) as Set<string>, other)) continue;
          group.push(candidate);
        }
        if (group.length < 2) continue;
        for (const item of group) claimed.add(item.id);
        found.push(await this.fold(profileId, group, now));
        merged += group.length - 1;
      }
    } catch (failure) {
      error = failure instanceof Error ? failure.message : "The tidy-up stopped.";
    } finally {
      this.running.delete(profileId);
    }
    const id = randomUUID();
    await this.db
      .prepare(
        `INSERT INTO consolidation_runs (id, profile_id, trigger, scanned, merged, groups_merged, detail, error, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, profileId, trigger, scanned, merged, found.length, logDetail(found), error, now);
    await this.db
      .prepare(
        `DELETE FROM consolidation_runs WHERE profile_id = ? AND id NOT IN
         (SELECT id FROM consolidation_runs WHERE profile_id = ? ORDER BY created_at DESC LIMIT ${KEPT_RUNS})`,
      )
      .run(profileId, profileId);
    this.publish({ type: "memories.updated" });
    return { id, trigger, scanned, merged, groupsMerged: found.length, detail: found, error, createdAt: now };
  }

  /** Fold one group into its fullest memory. */
  private async fold(profileId: string, group: Memory[], now: number): Promise<ConsolidationGroup> {
    const survivor = group.reduce((best, item) => (item.content.length > best.content.length ? item : best));
    const firstNoted = Math.min(...group.map((item) => item.createdAt));
    await this.db
      .prepare("UPDATE memories SET content = ?, created_at = ?, updated_at = ? WHERE id = ? AND profile_id = ?")
      .run(survivor.content, firstNoted, now, survivor.id, profileId);
    const folded: ConsolidationMerge[] = [];
    for (const item of group) {
      if (item.id === survivor.id) continue;
      await this.db
        .prepare("UPDATE memories SET merged_into = ?, updated_at = ? WHERE id = ? AND profile_id = ?")
        .run(survivor.id, now, item.id, profileId);
      // Anything already folded into this one now points at what survived instead.
      await this.db.prepare("UPDATE memories SET merged_into = ? WHERE merged_into = ? AND profile_id = ?").run(survivor.id, item.id, profileId);
      folded.push({ id: item.id, content: item.content.slice(0, LOG_TEXT_LENGTH) });
    }
    return { kept: survivor.id, keptContent: survivor.content.slice(0, LOG_TEXT_LENGTH), merged: folded };
  }
}
