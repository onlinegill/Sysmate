import assert from "node:assert/strict";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { CSRF_HEADER, PERSONAL_PROFILE, type ChatDetail, type Memory, type Profile } from "@sysmate/contracts";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createTestDatabase } from "./test-database.js";

const PORT = 19903;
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

describe("Memory search", () => {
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
  const add = async (content: string) => unwrap<Memory>(rpc<Memory>("memory.add", { content }));
  const search = async (query: string, limit?: number) =>
    unwrap<Memory[]>(rpc<Memory[]>("memory.search", limit === undefined ? { query } : { query, limit }));
  const detail = async (id: string) => unwrap<ChatDetail>(rpc<ChatDetail>("chat.get", { chatId: id }));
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
    root = mkdtempSync(join(tmpdir(), "sysmate-memory-"));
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
    for (const item of await unwrap<Memory[]>(rpc<Memory[]>("memory.list"))) await rpc("memory.delete", { id: item.id });
    await rpc("profile.select", { id: PERSONAL_PROFILE });
  });

  test("a search ranks the memory that answers the query best first", async () => {
    await add("The garage door sensor battery is low");
    await add("The kettle needs descaling every spring");
    await add("Kettle: descale the kettle, then descale the kettle's filter");

    const found = await search("kettle descale");
    assert.deepEqual(found.map((item) => item.content), [
      "Kettle: descale the kettle, then descale the kettle's filter",
      "The kettle needs descaling every spring",
    ]);
    assert.equal(found.some((item) => item.content.includes("garage")), false);
  });

  test("memories that match equally rank by the one touched most recently", async () => {
    const older = await add("espresso beans from Colombia");
    await add("espresso beans from Ethiopia");
    assert.equal((await search("espresso beans"))[0]?.content, "espresso beans from Ethiopia");

    await rpc("memory.update", { id: older.id, content: "espresso beans from Colombia, roasted dark" });
    assert.equal((await search("espresso beans"))[0]?.content, "espresso beans from Colombia, roasted dark");
  });

  test("a limit caps the results and a query of short words finds nothing", async () => {
    await add("Monday standup is at nine");
    await add("Monday planning is at nine");
    await add("Monday retro is at nine");
    assert.equal((await search("monday nine")).length, 3);
    assert.equal((await search("monday nine", 2)).length, 2);
    assert.deepEqual(await search("a be"), []);
    assert.deepEqual(await search(""), []);
  });

  test("another profile's memories never show up in a search", async () => {
    await add("Personal kettle recipe for tea");
    const work = await unwrap<Profile>(rpc<Profile>("profile.create", { name: "Work" }));
    await rpc("profile.select", { id: work.id });
    await add("Work kettle budget for the office");

    const inWork = await search("kettle");
    assert.deepEqual(inWork.map((item) => item.content), ["Work kettle budget for the office"]);

    await rpc("profile.select", { id: PERSONAL_PROFILE });
    const inPersonal = await search("kettle");
    assert.deepEqual(inPersonal.map((item) => item.content), ["Personal kettle recipe for tea"]);

    await rpc("profile.select", { id: work.id });
    for (const item of await unwrap<Memory[]>(rpc<Memory[]>("memory.list"))) await rpc("memory.delete", { id: item.id });
    await rpc("profile.select", { id: PERSONAL_PROFILE });
  });

  test("a bot's memory_search only sees its own profile's memories", async () => {
    await add("Personal kettle recipe for tea");
    const work = await unwrap<Profile>(rpc<Profile>("profile.create", { name: "Kitchen" }));
    await rpc("profile.select", { id: work.id });
    await add("Work kettle budget for the office");
    const bot = await unwrap<{ id: string }>(rpc<{ id: string }>("bot.save", { name: "Butler", tools: ["memory_search"] }));

    script = (body, response) =>
      sse(response, body.messages.some((message) => message.role === "tool") ? [text("Done")] : [toolCall("memory_search", { query: "kettle" })]);
    const chatId = await talk({ botId: bot.id });
    await until(async () => !(await detail(chatId)).chat.running, "the reply");

    assert.match(toolResult(), /Work kettle budget/);
    assert.equal(toolResult().includes("Personal kettle recipe"), false);

    for (const item of await unwrap<Memory[]>(rpc<Memory[]>("memory.list"))) await rpc("memory.delete", { id: item.id });
    await rpc("bot.delete", { id: bot.id });
    await rpc("profile.select", { id: PERSONAL_PROFILE });
  });
});
