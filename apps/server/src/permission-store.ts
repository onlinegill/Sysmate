import { randomUUID } from "node:crypto";
import type {
  DiscretionKind,
  DiscretionRule,
  PermissionHistoryEntry,
  PermissionOutcome,
} from "@sysmate/contracts";
import type { Db } from "./db.js";
import { UserError } from "./errors.js";

type HistoryRow = {
  id: string; profile_id: string; chat_id: string | null; bot_id: string | null; tool: string;
  summary: string; detail: string; outcome: PermissionOutcome; decided_by: PermissionHistoryEntry["decidedBy"];
  created_at: number; decided_at: number | null;
};
type RuleRow = {
  id: string; profile_id: string; chat_id: string; kind: DiscretionKind; pattern: string;
  note: string; created_at: number; updated_at: number;
};

const toEntry = (row: HistoryRow): PermissionHistoryEntry => ({
  id: row.id, profileId: row.profile_id, chatId: row.chat_id, botId: row.bot_id, tool: row.tool,
  summary: row.summary, detail: row.detail, outcome: row.outcome, decidedBy: row.decided_by,
  createdAt: row.created_at, decidedAt: row.decided_at,
});
const toRule = (row: RuleRow): DiscretionRule => ({
  id: row.id, profileId: row.profile_id, chatId: row.chat_id, kind: row.kind, pattern: row.pattern,
  note: row.note, createdAt: row.created_at, updatedAt: row.updated_at,
});

const MAX_SUMMARY = 400;
const MAX_DETAIL = 2_000;
const MAX_PATTERN = 200;
const MAX_NOTE = 1_000;
const LIST_LIMIT = 200;
/** Audit rows kept per profile; generous, since this is the owner's decision record. */
const KEPT_HISTORY = 500;
const OUTCOMES: PermissionOutcome[] = ["approved", "denied", "expired", "auto", "blocked"];
const DECIDERS: PermissionHistoryEntry["decidedBy"][] = ["owner", "telegram", "system"];
export const DISCRETION_KINDS: DiscretionKind[] = ["never_share", "fine_to_share"];

const clip = (value: unknown, maximum: number, fallback: string): string => {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "string") return fallback;
  return value.trim().slice(0, maximum);
};
const pattern = (value: unknown): string => {
  if (typeof value !== "string" || !value.trim() || value.trim().length > MAX_PATTERN) {
    throw new UserError("invalid_params", "Name the topic or keyword to watch for, in up to 200 characters.");
  }
  return value.trim();
};

/**
 * The record of what Sysmate asked to do and what the owner said. One row per action that needed
 * permission, written once the answer is known, so the owner can always look back over who asked,
 * when, and what happened. Discretion rules sit beside it: the owner's standing instructions about
 * what may leave through an external channel.
 */
export class PermissionStore {
  constructor(private readonly db: Db) {}

