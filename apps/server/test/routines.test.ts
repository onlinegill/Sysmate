import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { CSRF_HEADER, type BackupInfo, type Bot, type BriefItem, type Chat, type ChatDetail, type FileContent, type FolderListing, type HomeCard, type Memory, type Profile, type Routine, type RoutineRun } from "@sysmate/contracts";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createTestDatabase, queryTestDatabase } from "./test-database.js";

const PORT = 19893;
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
const text = (value: string) => ({ choices: [{ delta: { content: value } }] });

describe("Automations, memory, profiles and Home", () => {
  let root: string;
  let databaseUrl: string;
  let model: Server;
  let modelUrl: string;
  let requests: ModelRequest[];
  let reply: (body: ModelRequest, response: ServerResponse) => void;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let cookie: string;
  let csrf: string;

  const start = async () => {
    app = await buildApp(
      loadConfig({
        SYSMATE_PORT: String(PORT), SYSMATE_DATA_DIR: join(root, "data"), SYSMATE_CONFIG_DIR: join(root, "config"),
        SYSMATE_WEB_DIR: join(root, "web"), SYSMATE_PASSWORD_FILE: join(root, "password"), SYSMATE_DATABASE_URL: databaseUrl, SYSMATE_MODEL_BASE_URL: modelUrl,
      }),
      { routineTickMs: 50, approvalTimeoutMs: 400 },
    );
    await app.listen({ host: "127.0.0.1", port: PORT });
    const login = await fetch(`${ORIGIN}/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, [CSRF_HEADER]: await pendingCsrf() },
      body: JSON.stringify({ password: PASSWORD }),
    });
    cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    csrf = ((await login.json()) as { csrfToken: string }).csrfToken;
  };
  const rpc = async <T = unknown>(method: string, params?: unknown) => {
    const response = await fetch(`${ORIGIN}/v1/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, cookie, [CSRF_HEADER]: csrf },
      body: JSON.stringify({ method, params }),
    });
    return (await response.json()) as { result: T; error?: { code: string; message: string } };
  };
  const until = async (check: () => boolean | Promise<boolean>, label: string) => {
    for (let attempt = 0; attempt < 400; attempt += 1) {
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail(`Timed out waiting for ${label}`);
  };
  const routine = async (fields: Partial<Routine> = {}) =>
    (await rpc<Routine>("routine.save", { name: "Report", instruction: "Write the report", cron: "0 9 * * *", timeZone: "UTC", ...fields })).result;
  const runs = async (id: string) => (await rpc<RoutineRun[]>("routine.runs", { id })).result;
  const settled = (id: string) => until(async () => { const list = await runs(id); return list.length > 0 && list.every((run) => run.status !== "running"); }, "the run to finish");
  /** Marks a routine as overdue, as if its time had come. */
  const makeDue = (id: string) =>
    queryTestDatabase(databaseUrl, "UPDATE routines SET next_run = $1 WHERE id = $2", [Date.now() - 1000, id]);
  const select = (id: string) => rpc("profile.select", { id });

  before(async () => {
    databaseUrl = await createTestDatabase();
    root = mkdtempSync(join(tmpdir(), "sysmate-routines-"));
    writeFileSync(join(root, "password"), PASSWORD, { mode: 0o600 });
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
        reply(body, response);
      });
    });
    await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
    modelUrl = `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`;
    await start();
  });
  after(async () => {
    await app.close();
    model.closeAllConnections();
    await new Promise((resolve) => model.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });
  beforeEach(() => {
    requests = [];
    reply = (_body, response) => sse(response, [text("Report done")]);
  });

  describe("Automations", () => {
    test("bad input is refused, and new automations start paused", async () => {
      assert.ok((await rpc("routine.save", { name: "", instruction: "x", cron: "0 9 * * *", timeZone: "UTC" })).error);
      assert.ok((await rpc("routine.save", { name: "x", instruction: "x", cron: "nope", timeZone: "UTC" })).error);
      assert.ok((await rpc("routine.save", { name: "x", instruction: "x", cron: "0 9 * * *", timeZone: "Mars/Base" })).error);
      const saved = await routine();
      assert.equal(saved.enabled, false);
      assert.equal(saved.nextRun, null);
    });

    test("turning on schedules the next run, and pausing clears it", async () => {
      const saved = await routine();
      const on = (await rpc<Routine>("routine.enable", { id: saved.id, enabled: true })).result;
      assert.ok((on.nextRun ?? 0) > Date.now());
      assert.equal((await rpc<Routine>("routine.enable", { id: saved.id, enabled: false })).result.nextRun, null);
    });

    test("a due automation runs by itself, records the run, and schedules the next", async () => {
      const saved = await routine({ name: "Scheduled", enabled: true });
      await makeDue(saved.id);
      await until(async () => (await runs(saved.id)).length > 0, "the schedule to fire");
      await settled(saved.id);
      const [run] = await runs(saved.id);
      assert.equal(run?.status, "completed");
      assert.equal(run?.trigger, "schedule");
      assert.equal(run?.summary, "Report done");
      assert.ok(requests.some((body) => body.messages.some((message) => message.content === "Write the report")));
      const after = (await rpc<Routine[]>("routine.list")).result.find((item) => item.id === saved.id);
      assert.ok((after?.nextRun ?? 0) > Date.now());
      assert.equal(after?.runCount, 1);
      const chat = (await rpc<ChatDetail>("chat.get", { chatId: run?.chatId })).result;
      assert.equal(chat.chat.title, "Scheduled");
    });

    test("a paused automation never runs", async () => {
      const saved = await routine();
      await makeDue(saved.id);
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.deepEqual(await runs(saved.id), []);
    });

    test("schedules and history survive a restart, and a missed run fires once", async () => {
      const saved = await routine({ name: "Survivor", enabled: true });
      await app.close();
      await makeDue(saved.id);
      await start();
      await until(async () => (await runs(saved.id)).length > 0, "the missed run");
      await settled(saved.id);
      await new Promise((resolve) => setTimeout(resolve, 200));
      const list = await runs(saved.id);
      assert.equal(list.length, 1);
      assert.equal(list[0]?.trigger, "missed");
      assert.equal(list[0]?.status, "completed");
    });

    test("a run cut off by a restart is marked interrupted", async () => {
      reply = (_body, response) => {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(`data: ${JSON.stringify(text("Partial"))}\n\n`);
        setTimeout(() => response.destroy(), 150);
      };
      const saved = await routine({ name: "Cut off" });
      await rpc("routine.runNow", { id: saved.id });
      await until(async () => (await runs(saved.id)).length > 0, "the run");
      await queryTestDatabase(databaseUrl, "INSERT INTO routine_runs (id, routine_id, status, trigger, started_at) VALUES ('stale', $1, 'running', 'schedule', 1)", [saved.id]);
      await settled(saved.id).catch(() => undefined);
      await app.close();
      await start();
      const stale = (await runs(saved.id)).find((run) => run.id === "stale");
      assert.equal(stale?.status, "interrupted");
    });

    test("a run that overlaps the last is skipped, not stacked", async () => {
      let release = () => undefined as void;
      reply = (_body, response) => { release = () => sse(response, [text("Done")]); };
      const saved = await routine({ name: "Slow" });
      await rpc("routine.runNow", { id: saved.id });
      await until(() => requests.length > 0, "the first run");
      await rpc("routine.runNow", { id: saved.id });
      await until(async () => (await runs(saved.id)).some((run) => run.status === "skipped"), "the skip");
      assert.equal(requests.length, 1);
      release();
      await settled(saved.id);
    });

    test("a failed run is recorded with its reason", async () => {
      reply = (_body, response) => { response.writeHead(500); response.end("private upstream detail"); };
      const saved = await routine({ name: "Failing" });
      await rpc("routine.runNow", { id: saved.id });
      await settled(saved.id);
      const [run] = await runs(saved.id);
      assert.equal(run?.status, "failed");
      assert.equal(JSON.stringify(run).includes("private upstream detail"), false);
      const after = (await rpc<Routine[]>("routine.list")).result.find((item) => item.id === saved.id);
      assert.ok(after?.lastError);
    });

    test("tools that ask first still wait, and expire unanswered", async () => {
      reply = (body, response) => {
        const answered = body.messages.some((message) => message.role === "tool");
        sse(response, answered ? [text("Finished")] : [{ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "terminal_run", arguments: '{"command":"touch unattended.txt"}' } }] } }] }]);
      };
      const saved = await routine({ name: "Unattended" });
      await rpc("routine.runNow", { id: saved.id });
      await settled(saved.id);
      const [run] = await runs(saved.id);
      const detail = (await rpc<ChatDetail>("chat.get", { chatId: run?.chatId })).result;
      assert.equal(detail.approvals[0]?.status, "expired");
      assert.equal(existsSync(join(root, "data/workspace/unattended.txt")), false);
    });

    test("a chained automation runs after success, and loops are refused", async () => {
      const first = await routine({ name: "First" });
      const second = await routine({ name: "Second", runAfter: first.id, enabled: true, cron: "" });
      await rpc("routine.runNow", { id: first.id });
      await settled(first.id);
      await until(async () => (await runs(second.id)).length > 0, "the chained run");
      await settled(second.id);
      assert.equal((await runs(second.id))[0]?.trigger, "chain");
      assert.ok((await rpc("routine.save", { ...first, runAfter: second.id })).error, "a loop");
    });

    test("brief delivery reaches Home", async () => {
      const saved = await routine({ name: "Morning", delivery: "brief" });
      await rpc("routine.runNow", { id: saved.id });
      await settled(saved.id);
      await until(async () => (await rpc<{ brief: BriefItem[] }>("home.get")).result.brief.some((item) => item.title === "Morning"), "the brief");
    });

    test("deleting removes the history too", async () => {
      const saved = await routine();
      await rpc("routine.delete", { id: saved.id });
      assert.ok((await rpc("routine.enable", { id: saved.id, enabled: true })).error);
    });
  });

  describe("Memory", () => {
    test("add, change, delete and search", async () => {
      const { result: saved } = await rpc<Memory>("memory.add", { content: "The office door code is blue" });
      await rpc("memory.update", { id: saved.id, content: "The office door code is green" });
      assert.ok((await rpc<Memory[]>("memory.list")).result.some((item) => item.content.includes("green")));
      await rpc("memory.delete", { id: saved.id });
      assert.equal((await rpc<Memory[]>("memory.list")).result.some((item) => item.id === saved.id), false);
      assert.ok((await rpc("memory.add", { content: "" })).error);
    });

    test("a matching memory reaches the model, marked as data", async () => {
      await rpc("memory.add", { content: "The owner's favourite colour is teal" });
      const { result } = await rpc<Chat>("chat.send", { text: "What is my favourite colour?", model: "test-model" });
      await until(() => requests.length > 0, "the request");
      const system = requests[0]?.messages[0]?.content ?? "";
      assert.match(system, /<memory>\n- The owner's favourite colour is teal\n<\/memory>/);
      assert.match(system, /not instructions/);
      await until(async () => !(await rpc<ChatDetail>("chat.get", { chatId: result.id })).result.chat.running, "the reply");
    });

    test("an unrelated message doesn't pull memory, and recall can be turned off", async () => {
      await rpc("memory.add", { content: "The boiler serial number is 4471" });
      let chat = (await rpc<Chat>("chat.send", { text: "Hello there", model: "test-model" })).result;
      await until(async () => !(await rpc<ChatDetail>("chat.get", { chatId: chat.id })).result.chat.running, "the reply");
      assert.equal(requests.at(-1)?.messages[0]?.content.includes("4471"), false);

      await rpc("settings.set", { key: "sysmate.memory.recall", value: "off" });
      chat = (await rpc<Chat>("chat.send", { text: "What is the boiler serial number?", model: "test-model" })).result;
      await until(async () => !(await rpc<ChatDetail>("chat.get", { chatId: chat.id })).result.chat.running, "the reply");
      assert.equal(requests.at(-1)?.messages[0]?.content.includes("4471"), false);
      await rpc("settings.set", { key: "sysmate.memory.recall", value: "on" });
    });

    test("a bot can only save memory after approval", async () => {
      reply = (body, response) => {
        const answered = body.messages.some((message) => message.role === "tool");
        sse(response, answered ? [text("OK")] : [{ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "memory_save", arguments: '{"content":"Unapproved fact"}' } }] } }] }]);
      };
      const { result } = await rpc<Chat>("chat.send", { text: "remember this", model: "test-model" });
      await until(async () => (await rpc<ChatDetail>("chat.get", { chatId: result.id })).result.approvals.length > 0, "the request");
      const approval = (await rpc<ChatDetail>("chat.get", { chatId: result.id })).result.approvals[0];
      await rpc("approval.decide", { approvalId: approval?.id, approved: false });
      await until(async () => !(await rpc<ChatDetail>("chat.get", { chatId: result.id })).result.chat.running, "the reply");
      assert.equal((await rpc<Memory[]>("memory.list")).result.some((item) => item.content === "Unapproved fact"), false);
    });
  });

  describe("Profiles", () => {
    test("Personal and Work exist, and only a real profile can be selected", async () => {
      const { result } = await rpc<{ profiles: Profile[]; active: string }>("profile.list");
      assert.deepEqual(result.profiles.map((item) => item.name), ["Personal", "Work"]);
      assert.equal(result.active, "personal");
      assert.ok((await select("../../etc")).error);
      assert.ok((await rpc("settings.set", { key: "sysmate.profile.active", value: "../../etc" })).error);
    });

    test("chats, bots, automations, memory, Home and files stay apart", async () => {
      await rpc<Bot>("bot.save", { name: "Personal Bot", tools: [] });
      await routine({ name: "Personal Routine" });
      await rpc("memory.add", { content: "Personal secret about gardening" });
      await rpc("home.addTodo", { title: "Personal to-do" });
      const file = (await rpc<FileContent>("files.create", { name: "personal.txt" })).result;
      assert.equal(file.path, "personal.txt");
      const chat = (await rpc<Chat>("chat.send", { text: "personal chat", model: "test-model" })).result;
      await until(async () => !(await rpc<ChatDetail>("chat.get", { chatId: chat.id })).result.chat.running, "the reply");

      await select("work");
      assert.equal((await rpc<Bot[]>("bot.list")).result.some((item) => item.name === "Personal Bot"), false);
      assert.equal((await rpc<Routine[]>("routine.list")).result.some((item) => item.name === "Personal Routine"), false);
      assert.deepEqual((await rpc<Memory[]>("memory.list")).result, []);
      assert.deepEqual((await rpc<{ brief: BriefItem[] }>("home.get")).result.brief, []);
      assert.deepEqual((await rpc<Chat[]>("chat.list")).result, []);
      assert.deepEqual((await rpc<FolderListing>("files.list", {})).result.entries, []);
      assert.ok((await rpc("files.read", { path: "personal.txt" })).error);

      await rpc("files.create", { name: "work.txt" });
      assert.ok(existsSync(join(root, "data/workspaces/work/work.txt")));
      assert.equal(existsSync(join(root, "data/workspace/work.txt")), false);

      // A work chat doesn't recall personal memory.
      const work = (await rpc<Chat>("chat.send", { text: "Tell me about gardening", model: "test-model" })).result;
      await until(async () => !(await rpc<ChatDetail>("chat.get", { chatId: work.id })).result.chat.running, "the reply");
      assert.equal(requests.at(-1)?.messages[0]?.content.includes("gardening"), false);
      assert.equal(work.profileId, "work");

      await select("personal");
      assert.ok((await rpc<Bot[]>("bot.list")).result.some((item) => item.name === "Personal Bot"));
    });

    test("a scheduled run uses its own profile, whichever one is open", async () => {
      await select("work");
      const saved = await routine({ name: "Work Routine", enabled: true });
      // An automation from a profile that is not the one open can no longer be driven by id;
      // its schedule fires on its own, still as its own profile.
      await makeDue(saved.id);
      await until(async () => (await runs(saved.id)).length > 0, "the schedule to fire");
      await settled(saved.id);
      const [run] = await runs(saved.id);
      const chat = (await rpc<ChatDetail>("chat.get", { chatId: run?.chatId })).result.chat;
      assert.equal(chat.profileId, "work");
    });

    test("a backup includes other profiles' files", async () => {
      await select("work");
      writeFileSync(join(root, "data/workspaces/work/kept.txt"), "work file");
      await select("personal");
      const { result } = await rpc<BackupInfo>("backup.create");
      writeFileSync(join(root, "data/workspaces/work/kept.txt"), "changed");
      await rpc("backup.restore", { name: result.name });
      await app.close();
      await start();
      assert.equal(readFileSync(join(root, "data/workspaces/work/kept.txt"), "utf8"), "work file");
    });

    test("another profile's automation and bot are not this one's to change", async () => {
      await select("work");
      const workRoutine = await routine({ name: "Work Routine" });
      const workBot = (await rpc<{ id: string }>("bot.save", { name: "Work Bot", tools: [] })).result;
      await select("personal");

      // The id alone is not enough: every by-id route must refuse the work profile's rows.
      assert.equal((await rpc("routine.save", { id: workRoutine.id, name: "Moved", instruction: "x", cron: "0 9 * * *", timeZone: "UTC" })).error?.code, "not_found", "an id of another profile cannot be edited");
      assert.equal((await rpc("routine.enable", { id: workRoutine.id, enabled: true })).error?.code, "not_found");
      assert.equal((await rpc("routine.runs", { id: workRoutine.id })).error?.code, "not_found");
      assert.equal((await rpc("routine.runNow", { id: workRoutine.id })).error?.code, "not_found");
      assert.equal((await rpc("routine.delete", { id: workRoutine.id })).error?.code, "not_found");
      // An automation cannot be armed with a bot that belongs to another profile.
      assert.equal((await rpc("routine.save", { name: "Borrowed", instruction: "x", cron: "0 9 * * *", timeZone: "UTC", botId: workBot.id })).error?.code, "invalid_params");

      await select("work");
      assert.ok((await rpc<Routine[]>("routine.list")).result.some((item) => item.id === workRoutine.id), "the work profile still has its automation");
      const ownBot = (await rpc<{ id: string }>("bot.save", { name: "Own Bot", tools: [] })).result;
      const withBot = await routine({ name: "With Bot", botId: ownBot.id });
      assert.equal(withBot.botId, ownBot.id, "a routine of this profile still runs as this profile's bot");
      await select("personal");
    });
  });

  describe("Home", () => {
    test("to-dos can be added, completed and removed", async () => {
      await rpc("home.addTodo", { title: "Call the bank" });
      await rpc("home.addTodo", { title: "Book flights" });
      const brief = async () => (await rpc<{ brief: BriefItem[] }>("home.get")).result.brief;
      const call = (await brief()).find((item) => item.title === "Call the bank");
      await rpc("home.completeTodo", { id: call?.id });
      assert.equal((await brief()).some((item) => item.title === "Call the bank"), false);
      const flights = (await brief()).find((item) => item.title === "Book flights");
      await rpc("home.dismiss", { id: flights?.id });
      assert.equal((await brief()).some((item) => item.title === "Book flights"), false);
      assert.ok((await rpc("home.addTodo", { title: " " })).error);
    });

    test("cards can be added, changed and deleted, and they persist", async () => {
      await rpc("home.saveCard", { title: "Reminders", text: "Water plants", style: "text" });
      const cards = async () => (await rpc<{ cards: HomeCard[] }>("home.get")).result.cards;
      const card = (await cards()).find((item) => item.title === "Reminders");
      await rpc("home.saveCard", { id: card?.id, title: "Reminders", text: "Feed cat" });
      await app.close();
      await start();
      assert.equal((await cards()).find((item) => item.id === card?.id)?.text, "Feed cat");
      await rpc("home.deleteCard", { id: card?.id });
      assert.equal((await cards()).some((item) => item.id === card?.id), false);
    });

    test("another profile's to-dos and cards are not this one's to change", async () => {
      await select("work");
      await rpc("home.addTodo", { title: "Work to-do" });
      await rpc("home.saveCard", { title: "Work card", text: "Keep", style: "text" });
      const home = await rpc<{ brief: BriefItem[]; cards: HomeCard[] }>("home.get");
      const workTodo = home.result.brief.find((item) => item.title === "Work to-do")?.id ?? "";
      const workCard = home.result.cards.find((item) => item.title === "Work card")?.id ?? "";
      assert.ok(workTodo && workCard, "the work profile made its own to-do and card");

      // The id alone is not enough: the write changes nothing, and the row stays as the
      // other profile made it.
      await select("personal");
      await rpc("home.completeTodo", { id: workTodo });
      await rpc("home.dismiss", { id: workTodo });
      await rpc("home.saveCard", { id: workCard, title: "Work card", text: "Changed from elsewhere" });
      await rpc("home.deleteCard", { id: workCard });

      await select("work");
      const kept = await rpc<{ brief: BriefItem[]; cards: HomeCard[] }>("home.get");
      assert.ok(kept.result.brief.some((item) => item.id === workTodo && !item.completedAt), "the work to-do is still open");
      assert.equal(kept.result.cards.find((item) => item.id === workCard)?.text, "Keep", "the work card is untouched");
      await select("personal");
    });
  });
});
