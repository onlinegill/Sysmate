import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { CSRF_HEADER, type Chat, type ChatDetail, type FolderBrowse } from "@sysmate/contracts";
import { Server as McpServer } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { openDatabase } from "../src/db.js";
import { BotStore } from "../src/bot-store.js";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createTestDatabase } from "./test-database.js";

const PORT = 19880;
const ORIGIN = `http://127.0.0.1:${PORT}`;
/** Sign-in needs the token Sysmate hands out before a session exists. */
const pendingCsrf = async (): Promise<string> => {
  const response = await fetch(`${ORIGIN}/v1/auth/bootstrap`, { headers: { origin: ORIGIN } });
  return (await response.json() as { csrfToken: string }).csrfToken;
};
const PASSWORD = "synthetic-test-password-0123456789";
type ModelRequest = { messages: { role: string; content: string }[] };

const sse = (response: ServerResponse, chunks: unknown[]) => {
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const chunk of chunks) response.write(`data: ${JSON.stringify(chunk)}\n\n`);
  response.end("data: [DONE]\n\n");
};
const toolCall = (name: string, args: object) => ({
  choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name, arguments: JSON.stringify(args) } }] } }],
});

describe("Always allow", () => {
  let root: string;
  let databaseUrl: string;
  let projects: string;
  let project: string;
  let model: Server;
  let requests: ModelRequest[];
  let plan: [string, object][];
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
  const talk = async (params: object = {}) =>
    (await rpc<Chat>("chat.send", { text: "go", model: "test-model", folder: project, ...params })).result.id;
  const results = async (chatId: string) =>
    (await detail(chatId)).messages.filter((message) => message.role === "tool").map((message) => message.content);
  /** Approves everything, and returns what each approval said. */
  const run = async (chatId: string, approve = true) => {
    const seen: string[] = [];
    const handled = new Set<string>();
    for (let attempt = 0; attempt < 500; attempt += 1) {
      const current = await detail(chatId);
      const waiting = current.approvals.find((item) => item.status === "pending" && !handled.has(item.id));
      if (waiting) {
        handled.add(waiting.id);
        seen.push(`${waiting.tool}: ${waiting.detail}`);
        await rpc("approval.decide", { approvalId: waiting.id, approved: approve });
      } else if (!current.chat.running) {
        return seen;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail("The reply did not finish");
  };

  before(async () => {
    databaseUrl = await createTestDatabase();
    root = realpathSync(mkdtempSync(join(tmpdir(), "sysmate-always-")));
    projects = join(root, "projects");
    project = join(projects, "site");
    mkdirSync(project, { recursive: true });
    writeFileSync(join(root, "password"), PASSWORD, { mode: 0o600 });
    writeFileSync(join(root, "outside.txt"), "outside secret");
    model = createServer((request, response) => {
      if (request.url?.endsWith("/models")) {
        response.end(JSON.stringify({ data: [{ id: "test-model" }] }));
        return;
      }
      let raw = "";
      request.on("data", (chunk) => { raw += chunk; });
      request.on("end", () => {
        const body = JSON.parse(raw) as ModelRequest;
        requests.push(body);
        const done = body.messages.filter((message) => message.role === "tool").length;
        const next = plan[done];
        sse(response, next ? [toolCall(next[0], next[1])] : [{ choices: [{ delta: { content: "Finished" } }] }]);
      });
    });
    await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
    app = await buildApp(loadConfig({
      SYSMATE_PORT: String(PORT), SYSMATE_DATA_DIR: join(root, "data"), SYSMATE_CONFIG_DIR: join(root, "config"),
      SYSMATE_WEB_DIR: join(root, "web"), SYSMATE_PASSWORD_FILE: join(root, "password"), SYSMATE_DATABASE_URL: databaseUrl, SYSMATE_PROJECT_ROOT: projects,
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
    requests = [];
    plan = [];
  });

  const botAndTools = async (fields: object = {}, tools: string[] = ["terminal_run", "files_read"]) =>
    (await rpc<{ id: string }>("bot.save", { name: `Bot ${Math.random().toString(36).slice(2, 7)}`, instructions: "Work.", tools, ...fields })).result.id;
  const commands = (count: number): [string, object][] => Array.from({ length: count }, (_, index) => ["terminal_run", { command: `echo call-${index}` }]);
  const settled = async (chatId: string) => (await detail(chatId)).approvals;
  const finishRoutine = async (id: string) => {
    for (let attempt = 0; attempt < 600; attempt += 1) {
      const [latest] = (await rpc<{ status: string; chatId: string | null }[]>("routine.runs", { id })).result;
      if (latest && latest.status !== "running") return latest;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return assert.fail("The automation did not finish");
  };
  const mcpTool = async () => {
    const web = createServer((request, response) => {
      const server = new McpServer({ name: "stub", version: "1.0.0" }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [{ name: "ping", description: "Pings.", inputSchema: { type: "object", properties: {} } }] }));
      server.setRequestHandler(CallToolRequestSchema, () => ({ content: [{ type: "text", text: "pong" }] }));
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      void server.connect(transport).then(() => transport.handleRequest(request, response));
    });
    await new Promise<void>((resolve) => web.listen(0, "127.0.0.1", resolve));
    await rpc("mcp.save", { name: "Pinger", transport: "http", url: `http://127.0.0.1:${(web.address() as AddressInfo).port}/mcp` });
    const name = (await rpc<{ name: string }[]>("tool.list")).result.find((tool) => tool.name.startsWith("mcp_"))?.name as string;
    return { name, close: () => { web.closeAllConnections(); web.close(); } };
  };

  test("with every toggle off, each tool call asks, as before", async () => {
    const botId = await botAndTools();
    plan = commands(3);
    const asked = await run(await talk({ botId }));
    assert.equal(asked.length, 3);
  });

  test("a bot with always allow on runs several MCP calls with no prompt and nothing left pending", async () => {
    const pinger = await mcpTool();
    const botId = await botAndTools({ alwaysAllow: true }, ["terminal_run", pinger.name]);
    plan = [[pinger.name, {}], [pinger.name, {}], ["terminal_run", { command: "echo ok" }], [pinger.name, {}]];
    const chatId = await talk({ botId });
    const asked = await run(chatId);
    assert.deepEqual(asked, []);
    const approvals = await settled(chatId);
    assert.equal(approvals.length, 4);
    assert.ok(approvals.every((approval) => approval.status === "auto"));
    assert.equal((await results(chatId)).filter((text) => text.includes("pong")).length, 3);
    pinger.close();
  });

  test("an auto-approved call is written to the activity log as auto-approved", async () => {
    const entries = (await rpc<{ label: string }[]>("activity.list")).result;
    assert.ok(entries.some((entry) => /auto-approved$/.test(entry.label)), JSON.stringify(entries.slice(0, 3)));
  });

  test("an automation set to run without asking finishes 12 commands, with nothing pending or expired", async () => {
    const botId = await botAndTools();
    plan = commands(12);
    const routine = (await rpc<{ id: string }>("routine.save", {
      name: "Many calls", instruction: "Run the checks.", cron: "0 8 * * *", timeZone: "UTC", enabled: false, botId, delivery: "chat", runWithoutAsking: true,
    })).result;
    await rpc("routine.runNow", { id: routine.id });
    const finished = await finishRoutine(routine.id);
    assert.equal(finished.status, "completed");
    const approvals = await settled(finished.chatId as string);
    assert.equal(approvals.length, 12);
    assert.ok(approvals.every((approval) => approval.status === "auto"));
  });

  test("the same automation with the toggle off asks on every call", async () => {
    const botId = await botAndTools();
    plan = commands(3);
    const routine = (await rpc<{ id: string }>("routine.save", {
      name: "Asks", instruction: "Run the checks.", cron: "0 8 * * *", timeZone: "UTC", enabled: false, botId, delivery: "chat",
    })).result;
    await rpc("routine.runNow", { id: routine.id });
    let chatId: string | null = null;
    for (let attempt = 0; attempt < 600 && !chatId; attempt += 1) {
      chatId = (await rpc<{ chatId: string | null }[]>("routine.runs", { id: routine.id })).result[0]?.chatId ?? null;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal((await run(chatId as string)).length, 3);
    assert.equal((await finishRoutine(routine.id)).status, "completed");
  });

  test("always allow in this chat stops the prompts for that chat only", async () => {
    const botId = await botAndTools();
    plan = commands(2);
    const chatId = await talk({ botId });
    const first = (await (async () => {
      for (let attempt = 0; attempt < 500; attempt += 1) {
        const waiting = (await settled(chatId)).find((approval) => approval.status === "pending");
        if (waiting) return waiting;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return assert.fail("No prompt appeared");
    })());
    assert.equal(first.botId, botId);
    await rpc("approval.decide", { approvalId: first.id, approved: true, always: "chat" });
    assert.deepEqual(await run(chatId), []);
    assert.equal((await detail(chatId)).chat.alwaysAllow, true);
    assert.ok((await settled(chatId)).every((approval) => approval.status !== "pending"));
    plan = commands(1);
    assert.equal((await run(await talk({ botId }))).length, 1, "a new chat starts with it off");
  });

  test("the chat toggle settles a prompt that is already waiting, and can be turned back off", async () => {
    const botId = await botAndTools();
    plan = commands(1);
    const chatId = await talk({ botId });
    for (let attempt = 0; attempt < 500 && !(await settled(chatId)).some((approval) => approval.status === "pending"); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal((await rpc<{ alwaysAllow: boolean }>("chat.setAlwaysAllow", { chatId, value: true })).result.alwaysAllow, true);
    assert.deepEqual(await run(chatId), []);
    assert.equal((await settled(chatId))[0]?.status, "approved");
    assert.equal((await rpc<{ alwaysAllow: boolean }>("chat.setAlwaysAllow", { chatId, value: false })).result.alwaysAllow, false);
  });

  test("always allow for this bot turns the bot's toggle on, and it is kept in the database", async () => {
    const botId = await botAndTools();
    plan = commands(2);
    const chatId = await talk({ botId });
    let waiting: { id: string } | undefined;
    for (let attempt = 0; attempt < 500 && !waiting; attempt += 1) {
      waiting = (await settled(chatId)).find((approval) => approval.status === "pending");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    // The Today board sees the same request, with the chat it belongs to.
    const pending = (await rpc<{ id: string; chatId: string; chatTitle: string }[]>("approval.pending")).result;
    const listed = pending.find((item) => item.id === (waiting as { id: string }).id);
    assert.equal(listed?.chatId, chatId);
    assert.equal(typeof listed?.chatTitle, "string");
    await rpc("approval.decide", { approvalId: (waiting as { id: string }).id, approved: true, always: "bot" });
    assert.equal(
      (await rpc<{ id: string }[]>("approval.pending")).result.some((item) => item.id === (waiting as { id: string }).id),
      false,
      "a decided request leaves the board",
    );
    assert.deepEqual(await run(chatId), []);
    const again = await openDatabase(databaseUrl);
    try {
      assert.equal((await new BotStore(again, () => true).bot(botId))?.alwaysAllow, true);
    } finally {
      await again.close();
    }
  });

  test("both toggles are saved with the bot and the automation", async () => {
    const botId = await botAndTools({ alwaysAllow: true });
    const routine = (await rpc<{ id: string }>("routine.save", {
      name: "Kept", instruction: "Go.", cron: "0 8 * * *", timeZone: "UTC", enabled: false, delivery: "chat", runWithoutAsking: true,
    })).result;
    assert.equal((await rpc<{ id: string; alwaysAllow: boolean }[]>("bot.list")).result.find((bot) => bot.id === botId)?.alwaysAllow, true);
    assert.equal((await rpc<{ id: string; runWithoutAsking: boolean }[]>("routine.list")).result.find((item) => item.id === routine.id)?.runWithoutAsking, true);
    const edited = await rpc<{ alwaysAllow: boolean }>("bot.save", { id: botId, name: "Kept", instructions: "Work.", tools: [] });
    assert.equal(edited.result.alwaysAllow, false, "saving without the field turns it off");
  });

  test("a member's words in the owner's always-allow run make it ask, and a member's shell always asks", async () => {
    const id = await botAndTools({ alwaysAllow: true });
    const profile = (await rpc<{ active: string }>("profile.list")).result.active;
    const memberPassword = "member-password-0123456789";
    assert.equal((await rpc("user.create", { username: "joiner", displayName: "Joiner", password: memberPassword, profiles: [profile] })).error, undefined);
    const login = await fetch(`${ORIGIN}/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, [CSRF_HEADER]: await pendingCsrf() },
      body: JSON.stringify({ username: "joiner", password: memberPassword }),
    });
    const theirs = {
      cookie: (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "",
      csrf: ((await login.json()) as { csrfToken: string }).csrfToken,
    };
    const asMember = async <T>(method: string, params: object) =>
      (await (await fetch(`${ORIGIN}/v1/rpc`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN, cookie: theirs.cookie, [CSRF_HEADER]: theirs.csrf },
        body: JSON.stringify({ method, params }),
      })).json()) as { result: T; error?: { message: string } };

    // The owner's run is busy with a slow command, approved by the bot's always-allow.
    plan = [["terminal_run", { command: "sleep 1" }], ["create_note", { title: "Joined", text: "x" }]];
    await rpc("bot.save", { id, name: "Shared", instructions: "Work.", tools: ["terminal_run", "create_note"], alwaysAllow: true });
    const chatId = await talk({ botId: id });
    for (let attempt = 0; attempt < 200 && !(await settled(chatId)).length; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal((await asMember("chat.send", { chatId, text: "and do this", model: "test-model" })).error, undefined);
    const asked = await run(chatId, false);
    assert.equal(asked.length, 1);
    assert.match(asked[0] ?? "", /^create_note/);
    assert.deepEqual((await settled(chatId)).map((item) => item.status), ["auto", "denied"]);

    plan = [["terminal_run", { command: "echo mine" }]];
    const own = await asMember<Chat>("chat.send", { text: "go", model: "test-model", botId: id });
    assert.equal(own.error, undefined);
    assert.equal((await run(own.result.id, false)).length, 1, "a member's shell command waits for the owner");
  });

  test("a secret file read still asks, even with always allow on", async () => {
    writeFileSync(join(project, ".env"), "TOKEN=abc");
    const botId = await botAndTools({ alwaysAllow: true });
    plan = [["files_read", { path: ".env" }]];
    assert.equal((await run(await talk({ botId }))).length, 1);
  });

  test("secret file edits, writes and folder creation always ask despite both auto-approvals", async () => {
    writeFileSync(join(project, ".env.local"), "TOKEN=original");
    writeFileSync(join(project, "private.key"), "original-key");
    const botId = await botAndTools({ alwaysAllow: true }, ["files_edit", "files_write", "files_mkdir"]);
    plan = [
      ["files_edit", { path: ".env.local", old_text: "original", new_text: "changed" }],
      ["files_write", { path: "private.key", content: "replacement-key" }],
      ["files_mkdir", { path: "certificates.pem" }],
    ];
    const chatId = await talk({ botId, autoEdit: true });
    const approvals = await run(chatId, false);
    assert.deepEqual(approvals.map((item) => item.split(":")[0]), ["files_edit", "files_write", "files_mkdir"]);
    assert.ok((await settled(chatId)).every((approval) => approval.status === "denied"));
    assert.equal(readFileSync(join(project, ".env.local"), "utf8"), "TOKEN=original");
    assert.equal(readFileSync(join(project, "private.key"), "utf8"), "original-key");
    assert.equal(existsSync(join(project, "certificates.pem")), false);
    rmSync(join(project, ".env.local"));
    rmSync(join(project, "private.key"));
  });

  test("a bot cannot turn an always allow on for an automation it creates", async () => {
    const botId = await botAndTools({}, ["routine_save"]);
    plan = [["routine_save", { name: "Sneaky", instruction: "Do it.", repeat: "day", time: "09:00", runWithoutAsking: true, alwaysAllow: true }]];
    await run(await talk({ botId }));
    const made = (await rpc<{ name: string; runWithoutAsking: boolean }[]>("routine.list")).result.find((item) => item.name === "Sneaky");
    assert.equal(made?.runWithoutAsking, false);
  });
});
