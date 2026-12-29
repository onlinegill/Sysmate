import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { CSRF_HEADER, PERSONAL_PROFILE, type ActivityEntry, type Chat, type ChatDetail, type TaskInfo } from "@sysmate/contracts";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createTestDatabase, queryTestDatabase } from "./test-database.js";

const PORT = 19905;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const PASSWORD = "synthetic-test-password-0123456789";
/** How long a task may run in this app before it is stopped and marked failed. */
const TASK_LIMIT_MS = 4000;

type ModelRequest = { messages: { role: string; content: string }[] };

/** Sign-in needs the token Sysmate hands out before a session exists. */
const pendingCsrf = async (at = ORIGIN): Promise<string> => {
  const response = await fetch(`${at}/v1/auth/bootstrap`, { headers: { origin: at } });
  return (await response.json() as { csrfToken: string }).csrfToken;
};
const sse = (response: ServerResponse, chunks: unknown[]) => {
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const chunk of chunks) response.write(`data: ${JSON.stringify(chunk)}\n\n`);
  response.end("data: [DONE]\n\n");
};
const text = (content: string) => ({ choices: [{ delta: { content } }] });
const toolCall = (name: string, args: object) => ({
  choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name, arguments: JSON.stringify(args) } }] } }],
});

describe("Background tasks", () => {
  let root: string;
  let databaseUrl: string;
  let model: Server;
  let modelUrl: string;
  let requests: ModelRequest[];
  let plan: [string, object][];
  /** Set to make the model take a while, so a task can be caught while it is still running. */
  let slow: number;
  /** Set to make the model never answer, so only the task's own time limit can end it. */
  let hang: boolean;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let cookie: string;
  let csrf: string;

  const rpc = async <T = unknown>(method: string, params?: unknown, at = ORIGIN) => {
    const response = await fetch(`${at}/v1/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: at, cookie, [CSRF_HEADER]: csrf },
      body: JSON.stringify({ method, params }),
    });
    return (await response.json()) as { result: T; error?: { code: string; message: string } };
  };
  const value = async <T>(method: string, params?: unknown, at = ORIGIN): Promise<T> => {
    const answer = await rpc<T>(method, params, at);
    if (answer.error) throw new Error(`${method} failed: ${answer.error.message}`);
    return answer.result;
  };
  const signIn = async (at = ORIGIN) => {
    const login = await fetch(`${at}/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: at, [CSRF_HEADER]: await pendingCsrf(at) },
      body: JSON.stringify({ password: PASSWORD }),
    });
    return {
      cookie: (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "",
      csrf: ((await login.json()) as { csrfToken: string }).csrfToken,
    };
  };
  const bot = async (fields: object = {}, tools: string[] = ["memory_save"]) => {
    const saved = await value<{ id: string; name: string }>("bot.save", {
      name: `Bot ${Math.random().toString(36).slice(2, 7)}`, instructions: "Work on your own.", tools, ...fields,
    });
    return saved;
  };
  const talk = async (params: object = {}) => (await value<Chat>("chat.send", { text: "origin", model: "test-model", ...params })).id;
  const detail = async (chatId: string) => await value<ChatDetail>("chat.get", { chatId });
  const tasks = async (at = ORIGIN) => await value<TaskInfo[]>("task.list", undefined, at);
  /** Waits for a task to leave "running", and fails the test if it never does. */
  const settled = async (id: string) => {
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const task = await value<TaskInfo>("task.get", { id });
      if (task.status !== "running") return task;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return assert.fail("The task was still running long after it should have ended");
  };

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "sysmate-tasks-"));
    databaseUrl = await createTestDatabase();
    mkdirSync(join(root, "data"), { recursive: true });
    mkdirSync(join(root, "config"), { recursive: true });
    mkdirSync(join(root, "web"), { recursive: true });
    writeFileSync(join(root, "password"), PASSWORD, { mode: 0o600 });
    model = createServer(async (request, response) => {
      if (request.url?.endsWith("/models")) {
        response.end(JSON.stringify({ data: [{ id: "test-model" }] }));
        return;
      }
      let raw = "";
      for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw) as ModelRequest;
      requests.push(body);
      if (hang) return;
      if (slow) await new Promise((resolve) => setTimeout(resolve, slow));
      const done = body.messages.filter((message) => message.role === "tool").length;
      const next = plan[done];
      sse(response, next ? [toolCall(next[0], next[1])] : [text("Finished")]);
    });
    await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
    modelUrl = `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`;
    app = await buildApp(loadConfig({
      SYSMATE_PORT: String(PORT), SYSMATE_DATA_DIR: join(root, "data"), SYSMATE_CONFIG_DIR: join(root, "config"),
      SYSMATE_WEB_DIR: join(root, "web"), SYSMATE_PASSWORD_FILE: join(root, "password"), SYSMATE_DATABASE_URL: databaseUrl,
      SYSMATE_MODEL_BASE_URL: modelUrl,
    }), { routineTickMs: 50, approvalTimeoutMs: 20_000, taskTimeoutMs: TASK_LIMIT_MS });
    await app.listen({ host: "127.0.0.1", port: PORT });
    ({ cookie, csrf } = await signIn());
  });
  after(async () => {
    await app.close();
    model.closeAllConnections();
    await new Promise<void>((resolve) => model.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  });
  beforeEach(() => {
    requests = [];
    plan = [];
    slow = 0;
    hang = false;
  });

  test("creating a task answers straight away and runs on its own", async () => {
    slow = 600;
    const helper = await bot({ alwaysAllow: true }, []);
    // The chat the task comes from has its own bot: every chat belongs to one.
    const asker = await bot({ name: "Asker" }, []);
    const origin = await talk({ botId: asker.id });
    const started = await value<TaskInfo>("task.create", { botId: helper.id, prompt: "Check the build", chatId: origin });

    assert.equal(started.status, "running", "the model is still busy, so the task should not be finished yet");
    assert.equal(started.botName, helper.name);
    assert.equal(started.prompt, "Check the build");
    assert.equal(started.chatId, origin);
    assert.equal(started.runChatId, null);
    assert.equal(started.result, null);

    const done = await settled(started.id);
    assert.equal(done.status, "done");
    assert.equal(done.result, "Finished");
    assert.equal(done.error, null);
    assert.ok(done.finishedAt && done.finishedAt >= done.createdAt);
    assert.ok(done.runChatId && done.runChatId !== origin, "the task should have its own chat to work in");

    const run = await detail(done.runChatId!);
    assert.ok(run.messages.some((message) => message.role === "user" && message.content === "Check the build"));
    assert.ok(requests.some((request) => request.messages.some((message) => message.content === "Check the build")));

    const posted = (await detail(origin)).messages.filter(
      (message) => message.role === "assistant" && message.author === helper.name,
    );
    assert.deepEqual(posted.map((message) => message.content), ["Finished"], "the answer should land in the chat the task came from");
  });

  test("a task with no chat to answer shows up in the activity feed", async () => {
    const helper = await bot({ alwaysAllow: true }, []);
    const started = await value<TaskInfo>("task.create", { botId: helper.id, prompt: "Summarise the week" });
    const done = await settled(started.id);

    assert.equal(done.status, "done");
    assert.equal(done.chatId, null);
    const feed = await value<ActivityEntry[]>("activity.list");
    const entry = feed.find((item) => item.chatId === done.runChatId);
    assert.ok(entry, "the reply should be in the activity feed");
    assert.equal(entry!.kind, "reply");
  });

  test("a task that needs an approval it cannot get fails with the reason, quickly", async () => {
    const helper = await bot({ alwaysAllow: false }, ["memory_save"]);
    plan = [["memory_save", { content: "The owner likes coffee." }]];
    const started = await value<TaskInfo>("task.create", { botId: helper.id, prompt: "Remember what I like" });
    const done = await settled(started.id);

    assert.equal(done.status, "failed");
    assert.equal(done.result, null);
    assert.match(done.error ?? "", /approve/i);
    assert.ok(
      done.finishedAt !== null && done.finishedAt - done.createdAt < TASK_LIMIT_MS,
      "an unattended task must stop at once rather than wait for someone who is not there",
    );

    const run = await detail(done.runChatId!);
    assert.equal(run.approvals.length, 1);
    assert.ok(["denied", "expired"].includes(run.approvals[0]!.status), "nobody was there to approve, so it must not stay pending");
    assert.equal(run.approvals[0]!.summary, "Save to memory");
  });

  test("a task that runs past its time limit is stopped and marked failed", async () => {
    const helper = await bot({ alwaysAllow: true }, []);
    hang = true;
    try {
      const started = await value<TaskInfo>("task.create", { botId: helper.id, prompt: "Think forever" });
      const done = await settled(started.id);
      assert.equal(done.status, "failed");
      assert.match(done.error ?? "", /stopped/i);
      assert.equal(done.result, null);
    } finally {
      hang = false;
    }
  });

  test("the list is newest first, and a task can be looked up on its own", async () => {
    const helper = await bot({ alwaysAllow: true }, []);
    const first = await settled((await value<TaskInfo>("task.create", { botId: helper.id, prompt: "First job" })).id);
    const second = await settled((await value<TaskInfo>("task.create", { botId: helper.id, prompt: "Second job" })).id);

    const list = await tasks();
    assert.equal(list[0]?.id, second.id, "the newest task should come first");
    assert.ok(list.some((task) => task.id === first.id));
    assert.deepEqual((await value<TaskInfo>("task.get", { id: first.id })).prompt, "First job");
  });

  test("a task belongs to the profile that made it", async () => {
    const helper = await bot({ alwaysAllow: true }, []);
    const mine = await value<TaskInfo>("task.create", { botId: helper.id, prompt: "Mine" });
    await settled(mine.id);

    const other = await value<{ id: string }>("profile.create", { name: "Elsewhere" });
    await value("profile.select", { id: other.id });
    try {
      assert.deepEqual(await tasks(), [], "another profile must not see this task");
      assert.equal((await rpc("task.get", { id: mine.id })).error?.code, "not_found");
      assert.equal((await rpc("task.create", { botId: helper.id, prompt: "Not yours" })).error?.code, "not_found");
    } finally {
      await value("profile.select", { id: PERSONAL_PROFILE });
    }
  });

  test("a task with nothing to do, or nobody to do it, is refused", async () => {
    const helper = await bot({ alwaysAllow: true }, []);
    assert.equal((await rpc("task.create", { botId: helper.id, prompt: "   " })).error?.code, "invalid_params");
    assert.equal((await rpc("task.create", { botId: helper.id, prompt: "" })).error?.code, "invalid_params");
    assert.equal((await rpc("task.create", { botId: "no-such-bot", prompt: "Do something" })).error?.code, "not_found");
    assert.equal((await rpc("task.create", { botId: helper.id, prompt: "Do something", chatId: "no-such-chat" })).error?.code, "not_found");
    assert.equal((await rpc("task.get", { id: "no-such-task" })).error?.code, "not_found");
  });

  test("a task still running when Sysmate restarts is marked failed, not left running", async () => {
    const helper = await bot({ alwaysAllow: true }, []);
    const started = await value<TaskInfo>("task.create", { botId: helper.id, prompt: "Left behind" });
    await settled(started.id);
    await queryTestDatabase(databaseUrl, "UPDATE tasks SET status = 'running', result = NULL, error = NULL, finished_at = NULL WHERE id = $1", [started.id]);

    const configDir = mkdtempSync(join(root, "restart-config"));
    const restarted = await buildApp(loadConfig({
      SYSMATE_PORT: String(PORT + 1), SYSMATE_DATA_DIR: join(root, "data"), SYSMATE_CONFIG_DIR: configDir,
      SYSMATE_WEB_DIR: join(root, "web"), SYSMATE_PASSWORD_FILE: join(root, "password"), SYSMATE_DATABASE_URL: databaseUrl,
      SYSMATE_MODEL_BASE_URL: modelUrl,
    }), { routineTickMs: 50, approvalTimeoutMs: 20_000, taskTimeoutMs: TASK_LIMIT_MS });
    const at = `http://127.0.0.1:${PORT + 1}`;
    await restarted.listen({ host: "127.0.0.1", port: PORT + 1 });
    const previous = { cookie, csrf };
    ({ cookie, csrf } = await signIn(at));
    try {
      const task = await value<TaskInfo>("task.get", { id: started.id }, at);
      assert.equal(task.status, "failed");
      assert.match(task.error ?? "", /restart/i);
    } finally {
      cookie = previous.cookie;
      csrf = previous.csrf;
      await restarted.close();
      rmSync(configDir, { recursive: true, force: true });
    }
  });
});
