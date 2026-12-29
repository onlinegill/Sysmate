import { randomUUID } from "node:crypto";
import type {
  ActivityEntry,
  Approval,
  ApprovalStatus,
  Chat,
  ChatSearchMatch,
  InsightsSummary,
  PendingApproval,
  Message,
  MessageStatus,
  ToolCall,
  BrowserStep,
} from "@sysmate/contracts";

/** A short window around where the words matched, for the search list to show. */
const snippetAround = (content: string, needle: string): string => {
  const flat = content.replace(/\s+/g, " ").trim();
  if (!flat) return "";
  const at = flat.toLowerCase().indexOf(needle.toLowerCase());
  const start = Math.max(0, at - 50);
  const text = flat.slice(start, start + 140);
  return `${start > 0 ? "…" : ""}${text}${start + 140 < flat.length ? "…" : ""}`;
};
import type { Db } from "./db.js";
import { UserError } from "./errors.js";

type ChatRow = {
  id: string; title: string; model: string | null; bot_id: string | null; team_id: string | null;
  profile_id: string; folder: string | null; auto_edit: number; always_allow: number; automated: number;
  created_at: number; updated_at: number;
};
type MessageRow = {
  id: string; chat_id: string; role: Message["role"]; content: string; status: MessageStatus;
  error: string | null; model: string | null; author: string | null; tool_calls: string; tool_call_id: string | null;
  input_tokens: number | null; output_tokens: number | null; duration_ms: number | null;
  created_at: number;
};
type ApprovalRow = {
  id: string; chat_id: string; tool_call_id: string; tool: string; bot_id: string | null; summary: string; detail: string;
  status: ApprovalStatus; created_at: number;
};

const TITLE_LENGTH = 60;
const LIST_LIMIT = 200;

export type NewMessage = Pick<Message, "chatId" | "role" | "content" | "status"> &
  Partial<Pick<Message, "model" | "author" | "toolCallId" | "toolCalls">>;

export type MessageChanges = Partial<
  Pick<Message, "content" | "status" | "error" | "toolCalls" | "inputTokens" | "outputTokens" | "durationMs">
>;

export class ChatStore {
  constructor(private readonly db: Db) {}

  /** Work cut off by a stop or crash can never finish, so say so instead of showing it as live. */
  async recoverAfterRestart(): Promise<void> {
    await this.db.prepare("UPDATE messages SET status = 'interrupted' WHERE status = 'streaming'").run();
    await this.db.prepare("UPDATE approvals SET status = 'expired' WHERE status = 'pending'").run();
  }

  async listChats(isRunning: (id: string) => boolean, profileId: string): Promise<Chat[]> {
    const rows = await this.db
      .prepare("SELECT * FROM chats WHERE profile_id = ? ORDER BY updated_at DESC, id LIMIT ?")
      .all(profileId, LIST_LIMIT) as ChatRow[];
    return rows.map((row) => toChat(row, isRunning(row.id)));
  }

  async getChat(id: string, running = false): Promise<Chat | undefined> {
    const row = await this.db.prepare("SELECT * FROM chats WHERE id = ?").get(id) as ChatRow | undefined;
    return row && toChat(row, running);
  }

