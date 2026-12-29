import assert from "node:assert/strict";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { CSRF_HEADER, PERSONAL_PROFILE, type Goal, type GoalDetail, type Profile } from "@sysmate/contracts";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createTestDatabase, queryTestDatabase } from "./test-database.js";

const PORT = 19906;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const PASSWORD = "synthetic-test-password-0123456789";

const sse = (response: ServerResponse, chunks: unknown[]) => {
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const chunk of chunks) response.write(`data: ${JSON.stringify(chunk)}\n\n`);
  response.end("data: [DONE]\n\n");
};
const text = (value: string) => ({ choices: [{ delta: { content: value } }] });
const toolCall = (name: string, args: object) => ({
  choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name, arguments: JSON.stringify(args) } }] } }],
});

describe("Goals and tracked commitments", () => {
  let root: string;
  let databaseUrl: string;
  let model: Server;
  let modelUrl: string;
  let requests: { messages: { role: string; content: string }[] }[];
  let script: (body: { messages: { role: string; content: string }[] }, response: ServerResponse) => void;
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
  const create = async (input: Record<string, unknown>) => unwrap<Goal>(rpc<Goal>("goal.create", input));
  const list = async (status?: string) =>
    unwrap<Goal[]>(rpc<Goal[]>("goal.list", status ? { status } : {}));
  const detail = async (id: string) => unwrap<GoalDetail>(rpc<GoalDetail>("goal.get", { id }));
  const chatDetail = async (id: string) =>
    unwrap<{ chat: { running: boolean } }>(rpc<{ chat: { running: boolean } }>("chat.get", { chatId: id }));
  const until = async (check: () => Promise<boolean>, label: string) => {
    for (let attempt = 0; attempt < 400; attempt += 1) {
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail(`Timed out waiting for ${label}`);
  };
  const talk = async (params: object) =>
    (await unwrap<{ id: string }>(rpc<{ id: string }>("chat.send", { text: "hello", model: "test-model", ...params }))).id;
  const toolResult = () => requests.at(-1)?.messages.find((message) => message.role === "tool")?.content ?? "";

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "sysmate-goals-"));
    databaseUrl = await createTestDatabase();
    writeFileSync(join(root, "password"), PASSWORD, { mode: 0o600 });
    requests = [];
    script = (_body, response) => sse(response, [text("Hi")]);
    model = createServer(async (request, response) => {
      if (request.url?.endsWith("/models")) {
        response.end(JSON.stringify({ data: [{ id: "test-model" }] }));
        return;
      }
      const body = await new Promise<{ messages: { role: string; content: string }[] }>((resolve) => {
        let raw = "";
        request.on("data", (chunk) => (raw += chunk));
        request.on("end", () => resolve(JSON.parse(raw)));
      });
      requests.push(body);
      script(body, response);
    });
    await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
    modelUrl = `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`;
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
      { routineTickMs: 50, approvalTimeoutMs: 400 },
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

  after(async () => {
    await app.close();
    model.closeAllConnections();
    await new Promise<void>((resolve) => model.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  });

  beforeEach(async () => {
    requests = [];
    script = (_body, response) => sse(response, [text("Hi")]);
    await queryTestDatabase(databaseUrl, "DELETE FROM goals");
    await rpc("profile.select", { id: PERSONAL_PROFILE });
  });

  test("a goal is created with a timeline that starts at its creation", async () => {
    const goal = await create({ title: "Fix the garage door", description: "Replace the sensor and test it twice." });
    assert.equal(goal.title, "Fix the garage door");
    assert.equal(goal.status, "active");
    assert.equal(goal.attention, false);
    assert.equal(goal.dueAt, null);

    const seen = await detail(goal.id);
    assert.equal(seen.goal.id, goal.id);
    assert.deepEqual(seen.activity.map((item) => item.note), ["Goal created."]);
  });

  test("a goal can be edited, and a blank title is refused", async () => {
    const goal = await create({ title: "Renew the domain" });
    const due = Date.parse("2026-12-01T09:00:00.000Z");

    const saved = await unwrap<Goal>(rpc<Goal>("goal.update", { id: goal.id, title: "Renew the domain and the SSL", dueAt: due, attention: true }));
    assert.equal(saved.title, "Renew the domain and the SSL");
    assert.equal(saved.dueAt, due);
    assert.equal(saved.attention, true);

    const refused = await rpc("goal.update", { id: goal.id, title: "   " });
    assert.equal(refused.error?.code, "invalid_params");
    assert.equal((await detail(goal.id)).goal.title, "Renew the domain and the SSL");

    const cleared = await unwrap<Goal>(rpc<Goal>("goal.update", { id: goal.id, dueAt: null }));
    assert.equal(cleared.dueAt, null);
  });

  test("completing a goal moves it out of the active list and reopening brings it back", async () => {
    const goal = await create({ title: "File the taxes" });
    assert.deepEqual((await list()).map((item) => item.id), [goal.id]);
    assert.equal(await list("completed").then((items) => items.some((item) => item.id === goal.id)), false);

    const done = await unwrap<Goal>(rpc<Goal>("goal.setStatus", { id: goal.id, status: "completed" }));
    assert.equal(done.status, "completed");
    assert.equal((await list("active")).some((item) => item.id === goal.id), false);
    assert.equal((await list("completed")).some((item) => item.id === goal.id), true);
    assert.equal((await list()).some((item) => item.id === goal.id), true, "the full list still shows it");

    const reopened = await unwrap<Goal>(rpc<Goal>("goal.setStatus", { id: goal.id, status: "active" }));
    assert.equal(reopened.status, "active");
    assert.equal((await list()).some((item) => item.id === goal.id), true);

    const bad = await rpc("goal.setStatus", { id: goal.id, status: "archived" });
    assert.equal(bad.error?.code, "invalid_params");
  });

  test("updates are appended to the timeline in order and a status change is logged", async () => {
    const goal = await create({ title: "Service the boiler" });
    await unwrap(rpc("goal.log", { id: goal.id, note: "Engineer booked for Tuesday." }));
    await unwrap(rpc("goal.log", { id: goal.id, note: "Boiler serviced, works." }));
    await rpc("goal.setStatus", { id: goal.id, status: "completed" });

    const seen = await detail(goal.id);
    const notes = seen.activity.map((item) => item.note);
    assert.deepEqual([...notes].sort(), ["Boiler serviced, works.", "Engineer booked for Tuesday.", "Marked complete.", "Goal created."].sort(), "notes are the expected set");
    assert.equal(new Set(notes).size, notes.length, "no duplicate notes");
    assert.ok(notes.includes("Marked complete."));
    assert.ok(notes.includes("Goal created."));
    assert.ok(seen.activity.every((item, index) => index === 0 || item.createdAt <= (seen.activity[index - 1]?.createdAt ?? item.createdAt)), "newest first");

    const empty = await rpc("goal.log", { id: goal.id, note: "   " });
    assert.equal(empty.error?.code, "invalid_params");
  });

  test("another profile can neither see nor change a goal", async () => {
    const goal = await create({ title: "Personal: repaint the study" });
    const work = await unwrap<Profile>(rpc<Profile>("profile.create", { name: "Goals Work" }));
    await rpc("profile.select", { id: work.id });

    assert.deepEqual(await list(), []);
    assert.equal((await rpc<GoalDetail>("goal.get", { id: goal.id })).error?.code, "not_found");
    assert.equal((await rpc("goal.update", { id: goal.id, title: "Hijacked" })).error?.code, "not_found");
    assert.equal((await rpc("goal.setStatus", { id: goal.id, status: "completed" })).error?.code, "not_found");
    assert.equal((await rpc("goal.log", { id: goal.id, note: "Sneaked in." })).error?.code, "not_found");

    const other = await create({ title: "Work: repaint the office" });
    assert.deepEqual((await list()).map((item) => item.title), ["Work: repaint the office"]);

    await rpc("profile.select", { id: PERSONAL_PROFILE });
    assert.deepEqual((await list()).map((item) => item.title), ["Personal: repaint the study"]);
    assert.equal((await rpc<GoalDetail>("goal.get", { id: other.id })).error?.code, "not_found");
  });

  test("a bot's goal_list only sees its own profile's goals", async () => {
    await create({ title: "Personal: repaint the study" });
    const work = await unwrap<Profile>(rpc<Profile>("profile.create", { name: "Goals Kitchen" }));
    await rpc("profile.select", { id: work.id });
    await create({ title: "Work: budget the kitchen", description: "Under two thousand." });
    const bot = await unwrap<{ id: string }>(rpc<{ id: string }>("bot.save", { name: "Goalkeeper", tools: ["goal_list"] }));

    script = (body, response) =>
      sse(response, body.messages.some((message) => message.role === "tool") ? [text("Done")] : [toolCall("goal_list", {})]);
    const chatId = await talk({ botId: bot.id });
    await until(async () => !(await chatDetail(chatId)).chat.running, "the reply");

    assert.match(toolResult(), /Work: budget the kitchen/);
    assert.equal(toolResult().includes("Personal: repaint the study"), false);

    await rpc("bot.delete", { id: bot.id });
    await rpc("profile.select", { id: PERSONAL_PROFILE });
  });
});
