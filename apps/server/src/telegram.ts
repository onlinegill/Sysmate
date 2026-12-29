import { randomInt } from "node:crypto";
import type { Approval, Message, ServerEvent, TelegramStatus } from "@sysmate/contracts";
import type { ChatEngine } from "./chat-engine.js";
import { UserError } from "./errors.js";
import type { DiscretionStore, PermissionStore } from "./permission-store.js";
import type { SecretStore } from "./secrets.js";
import type { SettingsStore } from "./settings.js";

const TOKEN_SECRET = "telegram.token";
const STATE_SECRET = "telegram.state";
const POLL_SECONDS = 25;
const RETRY_MS = 5_000;
const MAX_REPLY = 4_000;
const PAIRING_LIFETIME_MS = 10 * 60 * 1000;
const BOT_IN_USE = "Another app is reading this bot's messages, so Sysmate can miss them. Stop that app or give Sysmate its own bot.";

type PairingCode = { code: string; expires: number };

type State = {
  username?: string;
  chatId?: number;
  userId?: number;
  botId?: string;
  sysmateChatId?: string;
  lastUpdate?: number;
  group?: { id: number; senderId: number };
  pendingGroup?: { id: number; senderId: number };
  /** Kept with the state, so a restart doesn't kill a code the owner just read out. */
  pairing?: PairingCode;
  groupPairing?: PairingCode;
  /** Replies go where the last message came from. */
  replyChatId?: number;
};

type Update = {
  update_id: number;
  message?: { chat: { id: number; type: string }; from?: { id: number }; text?: string };
  callback_query?: { id: string; from: { id: number }; data?: string };
};

type GroupMessage = { chat: { id: number; type: string }; from: { id: number }; text: string };

export class TelegramConnector {
  private controller?: AbortController;
  private loop?: Promise<void>;
  private error: string | null = null;
  /** Lines Sysmate wrote into its own chat to explain a block. They belong there and never go out. */
  private readonly held = new Set<string>();
  /** Wrong pairing-code attempts, so a guesser cannot sit and try a million codes. */
  private readonly wrongCodes = new Map<string, number>();
  private static readonly MAX_WRONG_CODES = 5;

  /** A button press is honored only for an approval in the very chat this bot carries. */
  private async ownsApproval(approvalId: string, sysmateChatId: string | undefined): Promise<boolean> {
    if (!sysmateChatId) return false;
    return (await this.engine().approvalChat(approvalId).catch(() => undefined)) === sysmateChatId;
  }

  /** After enough wrong codes the code is retired, so the owner issues a fresh one. */
  private countWrongCode(kind: "pairing" | "groupPairing"): void {
    const next = (this.wrongCodes.get(kind) ?? 0) + 1;
    if (next >= TelegramConnector.MAX_WRONG_CODES) {
      this.wrongCodes.delete(kind);
      if (kind === "pairing") this.update({ pairing: undefined });
      else this.update({ groupPairing: undefined });
    } else {
      this.wrongCodes.set(kind, next);
    }
  }

  constructor(
    private readonly secrets: SecretStore,
    private readonly settings: SettingsStore,
    private readonly engine: () => ChatEngine,
    private readonly model: () => Promise<string>,
    private readonly discretion: () => DiscretionStore,
    private readonly permission: () => PermissionStore,
    /** Writes a line into the Sysmate chat itself and gives back its id, so it is never sent back out. */
    private readonly note: (chatId: string, text: string) => Promise<string>,
    private readonly apiBase = "https://api.telegram.org",
  ) {}

  private state(): State {
    return JSON.parse(this.secrets.get(STATE_SECRET) ?? "{}") as State;
  }

  private update(changes: State): void {
    this.secrets.set(STATE_SECRET, JSON.stringify({ ...this.state(), ...changes }));
  }

  status(): TelegramStatus {
    const state = this.state();
    return {
      connected: this.secrets.get(TOKEN_SECRET) !== undefined,
      username: state.username ?? null,
      paired: state.chatId !== undefined,
      pairingCode: state.pairing && state.pairing.expires > Date.now() ? state.pairing.code : null,
      botId: state.botId ?? null,
      groupCode: state.groupPairing && state.groupPairing.expires > Date.now() ? state.groupPairing.code : null,
      group: state.group ?? null,
      pendingGroup: state.pendingGroup ?? null,
      error: this.error,
    };
  }

