import { randomUUID } from "node:crypto";
import type { Chat, ServerEvent, TaskInfo, TaskStatus } from "@sysmate/contracts";
import type { BotStore } from "./bot-store.js";
import type { ChatEngine } from "./chat-engine.js";
import type { ChatStore } from "./chat-store.js";
import type { Db } from "./db.js";
import { UserError } from "./errors.js";
import { ModelError } from "./model-client.js";

/** Nobody is watching a background task, so it is not allowed to run forever. */
const DEFAULT_TASK_TIMEOUT_MS = 10 * 60 * 1000;
/** How often to look for a tool call that is waiting for a person who is not there. */
const APPROVAL_POLL_MS = 200;
const MAX_PROMPT_LENGTH = 4_000;
const LIST_LIMIT = 50;
const NO_REPLY = "The task finished with nothing to report.";

type Row = {
  id: string;
  profile_id: string;
  bot_id: string;
  bot_name: string;
  prompt: string;
  chat_id: string | null;
  run_chat_id: string | null;
  status: TaskStatus;
  result: string | null;
  error: string | null;
  created_at: number;
  finished_at: number | null;
};

const toTask = (row: Row): TaskInfo => ({
  id: row.id,
  botId: row.bot_id,
  botName: row.bot_name,
  prompt: row.prompt,
  chatId: row.chat_id,
  runChatId: row.run_chat_id,
  status: row.status,
  result: row.result,
  error: row.error,
  createdAt: row.created_at,
  finishedAt: row.finished_at,
});

const reason = (failure: unknown): string =>
  failure instanceof UserError || failure instanceof ModelError ? failure.message : "The task could not start.";

/**
 * Runs a bot on a prompt with no chat open in front of it. The work happens in its own chat, so
 * its messages, tool calls and approvals are on record like any other conversation, and the answer
 * is posted back to the chat the task was asked from, or left in the activity feed.
 */
export class TaskRunner {
  /** Task id to the chat it is running in, so a shutdown can stop it. */
  private readonly active = new Map<string, { chatId: string; done: Promise<void> }>();
  /** Set while shutting down, so a task that has only just opened its chat stops too. */
  private stopping = false;

  constructor(
    private readonly db: Db,
    private readonly chats: ChatStore,
    private readonly bots: BotStore,
    private readonly engine: ChatEngine,
    private readonly publish: (event: ServerEvent) => void,
    private readonly timeoutMs = DEFAULT_TASK_TIMEOUT_MS,
  ) {}

  /** A task still marked running when Sysmate starts again was cut off by the restart. */
  async start(): Promise<void> {
    this.stopping = false;
    await this.db
      .prepare("UPDATE tasks SET status = 'failed', error = ?, finished_at = ? WHERE status = 'running'")
      .run("Sysmate restarted while this task was running.", Date.now());
  }

