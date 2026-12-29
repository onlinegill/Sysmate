import { randomUUID } from "node:crypto";
import type { Routine, RoutineDelivery, RoutineRun, RoutineRunStatus, RoutineScheduleKind, ServerEvent } from "@sysmate/contracts";
import type { BotStore } from "./bot-store.js";
import type { ChatEngine } from "./chat-engine.js";
import type { ChatStore } from "./chat-store.js";
import { Cron, CronError, isTimeZone } from "./cron.js";
import type { Db } from "./db.js";
import { UserError } from "./errors.js";
import type { HomeStore } from "./home-store.js";

type Row = {
  id: string; profile_id: string; name: string; instruction: string; cron: string; time_zone: string;
  schedule_kind: RoutineScheduleKind; run_at: number | null;
  enabled: number; bot_id: string | null; model: string | null; delivery: RoutineDelivery; run_without_asking: number; run_after: string | null;
  next_run: number | null; last_run: number | null; run_count: number; last_error: string | null;
  created_at: number; updated_at: number;
};
type RunRow = {
  id: string; routine_id: string; status: RoutineRunStatus; trigger: RoutineRun["trigger"]; chat_id: string | null;
  summary: string | null; started_at: number; finished_at: number | null;
};

const TICK_MS = 15_000;
const HISTORY_LIMIT = 50;
const SUMMARY_LENGTH = 400;
const MAX_CHAIN_DEPTH = 16;
/** Runs kept per automation, matching the watch and heartbeat history caps. */
const KEPT_RUNS = 200;

const toRoutine = (row: Row): Routine => ({
  id: row.id, name: row.name, instruction: row.instruction, cron: row.cron, timeZone: row.time_zone,
  scheduleKind: row.schedule_kind === "once" ? "once" : "cron", runAt: row.run_at,
  enabled: row.enabled === 1, botId: row.bot_id, model: row.model, delivery: row.delivery, runWithoutAsking: row.run_without_asking === 1, runAfter: row.run_after,
  nextRun: row.next_run, lastRun: row.last_run, runCount: row.run_count, lastError: row.last_error,
  createdAt: row.created_at, updatedAt: row.updated_at,
});
const toRun = (row: RunRow): RoutineRun => ({
  id: row.id, routineId: row.routine_id, status: row.status, trigger: row.trigger, chatId: row.chat_id,
  summary: row.summary, startedAt: row.started_at, finishedAt: row.finished_at,
});

/** The moment a one-time reminder fires: an ISO date and time, or milliseconds since the epoch. */
const toRunAt = (value: unknown): number => {
  const time = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(time)) throw new UserError("invalid_params", "Pick a date and time for a one-time reminder.");
  return Math.trunc(time);
};

export class RoutineScheduler {
  private timer?: NodeJS.Timeout;
  private readonly active = new Map<string, Promise<void>>();

  constructor(
    private readonly db: Db,
    private readonly engine: ChatEngine,
    private readonly chats: ChatStore,
    private readonly bots: BotStore,
    private readonly home: HomeStore,
    private readonly defaultModel: () => Promise<string>,
    private readonly publish: (event: ServerEvent) => void,
    private readonly tickMs = TICK_MS,
  ) {}