  async createChat(
    firstMessage: string,
    model: string | null,
    owner: { botId?: string; teamId?: string; profileId: string; folder?: string; autoEdit?: boolean; automated?: boolean },
    now = Date.now(),
  ): Promise<Chat> {
    const line = firstMessage.trim().split("\n", 1)[0] ?? "";
    const title = line.length > TITLE_LENGTH ? `${line.slice(0, TITLE_LENGTH - 1)}…` : line;
    const row: ChatRow = {
      id: randomUUID(), title: title || "New conversation", model, bot_id: owner.botId ?? null,
      team_id: owner.teamId ?? null, profile_id: owner.profileId, folder: owner.folder ?? null,
      auto_edit: owner.autoEdit ? 1 : 0, always_allow: 0, automated: owner.automated ? 1 : 0, created_at: now, updated_at: now,
    };
    await this.db
      .prepare("INSERT INTO chats (id, title, model, bot_id, team_id, profile_id, folder, auto_edit, automated, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(row.id, row.title, row.model, row.bot_id, row.team_id, row.profile_id, row.folder, row.auto_edit, row.automated, row.created_at, row.updated_at);
    return toChat(row, false);
  }

  async touchChat(id: string, model: string | null, now = Date.now()): Promise<void> {
    await this.db.prepare("UPDATE chats SET updated_at = ?, model = ? WHERE id = ?").run(now, model, id);
  }

  /** Persists the chat's chosen model (e.g. from the model picker). */
  async setModel(id: string, model: string | null, now = Date.now()): Promise<Chat> {
    const result = await this.db.prepare("UPDATE chats SET model = ?, updated_at = ? WHERE id = ?").run(model, now, id);
    if (result.changes === 0) throw new UserError("not_found", "That conversation no longer exists.");
    return await this.getChat(id) as Chat;
  }

  async setFolder(id: string, folder: string | null, autoEdit: boolean): Promise<void> {
    await this.db.prepare("UPDATE chats SET folder = ?, auto_edit = ? WHERE id = ?").run(folder, autoEdit ? 1 : 0, id);
  }

  async setAlwaysAllow(id: string, value: boolean): Promise<void> {
    await this.db.prepare("UPDATE chats SET always_allow = ? WHERE id = ?").run(value ? 1 : 0, id);
  }

  async pendingApprovals(chatId: string): Promise<Approval[]> {
    const rows = await this.db
      .prepare("SELECT * FROM approvals WHERE chat_id = ? AND status = 'pending' ORDER BY created_at")
      .all(chatId) as ApprovalRow[];
    return rows.map(toApproval);
  }

  /** Every request still waiting in the profile, oldest first, with the chat it belongs to. */
  async pendingInProfile(profileId: string, limit = 50): Promise<PendingApproval[]> {
    const rows = await this.db
      .prepare(
        `SELECT a.*, c.title AS chat_title FROM approvals a JOIN chats c ON c.id = a.chat_id
         WHERE a.status = 'pending' AND c.profile_id = ? ORDER BY a.created_at LIMIT ?`,
      )
      .all(profileId, limit) as (ApprovalRow & { chat_title: string })[];
    return rows.map((row) => ({ ...toApproval(row), chatTitle: row.chat_title }));
  }

  /** Hands a chat to a bot, for an old chat that was started with no bot. */
  async setChatBot(id: string, botId: string): Promise<void> {
    await this.db.prepare("UPDATE chats SET bot_id = ? WHERE id = ? AND bot_id IS NULL AND team_id IS NULL").run(botId, id);
  }

  /** Full-text search over titles and message text, scoped to the given profiles.
   *  One row per chat, newest match first, earliest profiles win nothing — recency rules. */
  async searchInProfiles(profileIds: string[], query: string): Promise<ChatSearchMatch[]> {
    const needle = query.trim();
    if (needle.length < 2 || profileIds.length === 0) return [];
    const like = `%${needle.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
    // One query: each matching chat with its newest matching message for the snippet.
    const rows = (await this.db
      .prepare(
        `SELECT c.id AS chat_id, c.title, MAX(m.created_at) AS at,
                (ARRAY_AGG(m.content ORDER BY m.created_at DESC) FILTER (WHERE m.content ILIKE ? ESCAPE '\\'))[1] AS hit
         FROM messages m JOIN chats c ON c.id = m.chat_id
         WHERE c.profile_id = ANY(?) AND (c.title ILIKE ? ESCAPE '\\' OR m.content ILIKE ? ESCAPE '\\')
         GROUP BY c.id ORDER BY at DESC LIMIT 20`,
      )
      .all(like, profileIds, like, like)) as { chat_id: string; title: string; at: number; hit: string | null }[];
    return rows.map((row) => ({ chatId: row.chat_id, title: row.title, snippet: snippetAround(row.hit ?? "", needle), at: Number(row.at) }));
  }

  /** The bot most recently talked to in a profile, if any. */
  async lastUsedBot(profileId: string): Promise<string | undefined> {
    const row = await this.db
      .prepare("SELECT bot_id FROM chats WHERE profile_id = ? AND bot_id IS NOT NULL ORDER BY updated_at DESC LIMIT 1")
      .get(profileId) as { bot_id: string } | undefined;
    return row?.bot_id;
  }

  async renameChat(id: string, title: string): Promise<void> {
    await this.db.prepare("UPDATE chats SET title = ? WHERE id = ?").run(title, id);
  }

  /** Leaves a record, so a chat that goes missing can always be explained. */
  async deleteChat(id: string, reason = "owner"): Promise<boolean> {
    return this.db.transaction(async () => {
      await this.db
        .prepare(
          `INSERT INTO chat_deletions (chat_id, title, messages, reason, deleted_at)
           SELECT id, title, (SELECT COUNT(*) FROM messages WHERE chat_id = chats.id), ?, ? FROM chats WHERE id = ?`,
        )
        .run(reason, Date.now(), id);
      return (await this.db.prepare("DELETE FROM chats WHERE id = ?").run(id)).changes > 0;
    });
  }

  async clearChat(id: string): Promise<void> {
    await this.db.transaction(async () => {
      await this.db.prepare("DELETE FROM messages WHERE chat_id = ?").run(id);
      await this.db.prepare("DELETE FROM approvals WHERE chat_id = ?").run(id);
      await this.db.prepare("DELETE FROM browser_steps WHERE chat_id = ?").run(id);
    });
  }

  async browserSteps(chatId: string): Promise<BrowserStep[]> {
    const rows = await this.db
      .prepare("SELECT * FROM browser_steps WHERE chat_id = ? ORDER BY created_at")
      .all(chatId) as BrowserStepRow[];
    return rows.map(toBrowserStep);
  }

  async addBrowserStep(step: Omit<BrowserStep, "createdAt">, now = Date.now()): Promise<BrowserStep> {
    await this.db
      .prepare(
        `INSERT INTO browser_steps (tool_call_id, chat_id, tool, url, title, image, ok, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (tool_call_id) DO NOTHING`,
      )
      .run(step.toolCallId, step.chatId, step.tool, step.url, step.title, step.image, step.ok, now);
    // Pictures are large. Old steps keep their text and lose the picture.
    await this.db
      .prepare(
        `UPDATE browser_steps SET image = NULL WHERE chat_id = ? AND image IS NOT NULL AND tool_call_id NOT IN
         (SELECT tool_call_id FROM browser_steps WHERE chat_id = ? ORDER BY created_at DESC LIMIT ${KEPT_PREVIEWS})`,
      )
      .run(step.chatId, step.chatId);
    return { ...step, createdAt: now };
  }

  async messages(chatId: string): Promise<Message[]> {
    const rows = await this.db
      .prepare("SELECT * FROM messages WHERE chat_id = ? ORDER BY position")
      .all(chatId) as MessageRow[];
    return rows.map(toMessage);
  }

  async addMessage(message: NewMessage, now = Date.now()): Promise<Message> {
    const id = randomUUID();
    // Two inserts into one chat can read the same MAX(position) on different pool connections
    // and collide on the UNIQUE(chat_id, position) index. Recompute and retry rather than lose
    // a message; a position collision never inserted this id, so reusing it is safe.
    for (let attempt = 0; ; attempt += 1) {
      try {
        await this.db
          .prepare(
            `INSERT INTO messages (id, chat_id, position, role, content, status, model, author, tool_calls, tool_call_id, created_at)
             VALUES (?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM messages WHERE chat_id = ?), ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            id, message.chatId, message.chatId, message.role, message.content, message.status,
            message.model ?? null, message.author ?? null, JSON.stringify(message.toolCalls ?? []), message.toolCallId ?? null, now,
          );
        break;
      } catch (error) {
        if ((error as { code?: string }).code !== "23505" || attempt >= 5) throw error;
      }
    }
    return await this.getMessage(id) as Message;
  }

  async updateMessage(id: string, changes: MessageChanges): Promise<Message | undefined> {
    const current = await this.getMessage(id);
    if (!current) return undefined;
    const next = { ...current, ...changes };
    await this.db
      .prepare(
        `UPDATE messages SET content = ?, status = ?, error = ?, tool_calls = ?, input_tokens = ?,
         output_tokens = ?, duration_ms = ? WHERE id = ?`,
      )
      .run(
        next.content, next.status, next.error, JSON.stringify(next.toolCalls), next.inputTokens,
        next.outputTokens, next.durationMs, id,
      );
    return next;
  }

  private async getMessage(id: string): Promise<Message | undefined> {
    const row = await this.db.prepare("SELECT * FROM messages WHERE id = ?").get(id) as MessageRow | undefined;
    return row && toMessage(row);
  }

  async approvals(chatId: string): Promise<Approval[]> {
    const rows = await this.db
      .prepare("SELECT * FROM approvals WHERE chat_id = ? ORDER BY created_at")
      .all(chatId) as ApprovalRow[];
    return rows.map(toApproval);
  }

  /** Written already settled when `status` is "auto", so no person is ever asked. */
  async addApproval(
    approval: Omit<Approval, "id" | "status" | "createdAt">,
    status: Extract<ApprovalStatus, "pending" | "auto"> = "pending",
    now = Date.now(),
  ): Promise<Approval> {
    const id = randomUUID();
    await this.db
      .prepare(
        `INSERT INTO approvals (id, chat_id, tool_call_id, tool, bot_id, summary, detail, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, approval.chatId, approval.toolCallId, approval.tool, approval.botId, approval.summary, approval.detail, status, now);
    return { ...approval, id, status, createdAt: now };
  }

  async getApproval(id: string): Promise<Approval | undefined> {
    const row = await this.db.prepare("SELECT * FROM approvals WHERE id = ?").get(id) as ApprovalRow | undefined;
    return row && toApproval(row);
  }

  async setApproval(id: string, status: ApprovalStatus): Promise<Approval | undefined> {
    await this.db.prepare("UPDATE approvals SET status = ? WHERE id = ?").run(status, id);
    return await this.getApproval(id);
  }

  /** Clears the Activity page for a profile: the reply messages and approval records that feed it. */
  async clearActivity(profileId: string): Promise<void> {
    await this.db.transaction(async () => {
      await this.db
        .prepare(
          `DELETE FROM messages WHERE chat_id IN (SELECT id FROM chats WHERE profile_id = ?)
             AND role = 'assistant' AND status = 'complete' AND content <> ''`,
        )
        .run(profileId);
      await this.db
        .prepare("DELETE FROM approvals WHERE chat_id IN (SELECT id FROM chats WHERE profile_id = ?)")
        .run(profileId);
    });
  }

  /** Counts what Sysmate did in one profile over the last `days` days: work finished,
   *  approvals settled, and tokens spent. Read-only and profile-scoped like activity(). */
  async insights(profileId: string, days: number): Promise<InsightsSummary> {
    const window = Math.max(1, Math.min(90, Math.trunc(days) || 7));
    const since = Date.now() - window * 24 * 60 * 60 * 1000;
    const work = (await this.db
      .prepare(
        `SELECT COUNT(*) FILTER (WHERE m.role = 'assistant' AND m.status = 'complete' AND m.content <> '')::int AS replies,
                COUNT(DISTINCT m.chat_id) FILTER (WHERE m.role = 'assistant')::int AS chats,
                COALESCE(SUM(m.input_tokens), 0)::int AS tokens_in,
                COALESCE(SUM(m.output_tokens), 0)::int AS tokens_out
         FROM messages m JOIN chats c ON c.id = m.chat_id
         WHERE c.profile_id = ? AND m.created_at >= ?`,
      )
      .get(profileId, since)) as { replies: number; chats: number; tokens_in: number; tokens_out: number };
    const decisions = (await this.db
      .prepare(
        `SELECT COUNT(*) FILTER (WHERE a.status <> 'pending')::int AS asked,
                COUNT(*) FILTER (WHERE a.status = 'approved')::int AS approved,
                COUNT(*) FILTER (WHERE a.status = 'denied')::int AS denied,
                COUNT(*) FILTER (WHERE a.status = 'auto')::int AS auto,
                COUNT(*) FILTER (WHERE a.status = 'pending')::int AS pending
         FROM approvals a JOIN chats c ON c.id = a.chat_id
         WHERE c.profile_id = ? AND a.created_at >= ?`,
      )
      .get(profileId, since)) as { asked: number; approved: number; denied: number; auto: number; pending: number };
    return {
      days: window,
      replies: Number(work.replies ?? 0),
      chatsActive: Number(work.chats ?? 0),
      tokensIn: Number(work.tokens_in ?? 0),
      tokensOut: Number(work.tokens_out ?? 0),
      approvalsAsked: Number(decisions.asked ?? 0),
      approvalsApproved: Number(decisions.approved ?? 0),
      approvalsDenied: Number(decisions.denied ?? 0),
      approvalsAuto: Number(decisions.auto ?? 0),
      approvalsPending: Number(decisions.pending ?? 0),
    };
  }

  async activity(profileId: string, limit = 50): Promise<ActivityEntry[]> {
    const rows = await this.db
      .prepare(
        `SELECT * FROM (
           SELECT m.id, 'reply' AS kind, 'Reply from ' || COALESCE(m.model, 'the model') AS label,
                  m.chat_id, c.title, m.created_at AS happened_at
           FROM messages m JOIN chats c ON c.id = m.chat_id
           WHERE m.role = 'assistant' AND m.status = 'complete' AND m.content <> '' AND c.profile_id = @profile
           UNION ALL
           SELECT a.id, 'approval', a.summary || ': ' || CASE WHEN a.status = 'auto' THEN 'auto-approved' ELSE a.status END, a.chat_id, c.title, a.created_at
           FROM approvals a JOIN chats c ON c.id = a.chat_id WHERE c.profile_id = @profile
         ) AS activity ORDER BY happened_at DESC LIMIT @limit`,
      )
      .all({ profile: profileId, limit }) as { id: string; kind: ActivityEntry["kind"]; label: string; chat_id: string; title: string; happened_at: number }[];
    return rows.map((row) => ({
      id: row.id, kind: row.kind, label: row.label, chatId: row.chat_id, chatTitle: row.title, at: row.happened_at,
    }));
  }
}

const toChat = (row: ChatRow, running: boolean): Chat => ({
  id: row.id, title: row.title, model: row.model, botId: row.bot_id, teamId: row.team_id,
  profileId: row.profile_id, folder: row.folder, autoEdit: row.auto_edit === 1, alwaysAllow: row.always_allow === 1, automated: row.automated === 1,
  createdAt: row.created_at, updatedAt: row.updated_at, running,
});

const toMessage = (row: MessageRow): Message => ({
  id: row.id, chatId: row.chat_id, role: row.role, content: row.content, status: row.status,
  error: row.error, model: row.model, author: row.author, toolCalls: JSON.parse(row.tool_calls) as ToolCall[],
  toolCallId: row.tool_call_id, inputTokens: row.input_tokens, outputTokens: row.output_tokens,
  durationMs: row.duration_ms, createdAt: row.created_at,
});

const KEPT_PREVIEWS = 40;
type BrowserStepRow = {
  tool_call_id: string; chat_id: string; tool: string; url: string; title: string;
  image: string | null; ok: boolean; created_at: number;
};
const toBrowserStep = (row: BrowserStepRow): BrowserStep => ({
  toolCallId: row.tool_call_id, chatId: row.chat_id, tool: row.tool, url: row.url, title: row.title,
  image: row.image, ok: row.ok, createdAt: row.created_at,
});

const toApproval = (row: ApprovalRow): Approval => ({
  id: row.id, chatId: row.chat_id, toolCallId: row.tool_call_id, tool: row.tool, botId: row.bot_id,
  summary: row.summary, detail: row.detail, status: row.status, createdAt: row.created_at,
});