  /** Writes one finished decision to the record. `askedAt` keeps the request time, not just the answer. */
  async record(input: {
    profileId: string;
    chatId: string | null;
    botId: string | null;
    tool: string;
    summary: string;
    detail: string;
    outcome: PermissionOutcome;
    decidedBy: PermissionHistoryEntry["decidedBy"];
    askedAt: number;
  }, now = Date.now()): Promise<PermissionHistoryEntry> {
    const outcome = OUTCOMES.includes(input.outcome) ? input.outcome : "denied";
    const decidedBy = DECIDERS.includes(input.decidedBy) ? input.decidedBy : "system";
    const id = randomUUID();
    await this.db.prepare(
      `INSERT INTO permission_history
         (id, profile_id, chat_id, bot_id, tool, summary, detail, outcome, decided_by, created_at, decided_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id, input.profileId, input.chatId, input.botId,
      clip(input.tool, 80, "tool"), clip(input.summary, MAX_SUMMARY, ""), clip(input.detail, MAX_DETAIL, ""),
      outcome, decidedBy, input.askedAt, now,
    );
    // Audit rows are kept to a generous per-profile tail so a busy install does not grow
    // without bound; the owner can still read the newest LIST_LIMIT at a time.
    await this.db
      .prepare(
        `DELETE FROM permission_history WHERE profile_id = ? AND id NOT IN
          (SELECT id FROM permission_history WHERE profile_id = ? ORDER BY created_at DESC LIMIT ${KEPT_HISTORY})`,
      )
      .run(input.profileId, input.profileId);
    return (await this.get(id, input.profileId))!;
  }

  async get(id: string, profileId: string): Promise<PermissionHistoryEntry | undefined> {
    const row = await this.db
      .prepare("SELECT * FROM permission_history WHERE id = ? AND profile_id = ?")
      .get(id, profileId) as HistoryRow | undefined;
    return row && toEntry(row);
  }

  async list(profileId: string, limit = LIST_LIMIT): Promise<PermissionHistoryEntry[]> {
    const rows = await this.db
      .prepare(
        `SELECT * FROM permission_history WHERE profile_id = ?
         ORDER BY created_at DESC LIMIT ?`,
      )
      .all(profileId, Math.max(1, Math.min(limit, LIST_LIMIT))) as HistoryRow[];
    return rows.map(toEntry);
  }

  async clear(profileId: string): Promise<void> {
    await this.db.prepare("DELETE FROM permission_history WHERE profile_id = ?").run(profileId);
  }
}

/**
 * Per-chat discretion: what Sysmate may say out loud to the outside world. A "never share" rule stops a
 * message leaving that chat when its text matches; a "fine to share" rule gives it back. Rules are
 * only ever read and written for the profile that owns them.
 */
export class DiscretionStore {
  constructor(private readonly db: Db) {}

  async list(profileId: string, chatId?: string): Promise<DiscretionRule[]> {
    const sql = chatId
      ? "SELECT * FROM discretion_rules WHERE profile_id = ? AND chat_id = ? ORDER BY created_at"
      : "SELECT * FROM discretion_rules WHERE profile_id = ? ORDER BY created_at";
    const rows = (chatId
      ? await this.db.prepare(sql).all(profileId, chatId)
      : await this.db.prepare(sql).all(profileId)) as RuleRow[];
    return rows.map(toRule);
  }

  /** Adds a rule, or replaces the pattern and note of one the profile already has. */
  async save(profileId: string, input: Record<string, unknown>, now = Date.now()): Promise<DiscretionRule> {
    const chatId = typeof input.chatId === "string" ? input.chatId.trim() : "";
    if (!chatId) throw new UserError("invalid_params", "Choose the chat these rules speak for.");
    const kind = DISCRETION_KINDS.includes(input.kind as DiscretionKind) ? (input.kind as DiscretionKind) : null;
    if (!kind) throw new UserError("invalid_params", "Choose either never share or fine to share.");
    const wanted = pattern(input.pattern);
    const note = clip(input.note, MAX_NOTE, "");
    const chat = await this.db.prepare("SELECT id FROM chats WHERE id = ? AND profile_id = ?").get(chatId, profileId);
    if (!chat) throw new UserError("not_found", "That chat is not yours.");

    const id = typeof input.id === "string" && input.id ? input.id : randomUUID();
    if (input.id === undefined || input.id === null || input.id === "") {
      await this.db
        .prepare(
          `INSERT INTO discretion_rules (id, profile_id, chat_id, kind, pattern, note, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, profileId, chatId, kind, wanted, note, now, now);
      return (await this.find(id, profileId))!;
    }
    const existing = await this.db
      .prepare("SELECT id FROM discretion_rules WHERE id = ? AND profile_id = ?")
      .get(id, profileId) as { id: string } | undefined;
    if (!existing) throw new UserError("not_found", "That rule no longer exists.");
    await this.db
      .prepare("UPDATE discretion_rules SET chat_id = ?, kind = ?, pattern = ?, note = ?, updated_at = ? WHERE id = ? AND profile_id = ?")
      .run(chatId, kind, wanted, note, now, id, profileId);
    return (await this.find(id, profileId))!;
  }

  async delete(id: string, profileId: string): Promise<boolean> {
    const result = await this.db
      .prepare("DELETE FROM discretion_rules WHERE id = ? AND profile_id = ?")
      .run(id, profileId);
    return result.changes > 0;
  }

  /**
   * The rule that keeps this text inside, if there is one. A "fine to share" rule that matches the
   * same text answers the "never share" rule, so an explicit yes beats a standing no.
   */
  async blocker(chatId: string, text: string): Promise<{ rule: DiscretionRule; profileId: string } | undefined> {
    const rows = await this.db
      .prepare(
        `SELECT r.* FROM discretion_rules r JOIN chats c ON c.id = r.chat_id
         WHERE r.chat_id = ? AND r.profile_id = c.profile_id ORDER BY r.created_at`,
      )
      .all(chatId) as RuleRow[];
    if (!rows.length) return undefined;
    const haystack = text.toLowerCase();
    const hit = (rule: RuleRow) => haystack.includes(rule.pattern.toLowerCase());
    const blocked = rows.filter((rule) => rule.kind === "never_share" && hit(rule));
    const [first] = blocked;
    if (!first) return undefined;
    if (rows.some((rule) => rule.kind === "fine_to_share" && hit(rule))) return undefined;
    return { rule: toRule(first), profileId: first.profile_id };
  }

  private async find(id: string, profileId: string): Promise<DiscretionRule | undefined> {
    const row = await this.db
      .prepare("SELECT * FROM discretion_rules WHERE id = ? AND profile_id = ?")
      .get(id, profileId) as RuleRow | undefined;
    return row && toRule(row);
  }
}