  /** Starts ticking. A run cut off by a restart can't finish, so it is marked interrupted. */
  async start(): Promise<void> {
    await this.db.prepare("UPDATE routine_runs SET status = 'interrupted', finished_at = ? WHERE status = 'running'").run(Date.now());
    await this.tick(true);
    this.timer = setInterval(() => void this.tick(false).catch(() => undefined), this.tickMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    await Promise.all(this.active.values());
  }

  async list(profileId: string): Promise<Routine[]> {
    const rows = await this.db.prepare("SELECT * FROM routines WHERE profile_id = ? ORDER BY lower(name)").all(profileId);
    return (rows as Row[]).map(toRoutine);
  }

  /** An automation of another profile is not this one's to touch: its id alone is not enough. */
  private async row(id: string, profileId: string): Promise<Row> {
    const row = (await this.db.prepare("SELECT * FROM routines WHERE id = ? AND profile_id = ?").get(id, profileId)) as Row | undefined;
    if (!row) throw new UserError("not_found", "That automation no longer exists.");
    return row;
  }

  /** Only a bot of this profile may run an automation. */
  private async ownBot(id: string, profileId: string): Promise<boolean> {
    return Boolean(await this.db.prepare("SELECT 1 FROM bots WHERE id = ? AND profile_id = ?").get(id, profileId));
  }

  async runs(routineId: string, profileId: string): Promise<RoutineRun[]> {
    await this.row(routineId, profileId);
    const rows = await this.db.prepare("SELECT * FROM routine_runs WHERE routine_id = ? ORDER BY started_at DESC LIMIT ?").all(routineId, HISTORY_LIMIT);
    return (rows as RunRow[]).map(toRun);
  }

  private nextRun(
    kind: RoutineScheduleKind,
    cron: string,
    timeZone: string,
    runAt: number | null,
    enabled: boolean,
    now: number,
  ): number | null {
    if (!enabled) return null;
    return kind === "once" ? runAt : new Cron(cron).next(now, timeZone);
  }

  private async chainDepth(id: string | null, self: string | undefined, profileId: string): Promise<number> {
    let depth = 0;
    for (let current = id; current; depth += 1) {
      if (current === self || depth > MAX_CHAIN_DEPTH) throw new UserError("invalid_params", "Automations can't run in a loop.");
      current = (await this.row(current, profileId)).run_after;
    }
    return depth;
  }

  async save(input: Record<string, unknown>, profileId: string, now = Date.now()): Promise<Routine> {
    const { name, instruction, cron, timeZone, enabled, botId, model, delivery, runAfter, runWithoutAsking } = input;
    const id = typeof input.id === "string" ? input.id : undefined;
    // Saving over an automation of another profile would move it; refuse by id.
    if (id) await this.row(id, profileId);
    if (typeof name !== "string" || !name.trim() || name.length > 120) throw new UserError("invalid_params", "Enter a name.");
    if (typeof instruction !== "string" || !instruction.trim() || instruction.length > 16_000) throw new UserError("invalid_params", "Enter what this automation should do.");
    if (!isTimeZone(timeZone)) throw new UserError("invalid_params", "That time zone isn't valid.");
    const after = typeof runAfter === "string" && runAfter ? runAfter : null;
    await this.chainDepth(after, id, profileId);
    const kind: RoutineScheduleKind = !after && input.scheduleKind === "once" ? "once" : "cron";
    const runAt = kind === "once" ? toRunAt(input.runAt) : null;
    const schedule = after || kind === "once" ? "" : typeof cron === "string" ? cron.trim() : "";
    if (!after && kind === "cron") {
      try {
        new Cron(schedule);
      } catch (failure) {
        throw new UserError("invalid_params", failure instanceof CronError ? failure.message : "That schedule isn't valid.");
      }
    }
    const bot = typeof botId === "string" && botId ? botId : null;
    if (bot && !await this.ownBot(bot, profileId)) throw new UserError("invalid_params", "That bot is not in this profile.");
    const on = enabled === true;
    const saved = id ?? randomUUID();
    await this.db
      .prepare(
        `INSERT INTO routines (id, profile_id, name, instruction, cron, time_zone, schedule_kind, run_at, enabled, bot_id, model, delivery, run_without_asking, run_after, next_run, created_at, updated_at)
         VALUES (@id, @profile, @name, @instruction, @cron, @zone, @kind, @runAt, @enabled, @bot, @model, @delivery, @ask, @after, @next, @now, @now)
         ON CONFLICT (id) DO UPDATE SET name = @name, instruction = @instruction, cron = @cron, time_zone = @zone,
           schedule_kind = @kind, run_at = @runAt,
           enabled = @enabled, bot_id = @bot, model = @model, delivery = @delivery, run_without_asking = @ask, run_after = @after,
           next_run = @next, last_error = NULL, updated_at = @now`,
      )
      .run({
        id: saved, profile: profileId, name: name.trim(), instruction: instruction.trim(), cron: schedule,
        zone: timeZone, kind, runAt, enabled: on ? 1 : 0, bot, model: typeof model === "string" && model ? model : null,
        delivery: delivery === "brief" ? "brief" : "chat", ask: runWithoutAsking === true ? 1 : 0, after,
        next: after ? null : this.nextRun(kind, schedule, timeZone, runAt, on, now), now,
      });
    return toRoutine(await this.row(saved, profileId));
  }

  async setEnabled(id: string, enabled: unknown, profileId: string, now = Date.now()): Promise<Routine> {
    const row = await this.row(id, profileId);
    const on = enabled === true;
    const next = row.run_after ? null : this.nextRun(row.schedule_kind, row.cron, row.time_zone, row.run_at, on, now);
    await this.db.prepare("UPDATE routines SET enabled = ?, next_run = ?, updated_at = ? WHERE id = ?").run(on ? 1 : 0, next, now, id);
    return toRoutine(await this.row(id, profileId));
  }

  async delete(id: string, profileId: string): Promise<void> {
    await this.row(id, profileId);
    await this.db.prepare("DELETE FROM routines WHERE id = ?").run(id);
  }

  /** Fires what is due. On startup that includes anything missed while Sysmate was down. */
  private async tick(startup: boolean, now = Date.now()): Promise<void> {
    const due = (await this.db.prepare("SELECT * FROM routines WHERE enabled = 1 AND next_run IS NOT NULL AND next_run <= ?").all(now)) as Row[];
    for (const row of due) {
      // Advance first, so a crash during the run can't fire the same slot twice.
      // A one-time reminder switches itself off as it fires, so it runs exactly once.
      const once = row.schedule_kind === "once";
      // Claiming the slot also decides who fires it: on a slow database two passes can both have
      // read this row as due, and only the one that still finds it unclaimed goes on.
      const advance = this.db.prepare("UPDATE routines SET next_run = ?, enabled = ? WHERE id = ? AND enabled = 1 AND next_run = ?");
      const claimed = await advance.run(once ? null : this.nextRun(row.schedule_kind, row.cron, row.time_zone, row.run_at, true, now), once ? 0 : 1, row.id, row.next_run);
      if (claimed.changes === 0) continue;
      // One automation that cannot start must not cost every later one its slot: at startup
      // this loop is the only chance a missed run ever gets.
      await this.launch(row, startup ? "missed" : "schedule").catch((failure) => {
        console.error(`Sysmate automation ${row.id}: could not start a due run:`, failure);
      });
    }
    if (due.length) this.publish({ type: "routines.updated" });
  }

  async runNow(id: string, profileId: string, allowedServers?: string[]): Promise<void> {
    await this.launch(await this.row(id, profileId), "manual", allowedServers);
  }

  private async launch(row: Row, trigger: RoutineRun["trigger"], allowedServers?: string[]): Promise<void> {
    const runId = randomUUID();
    const now = Date.now();
    if (this.active.has(row.id)) {
      // One run at a time: a slow routine must not stack up.
      await this.db
        .prepare("INSERT INTO routine_runs (id, routine_id, status, trigger, summary, started_at, finished_at) VALUES (?, ?, 'skipped', ?, ?, ?, ?)")
        .run(runId, row.id, trigger, "The previous run was still going.", now, now);
      await this.trim(row.id);
      this.publish({ type: "routines.updated" });
      return;
    }
    // Marked active before the first query, so an overlapping run can't slip past the check.
    const run = this.begin(row, runId, trigger, now, allowedServers)
      .catch(() => this.finish(row, runId, "failed", "The automation could not start.", null))
      .catch(() => undefined)
      .finally(() => this.active.delete(row.id));
    this.active.set(row.id, run);
  }

  private async begin(row: Row, runId: string, trigger: RoutineRun["trigger"], now: number, allowedServers?: string[]): Promise<void> {
    await this.db.prepare("INSERT INTO routine_runs (id, routine_id, status, trigger, started_at) VALUES (?, ?, 'running', ?, ?)").run(runId, row.id, trigger, now);
    await this.trim(row.id);
    this.publish({ type: "routines.updated" });
    await this.execute(row, runId, allowedServers);
  }

  /** Keeps each automation's history to a bounded tail, the way watches and heartbeats do. */
  private async trim(routineId: string): Promise<void> {
    await this.db
      .prepare(
        `DELETE FROM routine_runs WHERE routine_id = ? AND id NOT IN
          (SELECT id FROM routine_runs WHERE routine_id = ? ORDER BY started_at DESC LIMIT ${KEPT_RUNS})`,
      )
      .run(routineId, routineId);
  }

  private async execute(row: Row, runId: string, allowedServers?: string[]): Promise<void> {
    // An empty model lets the engine pick the bot's model, then the default.
    const model = row.model ?? "";
    const chat = await this.engine.send(undefined, row.instruction, model, {
      ...(row.bot_id ? { botId: row.bot_id } : {}),
      profileId: row.profile_id,
      autoApprove: row.run_without_asking === 1,
      ...(allowedServers !== undefined ? { allowedServers } : {}),
    });
    await this.chats.renameChat(chat.id, row.name);
    await this.db.prepare("UPDATE routine_runs SET chat_id = ? WHERE id = ?").run(chat.id, runId);
    await this.engine.finished(chat.id);

    const reply = (await this.chats.messages(chat.id)).findLast((message) => message.role === "assistant");
    const failed = !reply || reply.status !== "complete" || !reply.content;
    const summary = (reply?.error ?? reply?.content ?? "No reply.").slice(0, SUMMARY_LENGTH);
    await this.finish(row, runId, failed ? "failed" : "completed", summary, chat.id);
  }

  private async finish(row: Row, runId: string, status: RoutineRunStatus, summary: string, chatId: string | null): Promise<void> {
    const now = Date.now();
    await this.db.prepare("UPDATE routine_runs SET status = ?, summary = ?, finished_at = ? WHERE id = ?").run(status, summary, now, runId);
    await this.db
      .prepare("UPDATE routines SET last_run = ?, run_count = run_count + 1, last_error = ? WHERE id = ?")
      .run(now, status === "failed" ? summary : null, row.id);
    // Hooks follow this: an automation finishing is something Sysmate can react to.
    const record = (await this.db.prepare("SELECT * FROM routine_runs WHERE id = ?").get(runId)) as RunRow | undefined;
    if (record) this.publish({ type: "routine.finished", run: toRun(record), name: row.name, profileId: row.profile_id });
    if (row.delivery === "brief" && status === "completed") {
      await this.home.addUpdate(row.profile_id, row.name, summary, chatId);
      this.publish({ type: "home.updated" });
    }
    this.publish({ type: "routines.updated" });
    if (status === "completed") {
      const next = (await this.db.prepare("SELECT * FROM routines WHERE run_after = ? AND enabled = 1").all(row.id)) as Row[];
      // The same rule as a scheduled run: one broken follower must not strand the rest.
      for (const child of next) {
        await this.launch(child, "chain").catch((failure) => {
          console.error(`Sysmate automation ${child.id}: could not start a chained run:`, failure);
        });
      }
    }
  }
}