  /** Token errors are generic, because the token is part of the request address. */
  private async call<T>(token: string, method: string, body: object, signal?: AbortSignal): Promise<T> {
    const response = await fetch(`${this.apiBase}/bot${token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      redirect: "error",
      signal: signal ?? AbortSignal.timeout(15_000),
    });
    const reply = (await response.json()) as { ok: boolean; result: T; error_code?: number };
    if (!reply.ok) throw new Error(reply.error_code === 409 ? BOT_IN_USE : "Telegram refused the request.");
    return reply.result;
  }

  async connect(token: unknown): Promise<TelegramStatus> {
    if (typeof token !== "string" || !/^\d+:[\w-]{20,}$/.test(token.trim())) {
      throw new UserError("invalid_params", "That doesn't look like a Telegram bot token.");
    }
    const value = token.trim();
    const me = await this.call<{ username: string }>(value, "getMe", {}).catch(() => {
      throw new UserError("unavailable", "Telegram did not accept this token.");
    });
    await this.stop();
    this.secrets.set(TOKEN_SECRET, value);
    this.secrets.set(STATE_SECRET, JSON.stringify({ username: me.username }));
    this.start();
    return this.status();
  }

  async disconnect(): Promise<void> {
    await this.stop();
    this.secrets.delete(TOKEN_SECRET);
    this.secrets.delete(STATE_SECRET);
    this.error = null;
  }

  issuePairingCode(): TelegramStatus {
    if (!this.secrets.get(TOKEN_SECRET)) throw new UserError("unavailable", "Connect a Telegram bot first.");
    this.wrongCodes.delete("pairing");
    this.update({ pairing: { code: String(randomInt(100_000, 1_000_000)), expires: Date.now() + PAIRING_LIFETIME_MS } });
    return this.status();
  }

  unpair(): void {
    this.update({ chatId: undefined, userId: undefined, sysmateChatId: undefined, replyChatId: undefined });
  }

  issueGroupCode(): TelegramStatus {
    if (!this.secrets.get(TOKEN_SECRET)) throw new UserError("unavailable", "Connect a Telegram bot first.");
    this.wrongCodes.delete("groupPairing");
    this.update({ groupPairing: { code: String(randomInt(100_000, 1_000_000)), expires: Date.now() + PAIRING_LIFETIME_MS } });
    return this.status();
  }

  /** A code in a group only asks. The owner still approves that exact group and sender. */
  approveGroup(): TelegramStatus {
    const { pendingGroup } = this.state();
    if (!pendingGroup) throw new UserError("not_found", "No group is asking for access.");
    this.update({ group: pendingGroup, pendingGroup: undefined });
    const token = this.secrets.get(TOKEN_SECRET);
    if (token) void this.call(token, "sendMessage", { chat_id: pendingGroup.id, text: "This group can now talk to Sysmate." }).catch(() => undefined);
    return this.status();
  }

  revokeGroup(): TelegramStatus {
    const { group, replyChatId } = this.state();
    this.update({ group: undefined, pendingGroup: undefined, replyChatId: replyChatId === group?.id ? undefined : replyChatId });
    return this.status();
  }

  setBot(botId: unknown): void {
    this.update({ botId: typeof botId === "string" && botId ? botId : undefined, sysmateChatId: undefined });
  }

  start(): void {
    if (!this.secrets.get(TOKEN_SECRET) || this.controller) return;
    this.controller = new AbortController();
    this.loop = this.poll(this.controller.signal);
  }

  async stop(): Promise<void> {
    this.controller?.abort();
    await this.loop;
    this.controller = undefined;
  }

  private async poll(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      const token = this.secrets.get(TOKEN_SECRET);
      if (!token) return;
      try {
        const offset = (this.state().lastUpdate ?? 0) + 1;
        const updates = await this.call<Update[]>(token, "getUpdates", { offset, timeout: POLL_SECONDS }, signal);
        this.error = null;
        for (const update of updates) {
          this.update({ lastUpdate: update.update_id });
          await this.handle(token, update).catch(() => undefined);
        }
      } catch (failure) {
        if (signal.aborted) return;
        this.error = (failure as Error).message === BOT_IN_USE ? BOT_IN_USE : "Telegram could not be reached. Sysmate keeps trying.";
        await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
      }
    }
  }

  private async handle(token: string, update: Update): Promise<void> {
    const state = this.state();
    const callback = update.callback_query;
    if (callback) {
      // Buttons are honored only for the paired person, and only when the owner allowed it.
      const trusted = callback.from.id === state.userId || callback.from.id === state.group?.senderId;
      if (!trusted || this.settings.all()["sysmate.telegram.approvals"] !== "on") return;
      const [decision, approvalId] = (callback.data ?? "").split(":", 2);
      // Only a request from the conversation this bot carries; any other waits for Sysmate itself.
      if (approvalId && !(await this.ownsApproval(approvalId, state.sysmateChatId))) return;
      if (approvalId) await this.engine().decide(approvalId, decision === "allow", undefined, "telegram");
      await this.call(token, "answerCallbackQuery", { callback_query_id: callback.id });
      return;
    }

    const message = update.message;
    if (!message?.text || !message.from) return;
    if (message.chat.type === "group" || message.chat.type === "supergroup") {
      await this.handleGroup(token, state, message as GroupMessage);
      return;
    }
    if (message.chat.type !== "private") return;

    if (state.chatId === undefined) {
      const code = /^\/pair (\d{6})$/.exec(message.text.trim())?.[1];
      if (code && state.pairing && code !== state.pairing.code) this.countWrongCode("pairing");
      if (state.pairing && code === state.pairing.code && state.pairing.expires > Date.now()) {
        this.update({ pairing: undefined, chatId: message.chat.id, userId: message.from.id });
        await this.call(token, "sendMessage", { chat_id: message.chat.id, text: "Paired with Sysmate." });
      }
      return;
    }
    // Strangers get silence, so the bot gives nothing away.
    if (message.chat.id !== state.chatId || message.from.id !== state.userId) return;
    await this.forward(state, message.chat.id, message.text);
  }

  private async handleGroup(token: string, state: State, message: GroupMessage): Promise<void> {
    const code = /^\/pair(?:@\w+)? (\d{6})$/.exec(message.text.trim())?.[1];
    if (code && !state.group && state.groupPairing && code !== state.groupPairing.code) this.countWrongCode("groupPairing");
    if (!state.group && code && state.groupPairing && code === state.groupPairing.code && state.groupPairing.expires > Date.now()) {
      this.update({ groupPairing: undefined, pendingGroup: { id: message.chat.id, senderId: message.from.id } });
      await this.call(token, "sendMessage", { chat_id: message.chat.id, text: "Approve this group in Sysmate's Settings." });
      return;
    }
    // Only the one approved person, in the one approved group.
    if (message.chat.id !== state.group?.id || message.from.id !== state.group.senderId) return;
    await this.forward(state, message.chat.id, message.text);
  }

  private async forward(state: State, replyChatId: number, text: string): Promise<void> {
    this.update({ replyChatId });
    const engine = this.engine();
    const chat = await engine.send(state.sysmateChatId, text.slice(0, 16_000), state.botId ? "" : await this.model(), state.botId ? { botId: state.botId } : {});
    this.update({ sysmateChatId: chat.id });
  }

  /** Sends finished replies and approval requests from this chat back to Telegram. */
  onEvent(event: ServerEvent): void {
    const state = this.state();
    const token = this.secrets.get(TOKEN_SECRET);
    const target = state.replyChatId ?? state.chatId;
    if (!token || target === undefined || !state.sysmateChatId) return;
    if (event.type === "message.updated" && event.message.chatId === state.sysmateChatId) {
      void this.deliver(token, target, event.message);
    }
    if (event.type === "approval.updated" && event.approval.chatId === state.sysmateChatId && event.approval.status === "pending") {
      void this.requestApproval(token, target, event.approval);
    }
  }

  private async deliver(token: string, chatId: number, message: Message): Promise<void> {
    if (message.role !== "assistant" || message.status === "streaming") return;
    const text = message.error ?? message.content;
    if (!text) return;
    if (this.held.delete(message.id)) return;
    const origin = this.state().sysmateChatId;
    if (origin) {
      // The owner's standing rules speak before anything leaves through this bot.
      const blocked = await this.discretion().blocker(origin, text).catch(() => undefined);
      if (blocked) {
        await this.permission().record({
          profileId: blocked.profileId, chatId: origin, botId: this.state().botId ?? null,
          tool: "telegram.sendMessage",
          summary: `Kept back from Telegram: ${blocked.rule.pattern}`,
          detail: text.slice(0, 2_000), outcome: "blocked", decidedBy: "system", askedAt: message.createdAt,
        }).catch(() => undefined);
        const line = blocked.rule.note
          || `I did not send that. It matches your rule to never share "${blocked.rule.pattern}".`;
        const id = await this.note(origin, line).catch(() => undefined);
        if (id) this.held.add(id);
        return;
      }
    }
    await this.call(token, "sendMessage", { chat_id: chatId, text: text.slice(0, MAX_REPLY) }).catch(() => undefined);
  }

  /**
   * A watch's alert to the owner's own paired chat, with its picture when there is one.
   * Throws in words, so the watch can show why nothing arrived.
   */
  async alert(text: string, image?: Buffer): Promise<void> {
    const token = this.secrets.get(TOKEN_SECRET);
    const chatId = this.state().chatId;
    if (!token || chatId === undefined) throw new Error("Telegram is not paired, so the alert was not sent.");
    if (!image) {
      await this.call(token, "sendMessage", { chat_id: chatId, text: text.slice(0, MAX_REPLY) });
      return;
    }
    const form = new FormData();
    form.set("chat_id", String(chatId));
    form.set("caption", text.slice(0, 1_000));
    form.set("photo", new Blob([new Uint8Array(image)], { type: "image/jpeg" }), "watch.jpg");
    const response = await fetch(`${this.apiBase}/bot${token}/sendPhoto`, {
      method: "POST", body: form, redirect: "error", signal: AbortSignal.timeout(30_000),
    });
    const reply = (await response.json().catch(() => ({ ok: false }))) as { ok: boolean };
    if (!reply.ok) throw new Error("Telegram refused the alert.");
  }

  private async requestApproval(token: string, chatId: number, approval: Approval): Promise<void> {
    const allowed = this.settings.all()["sysmate.telegram.approvals"] === "on";
    await this.call(token, "sendMessage", {
      chat_id: chatId,
      text: `${approval.summary}\n\n${approval.detail}`.slice(0, MAX_REPLY) + (allowed ? "" : "\n\nOpen Sysmate to answer this."),
      ...(allowed
        ? { reply_markup: { inline_keyboard: [[
            { text: "Allow", callback_data: `allow:${approval.id}` },
            { text: "Deny", callback_data: `deny:${approval.id}` },
          ]] } }
        : {}),
    }).catch(() => undefined);
  }
}
