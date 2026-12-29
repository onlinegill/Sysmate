import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { CSRF_HEADER, type Bot, type ChatDetail, type Team } from "@sysmate/contracts";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createTestDatabase } from "./test-database.js";

const PORT = 19891;
const ORIGIN = `http://127.0.0.1:${PORT}`;
/** Sign-in needs the token Sysmate hands out before a session exists. */
const pendingCsrf = async (): Promise<string> => {
  const response = await fetch(`${ORIGIN}/v1/auth/bootstrap`, { headers: { origin: ORIGIN } });
  return (await response.json() as { csrfToken: string }).csrfToken;
};
const PASSWORD = "synthetic-test-password-0123456789";
const DEFAULT_MODEL = "default-model";

describe("Chat model precedence", () => {
  let root: string;
  let databaseUrl: string;
  let model: Server;
  let requested: string[];
  let app: Awaited<ReturnType<typeof buildApp>>;
  let cookie: string;
  let csrf: string;

  const rpc = async <T = unknown>(method: string, params?: unknown) => {
    const response = await fetch(`${ORIGIN}/v1/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, cookie, [CSRF_HEADER]: csrf },
      body: JSON.stringify({ method, params }),
    });
    return (await response.json()) as { result: T; error?: { code: string; message: string } };
  };
  const detail = async (chatId: string) => (await rpc<ChatDetail>("chat.get", { chatId })).result;
  const finished = async (chatId: string) => {
    for (let attempt = 0; attempt < 400; attempt += 1) {
      if (!(await detail(chatId)).chat.running) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail("Timed out waiting for the reply");
  };
  const makeBot = async (fields: Partial<Bot> = {}) =>
    (await rpc<Bot>("bot.save", { name: "Researcher", instructions: "Be brief.", tools: [], ...fields })).result;
  const talk = async (params: object) => {
    const { result, error } = await rpc<{ id: string }>("chat.send", { text: "hello", ...params });
    assert.equal(error, undefined);
    await finished(result.id);
    const { chat, messages } = await detail(result.id);
    return { chat, replies: messages.filter((message) => message.role === "assistant") };
  };

  before(async () => {
    databaseUrl = await createTestDatabase();
    root = mkdtempSync(join(tmpdir(), "sysmate-precedence-"));
    writeFileSync(join(root, "password"), PASSWORD, { mode: 0o600 });
    model = createServer((request, response) => {
      if (request.url?.endsWith("/models")) {
        response.end(JSON.stringify({ data: [{ id: DEFAULT_MODEL }] }));
        return;
      }
      let raw = "";
      request.on("data", (chunk) => { raw += chunk; });
      request.on("end", () => {
        requested.push((JSON.parse(raw) as { model: string }).model);
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Hi" } }] })}\n\n`);
        response.end("data: [DONE]\n\n");
      });
    });
    await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));

    app = await buildApp(loadConfig({
      SYSMATE_PORT: String(PORT),
      SYSMATE_DATA_DIR: join(root, "data"),
      SYSMATE_CONFIG_DIR: join(root, "config"),
      SYSMATE_WEB_DIR: join(root, "web"),
      SYSMATE_PASSWORD_FILE: join(root, "password"),
      SYSMATE_DATABASE_URL: databaseUrl,
      SYSMATE_MODEL_BASE_URL: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`,
    }));
    await app.listen({ host: "127.0.0.1", port: PORT });
    const login = await fetch(`${ORIGIN}/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, [CSRF_HEADER]: await pendingCsrf() },
      body: JSON.stringify({ password: PASSWORD }),
    });
    cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    csrf = ((await login.json()) as { csrfToken: string }).csrfToken;
  });
  after(async () => {
    await app.close();
    model.closeAllConnections();
    await new Promise((resolve) => model.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });
  beforeEach(() => {
    requested = [];
  });

  test("the model chosen for a bot's chat beats the bot's own model", async () => {
    const bot = await makeBot({ model: "bot-model" });
    const { chat, replies } = await talk({ botId: bot.id, model: "chosen-model" });

    assert.deepEqual(requested, ["chosen-model"]);
    assert.equal(replies[0]?.model, "chosen-model");
    assert.equal(chat.model, "chosen-model");
  });

  test("a bot's chat with no model chosen runs on the bot's model", async () => {
    const bot = await makeBot({ model: "bot-model" });
    const { chat, replies } = await talk({ botId: bot.id });

    assert.deepEqual(requested, ["bot-model"]);
    assert.equal(replies[0]?.model, "bot-model");
    assert.equal(chat.model, "bot-model");
  });

  test("a bot with no model and no model chosen falls back to the default", async () => {
    const bot = await makeBot();
    const { chat, replies } = await talk({ botId: bot.id });

    assert.deepEqual(requested, [DEFAULT_MODEL]);
    assert.equal(replies[0]?.model, DEFAULT_MODEL);
    assert.equal(chat.model, DEFAULT_MODEL);
  });

  test("a chat with no bot and no model chosen falls back to the default", async () => {
    const { chat, replies } = await talk({});

    assert.deepEqual(requested, [DEFAULT_MODEL]);
    assert.equal(replies[0]?.model, DEFAULT_MODEL);
    assert.equal(chat.model, DEFAULT_MODEL);
  });

  test("each team member replies on its own model when none is chosen", async () => {
    const first = await makeBot({ name: "First", model: "first-model" });
    const second = await makeBot({ name: "Second", model: "second-model" });
    const { result: team } = await rpc<Team>("team.save", { name: "Duo", botIds: [first.id, second.id] });
    const { chat, replies } = await talk({ teamId: team.id });

    assert.deepEqual(requested, ["first-model", "second-model"]);
    assert.deepEqual(replies.map((reply) => [reply.author, reply.model]), [["First", "first-model"], ["Second", "second-model"]]);
    assert.equal(chat.model, "first-model");
  });

  test("a team member keeps its own model even when one is chosen", async () => {
    const first = await makeBot({ name: "First", model: "first-model" });
    const second = await makeBot({ name: "Second" });
    const { result: team } = await rpc<Team>("team.save", { name: "Mixed", botIds: [first.id, second.id] });
    const { chat, replies } = await talk({ teamId: team.id, model: "chosen-model" });

    assert.deepEqual(requested, ["first-model", "chosen-model"]);
    assert.deepEqual(replies.map((reply) => reply.model), ["first-model", "chosen-model"]);
    assert.equal(chat.model, "chosen-model");
  });
});
