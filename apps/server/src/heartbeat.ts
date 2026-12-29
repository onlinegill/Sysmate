import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { HeartbeatRun, HeartbeatStatus, ServerEvent } from "@sysmate/contracts";
import type { ChatEngine } from "./chat-engine.js";
import type { ChatStore } from "./chat-store.js";
import type { Db } from "./db.js";
import { UserError } from "./errors.js";
import type { HomeStore } from "./home-store.js";
import type { SettingsStore } from "./settings.js";

const FILE = "HEARTBEAT.md";
const ALL_CLEAR = "HEARTBEAT_OK";
const MAX_FILE = 20_000;
const KEPT_RUNS = 50;
const TICK_MS = 60_000;
const SUMMARY_LENGTH = 400;
const STARTER = "# Heartbeat\n\nList what Sysmate should check. For example:\n\n- Is https://example.com still up?\n";

const prompt = (checks: string) =>
  `Do the checks below using your read-only tools. If everything is fine, reply with exactly ${ALL_CLEAR}. If something is really wrong, describe only the problem, briefly.\n\n${checks}`;

/** Reads HEARTBEAT.md on a schedule and speaks up only about real problems. */
export class Heartbeat {
  private timer?: NodeJS.Timeout;
  private running = false;
  private lastStart = 0;

  constructor(
    private readonly db: Db,
    private readonly engine: ChatEngine,
    private readonly chats: ChatStore,
    private readonly home: HomeStore,
    private readonly settings: SettingsStore,
    private readonly root: (profileId: string) => string,
    private readonly defaultModel: () => Promise<string>,
    private readonly publish: (event: ServerEvent) => void,
  ) {}

  start(): void {
    this.timer = setInterval(() => void this.tick().catch(() => undefined), TICK_MS);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  private path(profileId: string): string {
    return join(this.root(profileId), FILE);
  }

  private async tick(now = Date.now()): Promise<void> {
    const values = this.settings.all();
    if (values["sysmate.heartbeat.enabled"] !== "on") return;
    if (now - this.lastStart < Number(values["sysmate.heartbeat.minutes"]) * 60_000) return;
    await this.run(values["sysmate.profile.active"]);
  }

  async status(profileId: string): Promise<HeartbeatStatus> {
    const path = this.path(profileId);
    const rows = await this.db
      .prepare("SELECT * FROM heartbeat_runs WHERE profile_id = ? ORDER BY created_at DESC LIMIT 10")
      .all(profileId) as { id: string; ok: boolean; summary: string; chat_id: string | null; created_at: number }[];
    const runs: HeartbeatRun[] = rows.map((row) => ({ id: row.id, ok: row.ok, summary: row.summary, chatId: row.chat_id, createdAt: row.created_at }));
    return { checks: existsSync(path) ? readFileSync(path, "utf8") : STARTER, running: this.running, runs };
  }

  async save(profileId: string, checks: unknown): Promise<HeartbeatStatus> {
    if (typeof checks !== "string" || checks.length > MAX_FILE) throw new UserError("invalid_params", "That list is too long.");
    writeFileSync(this.path(profileId), checks, { mode: 0o600 });
    return this.status(profileId);
  }

  /** One at a time. An all-clear leaves nothing behind but a line in the history. */
  async run(profileId: string): Promise<HeartbeatStatus> {
    if (this.running) throw new UserError("unavailable", "A heartbeat is already running.");
    const path = this.path(profileId);
    if (!existsSync(path)) throw new UserError("unavailable", "Save your checks first.");
    this.running = true;
    this.lastStart = Date.now();
    try {
      const chat = await this.engine.send(undefined, prompt(readFileSync(path, "utf8")), await this.defaultModel(), { profileId, readOnly: true });
      await this.chats.renameChat(chat.id, "Heartbeat");
      await this.engine.finished(chat.id);
      const reply = (await this.chats.messages(chat.id)).findLast((message) => message.role === "assistant");
      const failed = !reply || reply.status !== "complete" || !reply.content;
      const ok = !failed && reply.content.trim() === ALL_CLEAR;
      const summary = ok ? "All clear" : (reply?.error ?? reply?.content ?? "The check did not finish.").slice(0, SUMMARY_LENGTH);
      if (ok) {
        await this.chats.deleteChat(chat.id, "heartbeat all clear");
        this.publish({ type: "chat.removed", chatId: chat.id });
      } else {
        await this.home.addUpdate(profileId, "Heartbeat", summary, chat.id);
        this.publish({ type: "home.updated" });
      }
      await this.db
        .prepare("INSERT INTO heartbeat_runs (id, profile_id, ok, summary, chat_id, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(randomUUID(), profileId, ok, summary, ok ? null : chat.id, Date.now());
      await this.db
        .prepare(`DELETE FROM heartbeat_runs WHERE profile_id = ? AND id NOT IN
          (SELECT id FROM heartbeat_runs WHERE profile_id = ? ORDER BY created_at DESC LIMIT ${KEPT_RUNS})`)
        .run(profileId, profileId);
    } finally {
      this.running = false;
    }
    return this.status(profileId);
  }
}
