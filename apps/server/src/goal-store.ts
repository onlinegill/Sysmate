import { randomUUID } from "node:crypto";
import type { Goal, GoalActivity, GoalDetail, GoalStatus } from "@sysmate/contracts";
import type { Db } from "./db.js";
import { UserError } from "./errors.js";

type Row = {
  id: string; profile_id: string; title: string; description: string; status: GoalStatus;
  attention: number; due_at: number | null; created_at: number; updated_at: number;
};
type ActivityRow = { id: string; goal_id: string; note: string; created_at: number };

const toGoal = (row: Row): Goal => ({
  id: row.id, title: row.title, description: row.description, status: row.status,
  attention: row.attention === 1, dueAt: row.due_at, createdAt: row.created_at, updatedAt: row.updated_at,
});
const toActivity = (row: ActivityRow): GoalActivity => ({
  id: row.id, goalId: row.goal_id, note: row.note, createdAt: row.created_at,
});

const MAX_TITLE = 200;
const MAX_DESCRIPTION = 4_000;
const MAX_NOTE = 2_000;
const ACTIVITY_LIMIT = 100;
const LIST_LIMIT = 200;
export const GOAL_STATUSES: GoalStatus[] = ["active", "completed"];

const title = (value: unknown): string => {
  if (typeof value !== "string" || !value.trim() || value.trim().length > MAX_TITLE) {
    throw new UserError("invalid_params", "Give the goal a title of up to 200 characters.");
  }
  return value.trim();
};
const description = (value: unknown): string => {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string" || value.length > MAX_DESCRIPTION) {
    throw new UserError("invalid_params", "Describe the goal in up to 4,000 characters.");
  }
  return value.trim();
};
const note = (value: unknown): string => {
  if (typeof value !== "string" || !value.trim() || value.trim().length > MAX_NOTE) {
    throw new UserError("invalid_params", "Write the update in up to 2,000 characters.");
  }
  return value.trim();
};
/** A due date is a moment in time, or nothing at all. */
const dueAt = (value: unknown): number | null => {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new UserError("invalid_params", "A due date is a point in time, in milliseconds.");
  }
  return Math.trunc(value);
};

/**
 * Goals are the owner's tracked commitments: they outlive a single conversation, keep a timeline of
 * what happened to them, and are never silently removed. Every read and write names the profile, so
 * one profile can never see or change another profile's goals.
 */
export class GoalStore {
  constructor(private readonly db: Db) {}

  async create(profileId: string, input: Record<string, unknown>, now = Date.now()): Promise<Goal> {
    const goal = {
      id: randomUUID(),
      title: title(input.title),
      description: description(input.description),
      dueAt: dueAt(input.dueAt),
      attention: input.attention === true || input.attention === 1 ? 1 : 0,
    };
    await this.db
      .prepare(
        "INSERT INTO goals (id, profile_id, title, description, status, attention, due_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?)",
      )
      .run(goal.id, profileId, goal.title, goal.description, goal.attention, goal.dueAt, now, now);
    await this.appendActivity(goal.id, "Goal created.", now);
    return (await this.find(goal.id, profileId)) as Goal;
  }

  /** Active goals first, the ones the owner is paying attention to next, then most recently touched. */
  async list(profileId: string, status?: GoalStatus): Promise<Goal[]> {
    const wanted = status === undefined || !GOAL_STATUSES.includes(status) ? undefined : status;
    const sql = wanted
      ? "SELECT * FROM goals WHERE profile_id = ? AND status = ? ORDER BY attention DESC, updated_at DESC LIMIT ?"
      : "SELECT * FROM goals WHERE profile_id = ? ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, attention DESC, updated_at DESC LIMIT ?";
    const rows = (wanted
      ? await this.db.prepare(sql).all(profileId, wanted, LIST_LIMIT)
      : await this.db.prepare(sql).all(profileId, LIST_LIMIT)) as Row[];
    return rows.map(toGoal);
  }

