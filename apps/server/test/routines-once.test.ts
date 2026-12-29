import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { CSRF_HEADER, type ChatDetail, type Routine, type RoutineRun } from "@sysmate/contracts";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createTestDatabase, holdTestRow } from "./test-database.js";

const PORT = 19904;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const PASSWORD = "synthetic-test-password-0123456789";

const pendingCsrf = async (): Promise<string> => {
  const response = await fetch(`${ORIGIN}/v1/auth/bootstrap`, { headers: { origin: ORIGIN } });
  return (await response.json() as { csrfToken: string }).csrfToken;
};

type ModelRequest = { messages: { role: string; content: string }[] };

const sse = (response: ServerResponse, chunks: unknown[]) => {
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const chunk of chunks) response.write(`data: ${JSON.stringify(chunk)}\n\n`);
  response.end("data: [DONE]\n\n");
};
const text = (value: string) => ({ choices: [{ delta: { content: value } }] });

describe("One-time reminders", () => {
  let root: string;
  let databaseUrl: string;
  let model: Server;
  let modelUrl: string;
  let requests: ModelRequest[];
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

  const rpc = async <T = unknown>(method: string, params?: unknown) =>
    (await fetch(`${ORIGIN}/v1/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, cookie, [CSRF_HEADER]: csrf },
      body: JSON.stringify({ method, params }),
    })).json() as { result?: T; error?: { code: string; message: string } };

  /** Unwraps a successful call, and fails loudly with the server's message when it did not work. */
  const value = async <T>(method: string, params?: unknown): Promise<T> => {
    const response = await rpc<T>(method, params);
    assert.equal(response.error, undefined, `${method}: ${response.error?.message}`);
    assert.notEqual(response.result, undefined, `${method} returned no result`);
    return response.result as T;
  };
  const failure = async (method: string, params?: unknown) => {
    const response = await rpc(method, params);
    assert.notEqual(response.error, undefined, `${method} should have been refused`);
    return response.error as { code: string; message: string };
  };

  const until = async (check: () => boolean | Promise<boolean>, label: string) => {
    for (let attempt = 0; attempt < 400; attempt += 1) {
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail(`Timed out waiting for ${label}`);
  };
  const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  const reminder = async (fields: Partial<Routine> = {}) =>
    value<Routine>("routine.save", {
      name: "Take out the bins", instruction: "Remind me about the bins", timeZone: "UTC",
      scheduleKind: "once", runAt: new Date(Date.now() + 150).toISOString(), ...fields,
    });
  const runs = (id: string) => value<RoutineRun[]>("routine.runs", { id });
  const settled = (id: string) => until(async () => {
    const list = await runs(id);
    return list.length > 0 && list.every((run) => run.status !== "running");
  }, "the reminder to finish");

  before(async () => {
    databaseUrl = await createTestDatabase();
    root = mkdtempSync(join(tmpdir(), "sysmate-routines-once-"));
    writeFileSync(join(root, "password"), PASSWORD, { mode: 0o600 });
    model = createServer(async (request, response) => {
      if (request.url?.endsWith("/models")) {
        response.end(JSON.stringify({ data: [{ id: "test-model" }] }));
        return;
      }
      let raw = "";
      request.on("data", (chunk) => { raw += chunk; });
      request.on("end", () => {
        requests.push(JSON.parse(raw) as ModelRequest);
        sse(response, [text("Bins remembered")]);
      });
    });
    await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
    modelUrl = `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`;
    await start();
  });

  after(async () => {
    await app.close();
    model.closeAllConnections();
    await new Promise<void>((resolve) => model.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  });

  beforeEach(() => {
    requests = [];
  });

  test("a one-time reminder keeps the moment it was given", async () => {
    const runAt = Date.now() + 60_000;
    const saved = await reminder({ runAt });
    assert.equal(saved.scheduleKind, "once");
    assert.equal(saved.runAt, runAt);
    assert.equal(saved.cron, "");
    assert.equal(saved.enabled, false);
    assert.equal(saved.nextRun, null);

    const enabled = await value<Routine>("routine.enable", { id: saved.id, enabled: true });
    assert.equal(enabled.nextRun, runAt);
    assert.equal(enabled.scheduleKind, "once");

    await value("routine.delete", { id: saved.id });
  });

  test("it fires once, records the run, and switches itself off", async () => {
    const saved = await reminder();
    await value("routine.enable", { id: saved.id, enabled: true });

    await until(async () => (await runs(saved.id)).length > 0, "the reminder to fire");
    await settled(saved.id);

    const history = await runs(saved.id);
    assert.equal(history.length, 1);
    assert.equal(history[0]?.status, "completed");
    assert.equal(history[0]?.trigger, "schedule");
    assert.equal(history[0]?.summary, "Bins remembered");
    assert.ok(requests.some((body) => body.messages.some((message) => message.content === "Remind me about the bins")));

    const chat = await value<ChatDetail>("chat.get", { chatId: history[0]?.chatId });
    assert.equal(chat.chat.title, "Take out the bins");
    assert.equal(chat.chat.automated, true);
    // Someone typing without picking a bot is a conversation, never folded away as a run.
    const typed = await value<{ id: string }>("chat.send", { text: "Plan my morning", model: "test-model" });
    assert.equal((await value<ChatDetail>("chat.get", { chatId: typed.id })).chat.automated, false);

    const after = (await value<Routine[]>("routine.list")).find((item) => item.id === saved.id);
    assert.equal(after?.enabled, false, "a fired reminder must disable itself");
    assert.equal(after?.nextRun, null);
    assert.equal(after?.runCount, 1);
  });

  test("a fired reminder does not fire again", async () => {
    const saved = await reminder();
    await value("routine.enable", { id: saved.id, enabled: true });
    await until(async () => (await runs(saved.id)).length > 0, "the reminder to fire");
    await settled(saved.id);

    // Several more ticks pass; the reminder is off, so nothing else happens.
    await wait(400);

    assert.equal((await runs(saved.id)).length, 1);
    assert.ok(requests.length <= 2, `the model was asked ${requests.length} times for one reminder`);
    const after = (await value<Routine[]>("routine.list")).find((item) => item.id === saved.id);
    assert.equal(after?.enabled, false);
    assert.equal(after?.runCount, 1);
  });

  test("passes that overlap on a slow database fire a reminder once", async () => {
    const saved = await reminder();
    await value("routine.enable", { id: saved.id, enabled: true });
    // Holding the row makes every pass read it as due and then wait to move it on.
    await holdTestRow(databaseUrl, "routines", saved.id, 600);
    await until(async () => (await runs(saved.id)).length > 0, "the reminder to fire");
    await settled(saved.id);
    await wait(400);
    assert.equal((await runs(saved.id)).length, 1);
  });

  test("a reminder set for later waits for its moment", async () => {
    const runAt = Date.now() + 120_000;
    const saved = await reminder({ runAt });
    await value("routine.enable", { id: saved.id, enabled: true });
    await wait(300);

    assert.equal((await runs(saved.id)).length, 0);
    assert.equal(requests.length, 0);
    const waiting = (await value<Routine[]>("routine.list")).find((item) => item.id === saved.id);
    assert.equal(waiting?.enabled, true);
    assert.equal(waiting?.nextRun, runAt);

    await value("routine.delete", { id: saved.id });
  });

  test("a reminder without a usable moment is refused", async () => {
    const missing = await failure("routine.save", { name: "x", instruction: "x", timeZone: "UTC", scheduleKind: "once" });
    assert.equal(missing.code, "invalid_params");
    const garbage = await failure("routine.save", { name: "x", instruction: "x", timeZone: "UTC", scheduleKind: "once", runAt: "next Tuesday-ish" });
    assert.equal(garbage.code, "invalid_params");
  });

  test("a reminder can be edited to a new moment", async () => {
    const saved = await reminder({ runAt: Date.now() + 90_000 });
    await value("routine.enable", { id: saved.id, enabled: true });
    const moved = await value<Routine>("routine.save", { id: saved.id, name: saved.name, instruction: saved.instruction, timeZone: "UTC", scheduleKind: "once", runAt: Date.now() + 180_000, enabled: true });
    assert.equal(moved.scheduleKind, "once");
    assert.equal(moved.enabled, true);
    assert.equal(moved.runAt, moved.nextRun);
    assert.ok((moved.runAt ?? 0) > Date.now() + 100_000);
    await wait(200);
    assert.equal((await runs(saved.id)).length, 0);
    await value("routine.delete", { id: saved.id });
  });
});
