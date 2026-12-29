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
  type FeedItem,
  type Goal,
  type GoalActivity,
  type Idea,
  type Profile,
  type TaskInfo,
} from "@sysmate/contracts";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createTestDatabase, queryTestDatabase } from "./test-database.js";

const PORT = 19910;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const PASSWORD = "synthetic-test-password-0123456789";

const FIRST_IDEA = "Hold the standup before the morning rush";
const SECOND_IDEA = "Keep a running list of what the cafe runs out of";

type ModelRequest = { messages: { role: string; content: string }[] };

const pendingCsrf = async (): Promise<string> => {
  const response = await fetch(`${ORIGIN}/v1/auth/bootstrap`, { headers: { origin: ORIGIN } });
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

describe("Proactive feed and ideas", () => {
  let root: string;
  let databaseUrl: string;
  let model: Server;
  let modelUrl: string;
  let requests: ModelRequest[];
  /** What the model should ask for, in order, per conversation. */
  let plan: [string, object][];
  let app: FastifyInstance;
  let cookie = "";
  let csrf = "";

  const rpc = async <T = unknown>(method: string, params: Record<string, unknown> = {}) => {
    const response = await fetch(`${ORIGIN}/v1/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, cookie, [CSRF_HEADER]: csrf },
      body: JSON.stringify({ method, params }),
    });
    return (await response.json()) as { result?: T; error?: { code: string; message: string } };
  };
  const unwrap = async <T>(call: Promise<{ result?: T; error?: { code: string; message: string } }>): Promise<T> => {
    const answer = await call;
    if (answer.error) throw new Error(`${answer.error.code}: ${answer.error.message}`);
    return answer.result as T;
  };
  const use = async (id: string) => unwrap<{ selected: boolean }>(rpc<{ selected: boolean }>("profile.select", { id }));
  const signIn = async () => {
    const login = await fetch(`${ORIGIN}/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, [CSRF_HEADER]: await pendingCsrf() },
      body: JSON.stringify({ password: PASSWORD }),
    });
    return {
      cookie: (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "",
      csrf: ((await login.json()) as { csrfToken: string }).csrfToken,
    };
  };
  const list = async () => unwrap<{ items: FeedItem[]; unread: number }>(rpc<{ items: FeedItem[]; unread: number }>("feed.list"));
  const ideas = async () => unwrap<Idea[]>(rpc<Idea[]>("idea.list"));
  const bot = async (tools: string[] = []) =>
    unwrap<{ id: string; name: string }>(
      rpc<{ id: string; name: string }>("bot.save", { name: `Bot ${Math.random().toString(36).slice(2, 7)}`, instructions: "Work on your own.", tools, alwaysAllow: true }),
    );
  const goal = async (title: string) => unwrap<Goal>(rpc<Goal>("goal.create", { title }));
  /** What the model was told after each tool it called. */
  const toolAnswers = () => requests.flatMap((request) => request.messages.filter((message) => message.role === "tool").map((message) => message.content));
  /** Waits for Sysmate to get around to something, and fails the test if it never does. */
  const until = async <T>(read: () => Promise<T>, ready: (value: T) => boolean) => {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const value = await read();
      if (ready(value)) return value;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return assert.fail("Sysmate never got to this in time");
  };
  const settled = async (id: string) => {
    const tasks = await until(async () => await unwrap<TaskInfo[]>(rpc<TaskInfo[]>("task.list")), (rows) => rows.some((row) => row.id === id && row.status !== "running"));
    return tasks.find((row) => row.id === id)!;
  };
  const rows = async (sql: string, ...values: unknown[]) => await queryTestDatabase(databaseUrl, sql, values);

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "sysmate-feed-"));
    databaseUrl = await createTestDatabase();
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
      const done = body.messages.filter((message) => message.role === "tool").length;
      const next = plan[done];
      sse(response, next ? [toolCall(next[0], next[1])] : [text("Done")]);
    });
    await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
    modelUrl = `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`;
    app = await buildApp(loadConfig({
      SYSMATE_PORT: String(PORT),
      SYSMATE_DATA_DIR: join(root, "data"),
      SYSMATE_CONFIG_DIR: join(root, "config"),
      SYSMATE_WEB_DIR: join(root, "web"),
      SYSMATE_PASSWORD_FILE: join(root, "password"),
      SYSMATE_DATABASE_URL: databaseUrl,
      SYSMATE_MODEL_BASE_URL: modelUrl,
    }), { feedTickMs: 40, routineTickMs: 50, watchTickMs: 40, approvalTimeoutMs: 400, consolidationTickMs: 40, consolidationIntervalMs: 100 }) as FastifyInstance;
    await app.listen({ port: PORT, host: "127.0.0.1" });
    ({ cookie, csrf } = await signIn());
  });
  after(async () => {
    model.closeAllConnections();
    await new Promise<void>((resolve) => model.close(() => resolve()));
    await app.close();
    rmSync(root, { recursive: true, force: true });
  });
  beforeEach(async () => {
    requests = [];
    plan = [];
    await rows("DELETE FROM feed_items");
    await rows("DELETE FROM ideas");
    await rows("DELETE FROM goals");
    await rows("DELETE FROM tasks");
    await use(PERSONAL_PROFILE);
  });

  test("a finished task turns up in the feed on its own", async () => {
    const helper = await bot();
    const started = await unwrap<TaskInfo>(rpc<TaskInfo>("task.create", { botId: helper.id, prompt: "Check the build" }));
    await settled(started.id);

    const listed = await until(list, (feed) => feed.items.some((item) => item.source === `task:${started.id}`));
    const item = listed.items.find((entry) => entry.source === `task:${started.id}`)!;

    assert.equal(item.kind, "task");
    assert.equal(item.title, "Check the build");
    assert.match(item.body, new RegExp(helper.name));
    assert.equal(item.readAt, null, "a new item should not be marked read");
    assert.ok(listed.unread >= 1);
  });

  test("the same signal is never listed twice", async () => {
    const helper = await bot();
    const started = await unwrap<TaskInfo>(rpc<TaskInfo>("task.create", { botId: helper.id, prompt: "Count the stock" }));
    await settled(started.id);
    await until(list, (feed) => feed.items.some((item) => item.source === `task:${started.id}`));

    const again = await unwrap<{ added: number }>(rpc<{ added: number }>("feed.refresh"));
    const onceMore = await unwrap<{ added: number }>(rpc<{ added: number }>("feed.refresh"));
    assert.equal(again.added, 0, "looking over the same finished work again should add nothing");
    assert.equal(onceMore.added, 0);

    const stored = await rows("SELECT id FROM feed_items WHERE source = $1", `task:${started.id}`);
    assert.equal(stored.length, 1);
    const listed = await list();
    assert.equal(listed.items.filter((item) => item.source === `task:${started.id}`).length, 1);

    // An older, clipped body heals to the full text on the next look, but healing is not news.
    await rows("UPDATE feed_items SET body = 'clipped…' WHERE source = $1", `task:${started.id}`);
    const healed = await unwrap<{ added: number }>(rpc<{ added: number }>("feed.refresh"));
    assert.equal(healed.added, 0, "a refreshed body is not counted as a new item");
    assert.notEqual(((await rows("SELECT body FROM feed_items WHERE source = $1", `task:${started.id}`)) as { body: string }[])[0]?.body, "clipped…");
  });

  test("a goal note is listed, and reading it is remembered", async () => {
    const target = await goal("Repaint the study");
    const note = await unwrap<GoalActivity>(rpc<GoalActivity>("goal.log", { id: target.id, note: "Bought the paint." }));
    await unwrap<GoalActivity>(rpc<GoalActivity>("goal.log", { id: target.id, note: "Found the brushes." }));
    await until(list, (feed) => feed.items.filter((item) => item.source.startsWith("goal:")).length >= 2);

    const feed = await list();
    const item = feed.items.find((entry) => entry.source === `goal:${note.id}`)!;
    assert.equal(item.kind, "goal");
    assert.equal(item.title, "Goal: Repaint the study");
    assert.equal(item.body, "Bought the paint.");

    const read = await unwrap<FeedItem>(rpc<FeedItem>("feed.read", { id: item.id }));
    assert.ok(read.readAt !== null && read.readAt > 0);
    const after = await list();
    // News from earlier tests can still land in between, so only what was listed before counts.
    const listed = new Set(feed.items.map((entry) => entry.id));
    const arrived = after.items.filter((entry) => !listed.has(entry.id) && entry.readAt === null).length;
    assert.equal(after.unread - arrived, feed.unread - 1, "reading one item should clear it from the unread count");
    assert.ok(after.items.find((entry) => entry.id === item.id)?.readAt);

    // Collect anything earlier tests finished first, so the background tick has nothing left
    // to add between "read all" and the check below.
    await unwrap(rpc("feed.refresh"));
    const known = new Set((await list()).items.map((entry) => entry.id));
    const rest = await unwrap<{ read: number }>(rpc<{ read: number }>("feed.readAll"));
    assert.ok(rest.read >= 1, "the items nobody had read should be marked");
    // Background producers keep running, so only news that arrived after "read all" may be unread.
    const cleared = await list();
    const arrivedLater = cleared.items.filter((entry) => !known.has(entry.id));
    assert.ok(cleared.items.filter((entry) => known.has(entry.id)).every((entry) => entry.readAt !== null));
    assert.ok(arrivedLater.every((entry) => entry.readAt === null));
    assert.equal(cleared.unread, arrivedLater.length);

    const missing = await rpc<FeedItem>("feed.read", { id: "not-a-real-item" });
    assert.equal(missing.error?.code, "not_found");
  });

  test("Sysmate can think up ideas and they move through keep, set aside and delete", async () => {
    plan = [["propose_ideas", { ideas: [{ title: FIRST_IDEA, pitch: "Move it to 8:40 so the counter is covered." }, { title: SECOND_IDEA, pitch: "One note the whole team can add to." }] }]];
    await unwrap<{ asked: boolean }>(rpc<{ asked: boolean }>("idea.generate"));

    const proposed = await until(ideas, (rows) => rows.length >= 2);
    assert.ok(proposed.every((idea) => idea.state === "new"));
    assert.equal(proposed.find((idea) => idea.title === FIRST_IDEA)?.pitch, "Move it to 8:40 so the counter is covered.");

    const kept = proposed.find((idea) => idea.title === FIRST_IDEA)!;
    const set_aside = proposed.find((idea) => idea.title === SECOND_IDEA)!;
    assert.equal((await unwrap<Idea>(rpc<Idea>("idea.save", { id: kept.id }))).state, "saved");
    assert.equal((await unwrap<Idea>(rpc<Idea>("idea.dismiss", { id: set_aside.id }))).state, "dismissed");

    await unwrap<{ deleted: boolean }>(rpc<{ deleted: boolean }>("idea.delete", { id: set_aside.id }));
    const left = await ideas();
    assert.equal(left.length, 1);
    assert.equal(left[0]?.id, kept.id);
    assert.equal(left[0]?.state, "saved");
  });

  test("an idea already suggested is not saved a second time", async () => {
    plan = [["propose_ideas", { ideas: [{ title: FIRST_IDEA, pitch: "Move it to 8:40." }] }]];
    await unwrap<{ asked: boolean }>(rpc<{ asked: boolean }>("idea.generate"));
    await until(ideas, (rows) => rows.length >= 1);
    // The first run asks the model once more after its tool. Let it, or it would eat the next plan.
    await until(async () => toolAnswers(), (lines) => lines.length >= 1);

    plan = [["propose_ideas", { ideas: [{ title: `${FIRST_IDEA}.`, pitch: "The same thought in other words." }] }]];
    await unwrap<{ asked: boolean }>(rpc<{ asked: boolean }>("idea.generate"));
    await until(async () => toolAnswers(), (lines) => lines.some((line) => /skipped/i.test(line)));

    const stored = await ideas();
    assert.equal(stored.length, 1, "the repeated idea should have been skipped");
    assert.equal(stored[0]?.title, FIRST_IDEA);
  });

  test("another profile sees none of this", async () => {
    const note = await unwrap<GoalActivity>(rpc<GoalActivity>("goal.log", { id: (await goal("Write the handbook")).id, note: "Chapter one drafted." }));
    const listed = await until(list, (feed) => feed.items.some((item) => item.source === `goal:${note.id}`));
    const mine = listed.items.find((item) => item.source === `goal:${note.id}`)!;

    plan = [["propose_ideas", { ideas: [{ title: FIRST_IDEA, pitch: "Move it to 8:40." }] }]];
    await unwrap<{ asked: boolean }>(rpc<{ asked: boolean }>("idea.generate"));
    const proposed = await until(ideas, (rows) => rows.length >= 1);

    const work = await unwrap<Profile>(rpc<Profile>("profile.create", { name: "Feed Work" }));
    await use(work.id);

    const elsewhere = await list();
    assert.equal(elsewhere.items.filter((item) => item.source === `goal:${note.id}`).length, 0);
    assert.equal((await ideas()).length, 0);
    assert.equal((await rpc<FeedItem>("feed.read", { id: mine.id })).error?.code, "not_found");
    assert.equal((await rpc<Idea>("idea.save", { id: proposed[0]?.id ?? "none" })).error?.code, "not_found");
  });
});
