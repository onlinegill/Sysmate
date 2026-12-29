import assert from "node:assert/strict";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import {
  CSRF_HEADER,
  PERSONAL_PROFILE,
  type Chat,
  type DiscretionRule,
  type PermissionHistoryEntry,
  type Profile,
  type TelegramStatus,
} from "@sysmate/contracts";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createTestDatabase, queryTestDatabase } from "./test-database.js";

const PORT = 19907;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const PASSWORD = "synthetic-test-password-0123456789";
const TOKEN = "123456789:abcdefghijklmnopqrstuvwx";
const TG_CHAT = 7001;
const TG_USER = 900;

const sse = (response: ServerResponse, chunks: unknown[]) => {
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const chunk of chunks) response.write(`data: ${JSON.stringify(chunk)}\n\n`);
  response.end("data: [DONE]\n\n");
};
const text = (value: string) => ({ choices: [{ delta: { content: value } }] });
const toolCall = (name: string, args: object) => ({
  choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name, arguments: JSON.stringify(args) } }] } }],
});

type TgUpdate = {
  update_id: number;
  message?: { chat: { id: number; type: string }; from: { id: number }; text?: string };
};
const inbound = (id: number, text: string): TgUpdate => ({
  update_id: id,
  message: { chat: { id: TG_CHAT, type: "private" }, from: { id: TG_USER }, text },
});

type ModelBody = { messages: { role: string; content: string }[] };

