import { randomUUID } from "node:crypto";
import type { Memory } from "@sysmate/contracts";
import type { Db } from "./db.js";
import { UserError } from "./errors.js";

type Row = { id: string; content: string; source: string; created_at: number; updated_at: number };
const toMemory = (row: Row): Memory => ({
  id: row.id, content: row.content, source: row.source, createdAt: row.created_at, updatedAt: row.updated_at,
});

const MAX_LENGTH = 2000;
const MIN_WORD_LENGTH = 3;
const MAX_LIMIT = 100;
/** One word counted more than this many times stops adding weight, so a spammy memory cannot win. */
const MAX_HITS_PER_WORD = 5;

/** The words a memory is matched on: lowercased letters and numbers, at least three of them long. */
export const words = (text: string): Set<string> =>
  new Set((text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => word.length >= MIN_WORD_LENGTH));

export class MemoryStore {
  constructor(private readonly db: Db) {}

  /** The memories that stand on their own. Ones folded into another are not listed here. */
  async list(profileId: string): Promise<Memory[]> {
    const rows = await this.db
      .prepare("SELECT * FROM memories WHERE profile_id = ? AND merged_into IS NULL ORDER BY updated_at DESC")
      .all(profileId);
    return (rows as Row[]).map(toMemory);
  }

  async add(profileId: string, content: unknown, source: string, now = Date.now()): Promise<Memory> {
    if (typeof content !== "string" || !content.trim() || content.length > MAX_LENGTH) {
      throw new UserError("invalid_params", "Enter up to 2,000 characters.");
    }
    const id = randomUUID();
    await this.db
      .prepare("INSERT INTO memories (id, profile_id, content, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, profileId, content.trim(), source, now, now);
    return (await this.list(profileId)).find((item) => item.id === id) as Memory;
  }

  async update(id: string, content: unknown, profileId: string, now = Date.now()): Promise<void> {
    if (typeof content !== "string" || !content.trim() || content.length > MAX_LENGTH) {
      throw new UserError("invalid_params", "Enter up to 2,000 characters.");
    }
    const { changes } = await this.db
      .prepare("UPDATE memories SET content = ?, updated_at = ? WHERE id = ? AND profile_id = ?")
      .run(content.trim(), now, id, profileId);
    if (!changes) throw new UserError("not_found", "That memory no longer exists.");
  }

  async delete(id: string, profileId: string): Promise<void> {
    const { changes } = await this.db
      .prepare("DELETE FROM memories WHERE id = ? AND profile_id = ?")
      .run(id, profileId);
    if (!changes) throw new UserError("not_found", "That memory no longer exists in this profile.");
  }

  /**
   * Ranks the profile's memories for a search. A memory matches when it contains at least one of
   * the query's words; it ranks by how many of them it contains, then by how often they appear,
   * and finally by which one was touched most recently.
   */
  async search(profileId: string, query: string, limit = 20): Promise<Memory[]> {
    const terms = [...words(query)];
    if (!terms.length) return [];
    const cap = Math.max(1, Math.min(MAX_LIMIT, Math.trunc(limit) || 20));
    return (await this.list(profileId))
      .map((item) => {
        const content = item.content.toLowerCase();
        const hits = terms.map((word) => content.split(word).length - 1);
        return {
          item,
          matched: hits.filter((count) => count > 0).length,
          frequency: hits.reduce((total, count) => total + Math.min(count, MAX_HITS_PER_WORD), 0),
        };
      })
      .filter(({ matched }) => matched > 0)
      .sort((a, b) => b.matched - a.matched || b.frequency - a.frequency || b.item.updatedAt - a.item.updatedAt)
      .slice(0, cap)
      .map(({ item }) => item);
  }
}