  async stop(): Promise<void> {
    this.stopping = true;
    for (const run of this.active.values()) if (run.chatId) this.engine.stop(run.chatId);
    const all = Promise.all([...this.active.values()].map((run) => run.done));
    // A task whose chat has only just opened is stopped by `run` a moment later. The short grace
    // period keeps a shutdown from waiting on a model that has not been told to stop yet.
    const grace = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 2_000);
      timer.unref();
    });
    await Promise.race([all, grace]);
  }

  async list(profileId: string): Promise<TaskInfo[]> {
    const rows = await this.db
      .prepare("SELECT * FROM tasks WHERE profile_id = ? ORDER BY created_at DESC, id LIMIT ?")
      .all(profileId, LIST_LIMIT) as Row[];
    return rows.map(toTask);
  }

  async get(id: string, profileId: string): Promise<TaskInfo> {
    const row = await this.db.prepare("SELECT * FROM tasks WHERE id = ? AND profile_id = ?").get(id, profileId) as Row | undefined;
    if (!row) throw new UserError("not_found", "That task no longer exists.");
    return toTask(row);
  }

  /** Writes the task down, starts the run and answers at once, so the caller never waits on it. */
  async create(input: Record<string, unknown>, profileId: string, allowedServers?: string[]): Promise<TaskInfo> {
    const botId = typeof input.botId === "string" ? input.botId.trim() : "";
    const bot = botId ? (await this.bots.bots(profileId)).find((candidate) => candidate.id === botId) : undefined;
    if (!bot) throw new UserError("not_found", "Pick a bot from this profile to run the task.");

    const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
    if (!prompt) throw new UserError("invalid_params", "A task needs something to do.");
    if (prompt.length > MAX_PROMPT_LENGTH) throw new UserError("invalid_params", `Keep the task under ${MAX_PROMPT_LENGTH} characters.`);

    const chatId = typeof input.chatId === "string" && input.chatId.trim() ? input.chatId.trim() : null;
    if (chatId) {
      const origin = await this.chats.getChat(chatId);
      if (!origin || origin.profileId !== profileId) throw new UserError("not_found", "That chat no longer exists.");
    }

    const id = randomUUID();
    await this.db
      .prepare(
        `INSERT INTO tasks (id, profile_id, bot_id, bot_name, prompt, chat_id, run_chat_id, status, result, error, created_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, 'running', NULL, NULL, ?, NULL)`,
      )
      .run(id, profileId, bot.id, bot.name, prompt, chatId, Date.now());
    this.launch(id, allowedServers);
    return await this.get(id, profileId);
  }

  private launch(id: string, allowedServers?: string[]): void {
    const live = { chatId: "", done: Promise.resolve() };
    this.active.set(id, live);
    live.done = this.run(id, (chatId) => {
      live.chatId = chatId;
    }, allowedServers).catch(async (failure) => {
      // `run` reports its own problems. This only catches a stray one, so the task is not left
      // marked as running and a background failure cannot take the process down.
      const row = await this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as Row | undefined;
      if (row && row.status === "running") await this.settle(row, "failed", null, reason(failure), undefined);
    });
    void live.done.finally(() => this.active.delete(id));
  }

  private async run(id: string, onChat: (chatId: string) => void, allowedServers?: string[]): Promise<void> {
    const row = await this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as Row | undefined;
    if (!row) return;

    let chat: Chat;
    try {
      // An empty model means the bot's own model, or the one set up in Settings.
      chat = await this.engine.send(undefined, row.prompt, "", {
        botId: row.bot_id,
        profileId: row.profile_id,
        ...(allowedServers !== undefined ? { allowedServers } : {}),
      });
    } catch (failure) {
      await this.settle(row, "failed", null, reason(failure), undefined);
      return;
    }
    onChat(chat.id);
    // A shutdown that started while this chat was opening still has to reach it.
    if (this.stopping) this.engine.stop(chat.id);
    await this.db.prepare("UPDATE tasks SET run_chat_id = ? WHERE id = ?").run(chat.id, id);

    // A tool call that asks first would sit here until it timed out, because nobody is looking at
    // this chat. Answer it the way an owner who is not there would - no - and stop, so the task
    // ends with the reason instead of hanging.
    const refused: string[] = [];
    const watcher = setInterval(() => {
      void (async () => {
        for (const approval of await this.chats.approvals(chat.id)) {
          if (approval.status !== "pending") continue;
          refused.push(approval.summary || approval.tool);
          await this.engine.decide(approval.id, false);
          this.engine.stop(chat.id);
        }
      })().catch(() => undefined);
    }, APPROVAL_POLL_MS);
    watcher.unref();

    const limit = new Promise<"timeout">((resolve) => {
      const timer = setTimeout(() => resolve("timeout"), this.timeoutMs);
      timer.unref();
    });
    const outcome = await Promise.race([this.engine.finished(chat.id).then(() => "finished" as const), limit]);
    clearInterval(watcher);
    if (outcome === "timeout") this.engine.stop(chat.id);
    await this.engine.finished(chat.id);

    const settled = await this.chats.approvals(chat.id);
    const denied = settled.filter((approval) => approval.status === "denied" || approval.status === "expired");
    const messages = await this.chats.messages(chat.id);
    const reply = [...messages].reverse().find((message) => message.role === "assistant");

    if (refused.length || denied.length) {
      const tools = [...refused, ...denied.map((approval) => approval.summary || approval.tool)];
      await this.settle(row, "failed", null, `It asked to ${tools.join(", ")} and there was nobody there to approve it.`, chat);
      return;
    }
    if (outcome === "timeout") {
      await this.settle(row, "failed", null, `It ran for longer than ${Math.round(this.timeoutMs / 1000)} seconds and was stopped.`, chat);
      return;
    }
    if (reply?.status === "error") {
      await this.settle(row, "failed", null, reply.error ?? "The model could not be reached.", chat);
      return;
    }
    if (reply?.status === "stopped") {
      await this.settle(row, "failed", null, "The task was stopped before it finished.", chat);
      return;
    }
    const result = reply?.content.trim() || NO_REPLY;
    await this.settle(row, "done", result, null, chat);
  }

  /** Records the outcome, then puts it where the owner will see it. */
  private async settle(row: Row, status: TaskStatus, result: string | null, error: string | null, runChat: Chat | undefined): Promise<void> {
    const finishedAt = Date.now();
    await this.db.prepare("UPDATE tasks SET status = ?, result = ?, error = ?, finished_at = ? WHERE id = ?")
      .run(status, result, error, finishedAt, row.id);
    // Hooks follow this: a task finishing is something Sysmate can react to.
    this.publish({ type: "task.finished", task: toTask({ ...row, status, result, error, finished_at: finishedAt }), profileId: row.profile_id });

    const line = error ? `Background task failed: ${error}` : (result ?? NO_REPLY);

    // The task's own chat is the record. A failure needs a line of its own, or the activity feed
    // would only show a half-written reply.
    if (error && runChat) {
      const note = await this.chats.addMessage({ chatId: runChat.id, role: "assistant", content: line, status: "complete", author: row.bot_name });
      this.publish({ type: "message.updated", message: note });
    }
    if (!row.chat_id) return;

    const origin = await this.chats.getChat(row.chat_id);
    if (!origin) return;
    const message = await this.chats.addMessage({ chatId: origin.id, role: "assistant", content: line, status: "complete", author: row.bot_name });
    await this.chats.touchChat(origin.id, origin.model, finishedAt);
    this.publish({ type: "message.updated", message });
    const updated = await this.chats.getChat(origin.id, this.engine.isRunning(origin.id));
    if (updated) this.publish({ type: "chat.updated", chat: updated });
  }
}