describe("Permission history and discretion rules", () => {
  let root: string;
  let databaseUrl: string;
  let model: Server;
  let modelUrl: string;
  let script: (body: ModelBody, response: ServerResponse) => void;
  let telegram: Server;
  let telegramUrl: string;
  let sent: { chat_id: number; text: string }[];
  let incoming: TgUpdate[];
  let app: FastifyInstance;
  let cookie = "";
  let csrf = "";

  const rpc = async <T>(method: string, params: Record<string, unknown> = {}): Promise<{ result?: T; error?: { code: string; message: string } }> => {
    const response = await fetch(`${ORIGIN}/v1/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, cookie, [CSRF_HEADER]: csrf },
      body: JSON.stringify({ method, params }),
    });
    return await response.json() as { result?: T; error?: { code: string; message: string } };
  };
  const unwrap = async <T>(call: Promise<{ result?: T; error?: { code: string; message: string } }>): Promise<T> => {
    const response = await call;
    if (response.error) throw new Error(`${response.error.code}: ${response.error.message}`);
    assert.notEqual(response.result, undefined, "the RPC returned no result");
    return response.result as T;
  };
  const until = async (check: () => Promise<boolean>, label: string) => {
    for (let attempt = 0; attempt < 600; attempt += 1) {
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail(`Timed out waiting for ${label}`);
  };
  const talk = async (text: string) =>
    (await unwrap<{ id: string }>(rpc<{ id: string }>("chat.send", { text, model: "test-model" }))).id;
  const rules = async (chatId?: string) =>
    unwrap<DiscretionRule[]>(rpc<DiscretionRule[]>("discretion.list", chatId ? { chatId } : {}));
  const history = async () => unwrap<PermissionHistoryEntry[]>(rpc<PermissionHistoryEntry[]>("permission.list", {}));
  const saveRule = async (input: Record<string, unknown>) => unwrap<DiscretionRule>(rpc<DiscretionRule>("discretion.save", input));
  const chats = async () => unwrap<Chat[]>(rpc<Chat[]>("chat.list", {}));
  const messagesOf = async (chatId: string) =>
    (await unwrap<{ messages: { role: string; content: string }[] }>(rpc<{ messages: { role: string; content: string }[] }>("chat.get", { chatId }))).messages;
  /** Waits for the poll loop to pick up an inbound Telegram message and for Sysmate's answer to come back. */
  const telegramRound = async (id: number, line: string, reply: string) => {
    incoming.push(inbound(id, line));
    await until(async () => sent.some((entry) => entry.text.includes(reply)), `Telegram to receive "${reply}"`);
  };
  /**
   * Ask for permission once, on the turn that mentions `line`. The follow-up turn in the same chat
   * already carries the tool's answer, so there it simply replies.
   */
  const asksFor = (line: string, tool: string, args: object) => (body: ModelBody, response: ServerResponse) => {
    const fresh = body.messages.some((message) => message.role === "user" && message.content.includes(line))
      && !body.messages.some((message) => message.role === "tool");
    sse(response, fresh ? [toolCall(tool, args)] : [text("Noted.")]);
  };
  /** Waits until Sysmate has finished its turn in a chat, so the next message is not turned away. */
  const idle = async (chatId: string) => {
    await until(
      async () => (await unwrap<{ chat: { running: boolean } }>(rpc("chat.get", { chatId }))).chat.running === false,
      "Sysmate to finish its turn",
    );
  };
  /** Waits until a chat is holding a request the owner has to answer, and hands back its id. */
  const awaitApproval = async (chatId: string, label: string) => {
    let id = "";
    await until(async () => {
      const detail = await unwrap<{ approvals: { id: string; status: string }[] }>(rpc("chat.get", { chatId }));
      const [pending] = detail.approvals.filter((entry) => entry.status === "pending");
      if (!pending) return false;
      id = pending.id;
      return true;
    }, label);
    return id;
  };

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "sysmate-permissions-"));
    databaseUrl = await createTestDatabase();
    writeFileSync(join(root, "password"), PASSWORD, { mode: 0o600 });
    script = (_body, response) => sse(response, [text("Hi")]);
    model = createServer(async (request, response) => {
      if (request.url?.endsWith("/models")) {
        response.end(JSON.stringify({ data: [{ id: "test-model" }] }));
        return;
      }
      const body = await new Promise<ModelBody>((resolve) => {
        let raw = "";
        request.on("data", (chunk) => (raw += chunk));
        request.on("end", () => resolve(JSON.parse(raw) as ModelBody));
      });
      script(body, response);
    });
    await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
    modelUrl = `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`;

    // A stand-in for Telegram: it records what Sysmate tries to send and hands back queued messages.
    sent = [];
    incoming = [];
    telegram = createServer(async (request, response) => {
      const method = (request.url ?? "").split("/").pop() ?? "";
      const body = await new Promise<Record<string, unknown>>((resolve) => {
        let raw = "";
        request.on("data", (chunk) => (raw += chunk));
        request.on("end", () => resolve(raw ? (JSON.parse(raw) as Record<string, unknown>) : {}));
      });
      if (method === "getMe") {
        response.end(JSON.stringify({ ok: true, result: { username: "sysmate_test_bot" } }));
        return;
      }
      if (method === "getUpdates") {
        const updates = incoming;
        incoming = [];
        if (!updates.length) await new Promise((resolve) => setTimeout(resolve, 120));
        response.end(JSON.stringify({ ok: true, result: updates }));
        return;
      }
      if (method === "sendMessage") {
        sent.push({ chat_id: Number(body.chat_id), text: String(body.text ?? "") });
        response.end(JSON.stringify({ ok: true, result: { message_id: sent.length } }));
        return;
      }
      response.end(JSON.stringify({ ok: true, result: true }));
    });
    await new Promise<void>((resolve) => telegram.listen(0, "127.0.0.1", resolve));
    telegramUrl = `http://127.0.0.1:${(telegram.address() as AddressInfo).port}`;

    app = await buildApp(
      loadConfig({
        SYSMATE_PORT: String(PORT),
        SYSMATE_DATA_DIR: join(root, "data"),
        SYSMATE_CONFIG_DIR: join(root, "config"),
        SYSMATE_WEB_DIR: join(root, "web"),
        SYSMATE_PASSWORD_FILE: join(root, "password"),
        SYSMATE_DATABASE_URL: databaseUrl,
        SYSMATE_MODEL_BASE_URL: modelUrl,
      }),
      // Long enough that a busy test machine still answers in time; nothing here waits for an expiry.
      { routineTickMs: 50, approvalTimeoutMs: 5_000, telegramApi: telegramUrl },
    ) as FastifyInstance;
    await app.listen({ port: PORT, host: "127.0.0.1" });
    const login = await fetch(`${ORIGIN}/v1/auth/login`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: ORIGIN,
        [CSRF_HEADER]: ((await (await fetch(`${ORIGIN}/v1/auth/bootstrap`, { headers: { origin: ORIGIN } })).json()) as { csrfToken: string }).csrfToken,
      },
      body: JSON.stringify({ password: PASSWORD }),
    });
    cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    csrf = ((await login.json()) as { csrfToken: string }).csrfToken;
  });

  beforeEach(async () => {
    sent = [];
    incoming = [];
    script = (_body, response) => sse(response, [text("Hi")]);
    await queryTestDatabase(databaseUrl, "DELETE FROM permission_history");
    await queryTestDatabase(databaseUrl, "DELETE FROM discretion_rules");
    await unwrap(rpc("profile.select", { id: PERSONAL_PROFILE }));
  });

  test("discretion rules are created, edited and deleted", async () => {
    const chatId = await talk("Rules for this chat");
    const rule = await saveRule({ chatId, kind: "never_share", pattern: "salary", note: "Pay is private." });
    assert.equal(rule.chatId, chatId);
    assert.equal(rule.kind, "never_share");
    assert.equal(rule.pattern, "salary");
    assert.equal(rule.note, "Pay is private.");
    assert.equal((await rules()).length, 1);

    const edited = await saveRule({ id: rule.id, chatId, kind: "fine_to_share", pattern: " salary ", note: "Now it is fine." });
    assert.equal(edited.id, rule.id, "the same rule is updated, not duplicated");
    assert.equal(edited.kind, "fine_to_share");
    assert.equal(edited.pattern, "salary", "the pattern is trimmed");
    assert.equal((await rules()).length, 1);
    assert.equal((await rules(chatId)).length, 1);

    assert.equal((await rpc("discretion.save", { chatId, kind: "sometimes", pattern: "x" })).error?.code, "invalid_params");
    assert.equal((await rpc("discretion.save", { chatId, kind: "never_share", pattern: "   " })).error?.code, "invalid_params");
    assert.equal((await rpc("discretion.save", { kind: "never_share", pattern: "x" })).error?.code, "invalid_params");
    assert.equal((await rpc("discretion.save", { chatId: "no-such-chat", kind: "never_share", pattern: "x" })).error?.code, "not_found");

    assert.equal(await unwrap<boolean>(rpc("discretion.delete", { id: rule.id })), true);
    assert.equal((await rules()).length, 0);
    assert.equal(await unwrap<boolean>(rpc("discretion.delete", { id: rule.id })), false);
  });

  test("rules and history belong to one profile", async () => {
    const chatId = await talk("Private rules");
    const rule = await saveRule({ chatId, kind: "never_share", pattern: "home address" });

    const other = await unwrap<Profile>(rpc<Profile>("profile.create", { name: "Isolation" }));
    await unwrap(rpc("profile.select", { id: other.id }));
    assert.equal((await rules()).length, 0, "another profile sees none of them");
    assert.equal(await unwrap<boolean>(rpc("discretion.delete", { id: rule.id })), false, "another profile cannot delete them");
    assert.equal(
      (await rpc("discretion.save", { chatId, kind: "never_share", pattern: "x" })).error?.code,
      "not_found",
      "another profile cannot write a rule onto this chat",
    );
    assert.equal((await history()).length, 0, "another profile sees none of the history");

    await unwrap(rpc("profile.select", { id: PERSONAL_PROFILE }));
    assert.equal((await rules()).length, 1);
  });

  test("every approval decision is recorded with who made it", async () => {
    script = asksFor("Track this goal", "goal_create", { title: "Ship Phase F" });
    const approvedChat = await talk("Track this goal");
    const approvalId = await awaitApproval(approvedChat, "an approval request");
    await unwrap(rpc("approval.decide", { approvalId, approved: true }));
    await until(async () => (await history()).some((entry) => entry.chatId === approvedChat), "the decision in the history");
    const entries = await history();
    const approved = entries.find((entry) => entry.tool === "goal_create");
    assert.ok(approved, "the decision is in the history");
    assert.equal(approved.outcome, "approved");
    assert.equal(approved.decidedBy, "owner");
    assert.equal(approved.chatId, approvedChat);
    assert.ok(approved.summary.length > 0, "the history says what was asked");
    assert.ok((approved.decidedAt ?? 0) >= approved.createdAt, "the request is timed before the answer");

    script = asksFor("Do not track this one", "goal_create", { title: "A denied goal" });
    const deniedChat = await talk("Do not track this one");
    const deniedId = await awaitApproval(deniedChat, "the second approval request");
    await unwrap(rpc("approval.decide", { approvalId: deniedId, approved: false }));
    await until(async () => (await history()).some((entry) => entry.chatId === deniedChat), "the refusal in the history");
    const denied = (await history()).find((entry) => entry.chatId === deniedChat);
    assert.ok(denied, "a refusal is recorded too");
    assert.equal(denied.outcome, "denied");
    assert.equal(denied.decidedBy, "owner");

    // A chat the owner set to always allow never asks, and Sysmate answers it.
    const autoChat = await talk("Just do it in this chat");
    await idle(autoChat);
    await unwrap(rpc("chat.setAlwaysAllow", { chatId: autoChat, value: true }));
    script = asksFor("And this one", "goal_create", { title: "An automatic goal" });
    await unwrap(rpc("chat.send", { chatId: autoChat, text: "And this one", model: "test-model" }));
    await until(async () => (await history()).some((entry) => entry.chatId === autoChat), "the automatic decision");
    const auto = (await history()).find((entry) => entry.chatId === autoChat);
    assert.equal(auto?.outcome, "auto");
    assert.equal(auto?.decidedBy, "system");
  });

  test("a never-share rule keeps a reply out of Telegram and says so", async () => {
    const connected = await unwrap<TelegramStatus>(rpc("telegram.connect", { token: TOKEN }));
    assert.equal(connected.connected, true);
    const pairing = await unwrap<TelegramStatus>(rpc("telegram.pair", {}));
    assert.ok(pairing.pairingCode, "a pairing code is issued");
    incoming.push(inbound(1, `/pair ${pairing.pairingCode}`));
    await until(async () => (await unwrap<TelegramStatus>(rpc("telegram.status", {}))).paired, "the pairing");

    // Nothing is on the books yet, so an ordinary answer goes straight through.
    script = (_body, response) => sse(response, [text("The office code is 4417.")]);
    await telegramRound(2, "What is the office code?", "4417");

    const sysmate = (await chats()).find((chat) => chat.title.startsWith("What is the office code"));
    assert.ok(sysmate, "the Telegram conversation has a Sysmate chat");
    await saveRule({ chatId: sysmate.id, kind: "never_share", pattern: "office code" });

    script = (_body, response) => sse(response, [text("The office code is 5590.")]);
    incoming.push(inbound(3, "And the code now?"));
    await until(async () => (await history()).some((entry) => entry.outcome === "blocked"), "the block to be logged");

    assert.equal(sent.some((entry) => entry.text.includes("5590")), false, "the reply never left for Telegram");
    const blocked = (await history()).find((entry) => entry.outcome === "blocked");
    assert.ok(blocked);
    assert.equal(blocked.tool, "telegram.sendMessage");
    assert.equal(blocked.decidedBy, "system");
    assert.equal(blocked.chatId, sysmate.id);
    assert.ok(blocked.summary.includes("office code"), "the history names the rule that stopped it");
    assert.ok(blocked.detail.includes("5590"), "the history keeps what was kept back");
    await until(async () => (await messagesOf(sysmate.id)).some((message) => message.content.includes("I did not send that")), "the note in the chat");
    assert.equal(sent.some((entry) => entry.text.includes("I did not send that")), false, "the note stays in the chat");

    // A fine-to-share rule on the same chat overrides the never-share one.
    await saveRule({ chatId: sysmate.id, kind: "fine_to_share", pattern: "code" });
    script = (_body, response) => sse(response, [text("The office code is 6631.")]);
    await telegramRound(4, "Now can you say it?", "6631");
    assert.equal((await history()).filter((entry) => entry.outcome === "blocked").length, 1, "the override did not log another block");

    await unwrap(rpc("telegram.disconnect", {}));
  });

  after(async () => {
    await app?.close();
    telegram?.closeAllConnections();
    model?.closeAllConnections();
    await new Promise<void>((resolve) => telegram?.close(() => resolve()));
    await new Promise<void>((resolve) => model?.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  });
});