  async get(id: string, profileId: string): Promise<GoalDetail> {
    const goal = await this.find(id, profileId);
    if (!goal) throw new UserError("not_found", "That goal no longer exists.");
    const rows = (await this.db
      .prepare("SELECT * FROM goal_activity WHERE goal_id = ? ORDER BY created_at DESC, id DESC LIMIT ?")
      .all(id, ACTIVITY_LIMIT)) as ActivityRow[];
    return { goal, activity: rows.map(toActivity) };
  }

  /** Change only what the owner asked to change. The title and the status are handled elsewhere. */
  async update(id: string, profileId: string, input: Record<string, unknown>, now = Date.now()): Promise<Goal> {
    const current = await this.find(id, profileId);
    if (!current) throw new UserError("not_found", "That goal no longer exists.");
    const sets: string[] = [];
    const values: unknown[] = [];
    if (input.title !== undefined) {
      sets.push("title = ?");
      values.push(title(input.title));
    }
    if (input.description !== undefined) {
      sets.push("description = ?");
      values.push(description(input.description));
    }
    if (input.dueAt !== undefined) {
      sets.push("due_at = ?");
      values.push(dueAt(input.dueAt));
    }
    if (input.attention !== undefined) {
      sets.push("attention = ?");
      values.push(input.attention === true || input.attention === 1 ? 1 : 0);
    }
    if (!sets.length) return current;
    sets.push("updated_at = ?");
    values.push(now, id, profileId);
    await this.db.prepare(`UPDATE goals SET ${sets.join(", ")} WHERE id = ? AND profile_id = ?`).run(...values);
    return (await this.find(id, profileId)) as Goal;
  }

  /** Completing a goal keeps it, and writes the change onto its timeline. */
  async setStatus(id: string, profileId: string, status: unknown, now = Date.now()): Promise<Goal> {
    if (typeof status !== "string" || !GOAL_STATUSES.includes(status as GoalStatus)) {
      throw new UserError("invalid_params", "A goal is either active or completed.");
    }
    const current = await this.find(id, profileId);
    if (!current) throw new UserError("not_found", "That goal no longer exists.");
    if (current.status === status) return current;
    await this.db
      .prepare("UPDATE goals SET status = ?, updated_at = ? WHERE id = ? AND profile_id = ?")
      .run(status, now, id, profileId);
    await this.appendActivity(id, status === "completed" ? "Marked complete." : "Reopened.", now);
    return (await this.find(id, profileId)) as Goal;
  }

  /** Add a dated line to the goal's timeline. */
  async log(id: string, profileId: string, text: unknown, now = Date.now()): Promise<GoalActivity> {
    const goal = await this.find(id, profileId);
    if (!goal) throw new UserError("not_found", "That goal no longer exists.");
    return this.appendActivity(id, note(text), now);
  }

  /** Goals the owner is paying attention to, whatever their status. Used by the Home brief. */
  async attention(profileId: string, limit = 5): Promise<Goal[]> {
    const rows = (await this.db
      .prepare("SELECT * FROM goals WHERE profile_id = ? AND attention = 1 ORDER BY updated_at DESC LIMIT ?")
      .all(profileId, Math.max(1, Math.min(LIST_LIMIT, Math.trunc(limit) || 5)))) as Row[];
    return rows.map(toGoal);
  }

  private async appendActivity(goalId: string, text: string, now: number): Promise<GoalActivity> {
    const id = randomUUID();
    await this.db
      .prepare("INSERT INTO goal_activity (id, goal_id, note, created_at) VALUES (?, ?, ?, ?)")
      .run(id, goalId, text, now);
    // get() only ever reads the newest ACTIVITY_LIMIT rows, so keep the tail bounded per goal.
    await this.db
      .prepare(
        `DELETE FROM goal_activity WHERE goal_id = ? AND id NOT IN
          (SELECT id FROM goal_activity WHERE goal_id = ? ORDER BY created_at DESC LIMIT ${ACTIVITY_LIMIT})`,
      )
      .run(goalId, goalId);
    return { id, goalId, note: text, createdAt: now };
  }

  private async find(id: string, profileId: string): Promise<Goal | undefined> {
    if (typeof id !== "string" || !id) return undefined;
    const row = await this.db.prepare("SELECT * FROM goals WHERE id = ? AND profile_id = ?").get(id, profileId);
    return row ? toGoal(row as Row) : undefined;
  }
}
