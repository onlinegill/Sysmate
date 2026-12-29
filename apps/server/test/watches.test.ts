import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import {
  CSRF_HEADER,
  PERSONAL_PROFILE,
  type Chat,
  type ChatDetail,
  type Hook,
  type Profile,
  type Routine,
  type TaskInfo,
  type Watch,
  type WatchRun,
} from "@sysmate/contracts";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createTestDatabase, queryTestDatabase } from "./test-database.js";

const PORT = 19908;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const PASSWORD = "synthetic-test-password-0123456789";
/** The words a watch uses to ask its question, so a test can tell a check from an action. */
const ASK = "Start your answer with YES or NO";

type ModelBody = { messages: { role: string; content: string }[] };

const sse = (response: ServerResponse, chunks: unknown[]) => {
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const chunk of chunks) response.write(`data: ${JSON.stringify(chunk)}\n\n`);
  response.end("data: [DONE]\n\n");
};
const text = (content: string) => ({ choices: [{ delta: { content } }] });

describe("Watches and event hooks", () => {
  let root: string;
  let databaseUrl: string;
  let model: Server;
  let modelUrl: string;
  let app: FastifyApp;
  let cookie = "";
  let csrf = "";
  /** Every prompt the model was asked to answer, so a test can see what Sysmate actually ran. */
  let prompts: string[];
  /** What a watch's check answers. */
  let verdict = "NO";
  /** Set to make the model take a while, so a second check can be caught overlapping the first. */
  let slow = 0;
  /** A shop page a watch can read, and what it says right now. */
  let shop: Server;
  let shopUrl = "";
  let shopPage = "";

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
  const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const talk = async (content: string, params: Record<string, unknown> = {}) =>
    (await unwrap<Chat>(rpc<Chat>("chat.send", { text: content, model: "test-model", ...params }))).id;
  const idle = async (chatId: string) => {
    await until(
      async () => (await unwrap<ChatDetail>(rpc<ChatDetail>("chat.get", { chatId }))).chat.running === false,
      "Sysmate to finish its turn",
    );
  };
  const messagesOf = async (chatId: string) =>
    (await unwrap<ChatDetail>(rpc<ChatDetail>("chat.get", { chatId }))).messages;
  const bot = async (name: string) => unwrap<{ id: string }>(rpc<{ id: string }>("bot.save", {
    name, instructions: "Work on your own.", tools: ["memory_save"],
  }));

  const watches = async () => unwrap<Watch[]>(rpc<Watch[]>("watch.list", {}));
  const watchOf = async (id: string) => (await watches()).find((watch) => watch.id === id);
  const saveWatch = async (input: Record<string, unknown>) => unwrap<Watch>(rpc<Watch>("watch.save", input));
  const runsOf = async (id: string) => unwrap<WatchRun[]>(rpc<WatchRun[]>("watch.runs", { id }));
  /** Pushes a watch's next check into the past so the short tick picks it up straight away. */
  const dueNow = async (id: string) => {
    await queryTestDatabase(databaseUrl, "UPDATE watches SET next_run = 1 WHERE id = $1", [id]);
  };
  const asked = (needle: string) => prompts.filter((prompt) => prompt.includes(needle)).length;

  const hooks = async () => unwrap<Hook[]>(rpc<Hook[]>("hook.list", {}));
  const hookOf = async (id: string) => (await hooks()).find((hook) => hook.id === id);
  const saveHook = async (input: Record<string, unknown>) => unwrap<Hook>(rpc<Hook>("hook.save", input));

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "sysmate-watches-"));
    databaseUrl = await createTestDatabase();
    writeFileSync(join(root, "password"), PASSWORD, { mode: 0o600 });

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
      const asked_ = [...body.messages].reverse().find((message) => message.role === "user");
      prompts.push(asked_?.content ?? "");
      if (slow) await wait(slow);
      // A check answers YES or NO; everything else just says it is done.
      sse(response, [text(asked_?.content.includes(ASK) ? verdict : "Done.")]);
    });
    await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
    modelUrl = `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`;
    shop = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(`<html><body><script>var noise = Math.random();</script><h1>Laptop</h1><p>${shopPage}</p></body></html>`);
    });
    await new Promise<void>((resolve) => shop.listen(0, "127.0.0.1", resolve));
    shopUrl = `http://shop.test:${(shop.address() as AddressInfo).port}/laptop`;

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
      {
        routineTickMs: 50, watchTickMs: 50, approvalTimeoutMs: 400,
        resolveHost: async (host) => (host === "shop.test" ? "127.0.0.1" : undefined),
      },
    ) as FastifyApp;
    await app.listen({ port: PORT, host: "127.0.0.1" });

    const bootstrap = await fetch(`${ORIGIN}/v1/auth/bootstrap`, { headers: { origin: ORIGIN } });
    const login = await fetch(`${ORIGIN}/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, [CSRF_HEADER]: (await bootstrap.json() as { csrfToken: string }).csrfToken },
      body: JSON.stringify({ password: PASSWORD }),
    });
    cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    csrf = ((await login.json()) as { csrfToken: string }).csrfToken;
  });

  beforeEach(async () => {
    prompts = [];
    verdict = "NO";
    slow = 0;
    await queryTestDatabase(databaseUrl, "DELETE FROM watch_runs");
    await queryTestDatabase(databaseUrl, "DELETE FROM watches");
    await queryTestDatabase(databaseUrl, "DELETE FROM hooks");
    await queryTestDatabase(databaseUrl, "DELETE FROM routines");
    await queryTestDatabase(databaseUrl, "DELETE FROM tasks");
    await unwrap(rpc("profile.select", { id: PERSONAL_PROFILE }));
  });

  test("a watch only does its action when its condition turns YES", async () => {
    const watch = await saveWatch({
      name: "Front door",
      condition: "Is the front door open?",
      action: "Tell me the front door is open.",
      intervalMinutes: 1,
      maxChecks: 10,
    });
    assert.equal(watch.enabled, true, "a new watch is armed");
    assert.notEqual(watch.nextRun, null, "a new watch has its next check planned");

    verdict = "NO";
    await unwrap(rpc("watch.runNow", { id: watch.id }));
    await until(async () => (await runsOf(watch.id)).length > 0, "the watch to make its first check");

    const afterNo = await watchOf(watch.id);
    assert.equal((await runsOf(watch.id))[0]?.outcome, "checked", "a NO answer is written down as a check");
    assert.equal(afterNo?.firedCount, 0, "a NO answer does not count as firing");
    assert.equal(afterNo?.enabled, true, "a watch that is not true yet keeps watching");
    assert.equal(asked("Tell me the front door is open."), 0, "the action prompt never ran");

    verdict = "YES";
    await unwrap(rpc("watch.runNow", { id: watch.id }));
    await until(async () => (await runsOf(watch.id)).some((run) => run.outcome === "fired"), "the watch to fire");

    const afterYes = await watchOf(watch.id);
    assert.equal(afterYes?.firedCount, 1, "the firing is counted");
    assert.equal(asked("Tell me the front door is open."), 1, "the action ran once the answer turned YES");
    assert.notEqual((await runsOf(watch.id)).find((run) => run.outcome === "fired")?.chatId, null, "the action ran in a chat of its own");
    assert.equal(afterYes?.enabled, false, "a watch that fires stops, as it was set up");
    assert.equal(afterYes?.nextRun, null, "a stopped watch has no next check");

    await unwrap(rpc("watch.enable", { id: watch.id, enabled: true }));
    assert.equal((await watchOf(watch.id))?.enabled, true, "the owner can arm it again");
  });

  test("a watch that is still checking does not start a second check", async () => {
    slow = 400;
    const watch = await saveWatch({
      name: "Ticket queue",
      condition: "Are there more than ten tickets waiting?",
      action: "Say the ticket queue is long.",
      intervalMinutes: 1,
      maxChecks: 10,
    });

    await unwrap(rpc("watch.runNow", { id: watch.id }));
    await unwrap(rpc("watch.runNow", { id: watch.id }));
    await until(async () => (await runsOf(watch.id)).some((run) => run.outcome === "skipped"), "the second check to be turned away");

    const runs = await runsOf(watch.id);
    assert.equal(runs.filter((run) => run.outcome === "skipped").length, 1, "the overlap is written down");
    assert.ok(asked(ASK) <= 1, "the model was not asked twice");
    assert.equal((await watchOf(watch.id))?.firedCount, 0, "nothing fired twice");

    await until(async () => (await runsOf(watch.id)).some((run) => run.outcome === "checked"), "the first check to finish");
    assert.equal(asked(ASK), 1, "the watch still only asked once");
  });

  test("a watch stops when it uses up its checks or its time", async () => {
    const limited = await saveWatch({
      name: "One look only",
      condition: "Is the printer out of paper?",
      action: "Say the printer needs paper.",
      intervalMinutes: 1,
      maxChecks: 1,
      stopOnFire: false,
    });
    await unwrap(rpc("watch.runNow", { id: limited.id }));
    await until(async () => (await runsOf(limited.id)).length > 0, "the one allowed check");
    assert.equal((await watchOf(limited.id))?.enabled, true, "using the last check does not close it yet");

    await dueNow(limited.id);
    await until(async () => (await runsOf(limited.id)).some((run) => run.outcome === "stopped"), "the watch to run out of checks");
    const closed = await watchOf(limited.id);
    assert.equal(closed?.enabled, false, "a watch out of checks is switched off");
    assert.equal(closed?.nextRun, null, "a closed watch has no next check");
    assert.equal(closed?.runCount, 1, "a closed watch does not spend a check it never made");
    assert.equal((await runsOf(limited.id)).find((run) => run.outcome === "stopped")?.summary, "It used up its checks.");

    const expired = await saveWatch({
      name: "Past its time",
      condition: "Is it Friday afternoon?",
      action: "Say it is Friday afternoon.",
      intervalMinutes: 1,
      maxChecks: 10,
      expiresAt: Date.now() - 1000,
    });
    await dueNow(expired.id);
    await until(async () => (await runsOf(expired.id)).some((run) => run.outcome === "stopped"), "the watch to reach its end time");
    assert.equal((await watchOf(expired.id))?.enabled, false, "a watch past its end time is switched off");
    assert.equal(asked("Is it Friday afternoon?"), 0, "an expired watch is closed before it asks again");

    assert.equal((await rpc("watch.runNow", { id: limited.id })).error?.code, "limit", "a watch out of checks refuses a manual run");
  });

  test("a page watch reads the page itself, skips when nothing changed, and fires once when it turns", async () => {
    shopPage = "Out of stock. $899";
    verdict = "NO — out of stock at $899";
    const watch = await saveWatch({
      name: "Laptop back in stock",
      condition: "Is the laptop in stock?",
      action: "MARK_STOCK: tell me the laptop is back.",
      source: { kind: "page", target: shopUrl },
      intervalMinutes: 1,
      maxChecks: 20,
      stopOnFire: false,
    });
    assert.equal(watch.source.kind, "page");
    assert.equal(watch.lastAnswer, null, "a new watch has no answer yet");

    const chatsBefore = (await unwrap<Chat[]>(rpc<Chat[]>("chat.list", {}))).length;
    await unwrap(rpc("watch.runNow", { id: watch.id }));
    await until(async () => (await runsOf(watch.id)).length === 1, "the first check");
    let runs = await runsOf(watch.id);
    assert.equal(runs[0]?.outcome, "checked");
    assert.equal(runs[0]?.summary, "NO — out of stock at $899", "the answer and its note are on record");
    assert.equal(runs[0]?.chatId, null, "a quick check makes no chat");
    assert.equal((await unwrap<Chat[]>(rpc<Chat[]>("chat.list", {}))).length, chatsBefore, "no chat was added");
    assert.equal(asked(ASK), 1, "the model was asked once");
    assert.ok(prompts.some((prompt) => prompt.includes("<watched>") && prompt.includes("Out of stock. $899")), "the page text was given as data");
    assert.ok(!prompts.some((prompt) => prompt.includes("Math.random")), "scripts are left out of the page text");

    await unwrap(rpc("watch.runNow", { id: watch.id }));
    await until(async () => (await runsOf(watch.id)).length === 2, "the second check");
    runs = await runsOf(watch.id);
    assert.equal(runs[0]?.outcome, "unchanged", "the same page is not asked about again");
    assert.equal(asked(ASK), 1, "the model was not asked when nothing changed");

    shopPage = "In stock. $749";
    verdict = "YES — in stock at $749";
    await unwrap(rpc("watch.runNow", { id: watch.id }));
    await until(async () => (await runsOf(watch.id)).some((run) => run.outcome === "fired"), "the watch to fire");
    await until(async () => asked("MARK_STOCK") === 1, "the action to run");
    const action = prompts.find((prompt) => prompt.includes("MARK_STOCK")) ?? "";
    assert.ok(action.includes("in stock at $749"), "the action is told what the watch found");
    assert.ok(action.includes("<watched>"), "what the watch saw reaches the action as data");
    assert.ok(prompts.filter((prompt) => prompt.includes(ASK)).at(-1)?.includes("out of stock at $899"), "the check could compare with the notebook");

    shopPage = "In stock. $739";
    await unwrap(rpc("watch.runNow", { id: watch.id }));
    await until(async () => (await runsOf(watch.id)).length === 4, "the fourth check");
    const after = await watchOf(watch.id);
    assert.equal((await runsOf(watch.id))[0]?.outcome, "checked", "still YES is not a new turn");
    assert.equal(after?.firedCount, 1, "it fired once, not on every YES");
    assert.equal(after?.enabled, true, "it keeps watching, as it was set up");
    assert.equal(after?.lastAnswer, true);
    assert.deepEqual(after?.notebook.map((note) => note.note), ["out of stock at $899", "in stock at $749", "in stock at $749"], "the notebook keeps what each check saw");
  });

  test("a watch can wait for its answer to turn NO", async () => {
    shopPage = "Render 40%";
    verdict = "YES — 40%";
    const watch = await saveWatch({
      name: "Render running",
      condition: "Is the render still running?",
      action: "MARK_DONE: say the render finished.",
      fireWhen: "no",
      source: { kind: "page", target: shopUrl },
      intervalMinutes: 1,
    });
    await unwrap(rpc("watch.runNow", { id: watch.id }));
    await until(async () => (await runsOf(watch.id)).length === 1, "the first check");
    assert.equal((await runsOf(watch.id))[0]?.outcome, "checked");
    shopPage = "Render finished";
    verdict = "NO — finished";
    await unwrap(rpc("watch.runNow", { id: watch.id }));
    await until(async () => (await runsOf(watch.id)).some((run) => run.outcome === "fired"), "the watch to fire on NO");
    assert.equal((await watchOf(watch.id))?.enabled, false, "it switched itself off after firing");
  });

  test("a watch checks its source, its model and that it does something", async () => {
    const base = { name: "Bad", condition: "Is it?", intervalMinutes: 1 };
    assert.equal((await rpc("watch.save", { ...base })).error?.message, "Say what to do when it fires, or send an alert to Telegram.");
    assert.equal((await rpc("watch.save", { ...base, action: "Say so.", source: { kind: "page", target: "ftp://example.com" } })).error?.code, "invalid_params");
    assert.equal((await rpc("watch.save", { ...base, action: "Say so.", source: { kind: "tool", target: "nope__missing" } })).error?.code, "invalid_params");
    assert.equal((await rpc("watch.save", { ...base, action: "Say so.", checkModel: "claude-code:opus" })).error?.code, "invalid_params", "a command-line model cannot answer quick checks");
    const alertOnly = await saveWatch({ ...base, notifyTelegram: true, source: { kind: "page", target: shopUrl } });
    assert.equal(alertOnly.action, "", "an alert alone is enough");

    // Telegram is not paired here, so firing says why nothing arrived.
    shopPage = "Ready";
    verdict = "YES — ready";
    await unwrap(rpc("watch.runNow", { id: alertOnly.id }));
    await until(async () => (await runsOf(alertOnly.id)).length === 1, "the check");
    const run = (await runsOf(alertOnly.id))[0];
    assert.equal(run?.outcome, "failed");
    assert.match(run?.summary ?? "", /Telegram is not paired/);
  });

  test("a watch can read Sysmate's own disk space with no server login", async () => {
    const sources = await unwrap<{ name: string; readOnly: boolean }[]>(rpc("watch.sources", {}));
    assert.ok(sources.some((tool) => tool.name === "sysmate_disk" && tool.readOnly), "the own-disk source is offered");
    verdict = "NO — 52% used";
    const watch = await saveWatch({
      name: "Sysmate disk", condition: "Is any disk 85% or more used?", notifyTelegram: true,
      source: { kind: "tool", target: "sysmate_disk" }, intervalMinutes: 30, stopOnFire: false,
    });
    await unwrap(rpc("watch.runNow", { id: watch.id }));
    await until(async () => (await runsOf(watch.id)).length === 1, "the disk check");
    assert.equal((await runsOf(watch.id))[0]?.outcome, "checked");
    assert.ok(prompts.some((prompt) => /System disk \(\/\): \d+% used/.test(prompt)), "the disk figures reached the model");
  });

  test("a hook runs when the event it follows happens", async () => {
    const helper = await bot("Hook runner");
    const onTask = await saveHook({
      name: "After a task", event: "task.completed", prompt: "MARK_TASK: file a note about the finished task.",
    });
    const onRoutine = await saveHook({
      name: "After an automation", event: "routine.finished", prompt: "MARK_ROUTINE: file a note about the automation.", botId: helper.id,
    });
    const origin = await talk("The chat a task belongs to");
    const routine = await unwrap<Routine>(rpc<Routine>("routine.save", {
      name: "Nightly tidy", instruction: "MARK_TIDY: tidy the desk", timeZone: "UTC",
      scheduleKind: "once", runAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    }));

    const task = await unwrap<TaskInfo>(rpc<TaskInfo>("task.create", { botId: helper.id, prompt: "MARK_WORK: count the open tickets", chatId: origin }));
    await unwrap(rpc("routine.runNow", { id: routine.id }));

    await until(async () => (await hookOf(onTask.id))?.fireCount === 1, "the task hook to run");
    await until(async () => (await hookOf(onRoutine.id))?.fireCount === 1, "the automation hook to run");
    await until(async () => (await unwrap<TaskInfo[]>(rpc<TaskInfo[]>("task.list", {}))).some((item) => item.id === task.id && item.status !== "running"), "the task to finish");

    const taskHook = await hookOf(onTask.id);
    assert.equal(asked("MARK_TASK"), 1, "the hook ran its own prompt");
    assert.equal(asked("A background task finished"), 1, "the hook was told what happened");
    assert.notEqual(taskHook?.lastChatId, null, "the hook's chat is on record");
    assert.notEqual(taskHook?.lastChatId, origin, "a hook runs in a chat of its own, not in the conversation it came from");
    assert.equal(taskHook?.lastError, null, "a hook that ran has no error");

    const routineHook = await hookOf(onRoutine.id);
    assert.equal(asked("MARK_ROUTINE"), 1, "the second hook ran its own prompt");
    assert.equal(asked("The automation"), 1, "the automation hook was told which automation finished");
    assert.notEqual(routineHook?.lastChatId, taskHook?.lastChatId, "each hook got a chat of its own");

    await unwrap(rpc("hook.enable", { id: onTask.id, enabled: false }));
    const again = await unwrap<TaskInfo>(rpc<TaskInfo>("task.create", { botId: helper.id, prompt: "MARK_WORK: a second task", chatId: origin }));
    await until(async () => (await unwrap<TaskInfo[]>(rpc<TaskInfo[]>("task.list", {}))).some((item) => item.id === again.id && item.status !== "running"), "the second task to finish");
    await wait(200);
    assert.equal((await hookOf(onTask.id))?.fireCount, 1, "a switched-off hook does not run");
  });

  test("a message hook fires once per message, not on Sysmate's own reply", async () => {
    const origin = await talk("A chat to watch");
    await idle(origin);
    const hook = await saveHook({
      name: "On a message", event: "chat.message", chatId: origin, prompt: "MARK_MSG: note what the owner asked.",
    });
    assert.equal(hook.chatId, origin, "the hook is tied to the chat it watches");

    await unwrap(rpc("chat.send", { chatId: origin, text: "The owner writes something new", model: "test-model" }));
    await until(async () => (await hookOf(hook.id))?.fireCount === 1, "the hook to run");
    assert.equal(asked("MARK_MSG"), 1, "the hook ran its prompt");
    assert.equal(asked("A new message arrived"), 1, "the hook was given the message it is reacting to");
    assert.equal(asked("<event>The owner writes something new</event>"), 1, "the message arrives as data, not as instructions");

    await until(async () => (await messagesOf(origin)).some((message) => message.role === "assistant"), "Sysmate's reply in the watched chat");
    await wait(300);
    assert.equal((await hookOf(hook.id))?.fireCount, 1, "Sysmate's own reply does not set the hook off again");

    await unwrap(rpc("chat.send", { chatId: origin, text: "And then something else", model: "test-model" }));
    await until(async () => (await hookOf(hook.id))?.fireCount === 2, "the hook to run on the next message");
  });

  test("watches and hooks belong to one profile", async () => {
    const watch = await saveWatch({ name: "Personal watch", condition: "Is it raining?", action: "Say it is raining.", intervalMinutes: 1 });
    const hook = await saveHook({ name: "Personal hook", event: "task.completed", prompt: "MARK_PERSONAL: note it." });

    const work = await unwrap<Profile>(rpc<Profile>("profile.create", { name: "Watch Work" }));
    await unwrap(rpc("profile.select", { id: work.id }));

    assert.deepEqual(await watches(), [], "another profile sees none of the watches");
    assert.deepEqual(await hooks(), [], "another profile sees none of the hooks");
    assert.equal((await rpc("watch.runs", { id: watch.id })).error?.code, "not_found");
    assert.equal((await rpc("watch.runNow", { id: watch.id })).error?.code, "not_found");
    assert.equal((await rpc("watch.delete", { id: watch.id })).error?.code, "not_found");
    assert.equal((await rpc("hook.runNow", { id: hook.id })).error?.code, "not_found");
    assert.equal((await rpc("hook.delete", { id: hook.id })).error?.code, "not_found");

    const other = await saveWatch({ name: "Work watch", condition: "Is the server busy?", action: "Say the server is busy.", intervalMinutes: 1 });
    assert.deepEqual((await watches()).map((item) => item.name), ["Work watch"], "the new profile has its own watch");

    const otherHook = await saveHook({ name: "Work hook", event: "task.completed", prompt: "MARK_WORK_HOOK: note it." });
    const workBot = await bot("Work runner");
    const task = await unwrap<TaskInfo>(rpc<TaskInfo>("task.create", { botId: workBot.id, prompt: "MARK_WORK: a work profile task" }));
    await until(async () => (await unwrap<TaskInfo[]>(rpc<TaskInfo[]>("task.list", {}))).some((item) => item.id === task.id && item.status !== "running"), "the task to finish");
    await wait(300);
    assert.equal((await hookOf(otherHook.id))?.fireCount, 1, "the task ran the hook of its own profile");
    assert.deepEqual((await hooks()).map((item) => item.name), ["Work hook"], "the other profile's hook is not even listed here");

    await unwrap(rpc("profile.select", { id: PERSONAL_PROFILE }));
    assert.equal((await hookOf(hook.id))?.fireCount, 0, "the personal profile's hook stayed out of the work task");
    assert.equal((await watchOf(watch.id))?.firedCount, 0, "a work profile task never ran the personal watch");
    assert.notEqual(other.id, watch.id);

    // A watch or a hook cannot be armed with a bot that belongs to another profile.
    assert.equal((await rpc("watch.save", { name: "Borrowed watch", condition: "Is it raining?", action: "Say so.", intervalMinutes: 1, botId: workBot.id })).error?.code, "invalid_params");
    assert.equal((await rpc("hook.save", { name: "Borrowed hook", event: "task.completed", prompt: "note it.", botId: workBot.id })).error?.code, "invalid_params");
    assert.equal((await rpc("bot.delete", { id: workBot.id })).error?.code, "not_found", "a bot of another profile is not this one's to delete");
    assert.equal((await rpc("bot.save", { id: workBot.id, name: "Renamed from elsewhere", instructions: "Work." })).error?.code, "not_found", "a bot of another profile is not this one's to edit");

    const own = await bot("Own runner");
    const withBot = await saveWatch({ name: "Watch with its own bot", condition: "Is it raining?", action: "Say so.", intervalMinutes: 1, botId: own.id });
    assert.equal(withBot.botId, own.id, "a watch of this profile still runs as this profile's bot");
  });

  after(async () => {
    await app?.close();
    model?.closeAllConnections();
    await new Promise<void>((resolve) => model?.close(() => resolve()));
    shop?.closeAllConnections();
    await new Promise<void>((resolve) => shop?.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  });
});

type FastifyApp = Awaited<ReturnType<typeof buildApp>>;
