import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import { CSRF_HEADER, type Approval, type ChatDetail, type ServerEvent } from "@sysmate/contracts";
import WebSocket from "ws";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createTestDatabase, resetTestDatabase } from "./test-database.js";

const PORT = 19899;
const ORIGIN = `http://127.0.0.1:${PORT}`;
/** Sign-in needs the token Sysmate hands out before a session exists. */
const pendingCsrf = async (): Promise<string> => {
  const response = await fetch(`${ORIGIN}/v1/auth/bootstrap`, { headers: { origin: ORIGIN } });
  return (await response.json() as { csrfToken: string }).csrfToken;
};
const PASSWORD = "synthetic-test-password-0123456789";
const SECRET_FAILURE = "upstream-private-detail";

type Script = (body: ModelRequest, response: ServerResponse) => void;
type ModelRequest = { messages: { role: string; content: string }[]; tools?: Array<{ function: { name: string } }> };

const sse = (response: ServerResponse, chunks: unknown[]) => {
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const chunk of chunks) response.write(`data: ${JSON.stringify(chunk)}\n\n`);
  response.end("data: [DONE]\n\n");
};
const text = (value: string) => ({ choices: [{ delta: { content: value } }] });
const toolCall = (name: string, args: object) => ({
  choices: [{
    delta: { tool_calls: [{ index: 0, id: "call_1", function: { name, arguments: JSON.stringify(args) } }] },
  }],
});
const usage = { choices: [], usage: { prompt_tokens: 11, completion_tokens: 7 } };

describe("Chat", () => {
  let root: string;
  let databaseUrl: string;
  let model: Server;
  let modelUrl: string;
  let script: Script;
  let requests: ModelRequest[];
  let app: Awaited<ReturnType<typeof buildApp>>;
  let cookie: string;
  let csrf: string;
  const sockets: WebSocket[] = [];

  const environment = () => ({
    SYSMATE_PORT: String(PORT),
    SYSMATE_DATA_DIR: join(root, "data"),
    SYSMATE_CONFIG_DIR: join(root, "config"),
    SYSMATE_WEB_DIR: join(root, "web"),
    SYSMATE_PASSWORD_FILE: join(root, "password"),
        SYSMATE_DATABASE_URL: databaseUrl,
    SYSMATE_MODEL_BASE_URL: modelUrl,
  });

  const start = async (options: { approvalTimeoutMs?: number } = {}) => {
    app = await buildApp(loadConfig(environment()), options);
    await app.listen({ host: "127.0.0.1", port: PORT });
  };

  const signIn = async () => {
    const response = await fetch(`${ORIGIN}/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, [CSRF_HEADER]: await pendingCsrf() },
      body: JSON.stringify({ password: PASSWORD }),
    });
    cookie = (response.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    csrf = ((await response.json()) as { csrfToken: string }).csrfToken;
  };

  const rpc = async <T = unknown>(method: string, params?: unknown) => {
    const response = await fetch(`${ORIGIN}/v1/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, cookie, [CSRF_HEADER]: csrf },
      body: JSON.stringify({ method, params }),
    });
    return (await response.json()) as { result: T; error?: { code: string; message: string } };
  };

  const connect = async (headers: Record<string, string> = { origin: ORIGIN, cookie }) => {
    const socket = new WebSocket(`ws://127.0.0.1:${PORT}/v1/events`, { headers });
    sockets.push(socket);
    const events: ServerEvent[] = [];
    socket.on("message", (data) => events.push(JSON.parse(String(data)) as ServerEvent));
    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", reject);
      socket.once("unexpected-response", (_request, response) => reject(new Error(String(response.statusCode))));
    });
    return { socket, events };
  };

  const until = async (check: () => boolean | Promise<boolean>, label: string) => {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail(`Timed out waiting for ${label}`);
  };

  const detail = async (chatId: string) => (await rpc<ChatDetail>("chat.get", { chatId })).result;
  const finished = (chatId: string) =>
    until(async () => !(await detail(chatId)).chat.running, "the reply to finish");
  const pendingApproval = async (chatId: string) => {
    let approval: Approval | undefined;
    await until(async () => {
      approval = (await detail(chatId)).approvals.find((item) => item.status === "pending");
      return Boolean(approval);
    }, "an approval");
    return approval as Approval;
  };
  const send = async (message = "hello", chatId?: string) =>
    (await rpc<{ id: string }>("chat.send", { text: message, chatId, model: "test-model" })).result.id;
  const noteFiles = () => {
    const folder = join(root, "data/workspace/notes");
    return existsSync(folder) ? readdirSync(folder) : [];
  };

  before(async () => {
    databaseUrl = await createTestDatabase();
    root = mkdtempSync(join(tmpdir(), "sysmate-chat-"));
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
        script(body, response);
      });
    });
    await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
    modelUrl = `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`;
  });
  after(async () => {
    model.closeAllConnections();
    await new Promise((resolve) => model.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });

  beforeEach(async () => {
    requests = [];
    script = (_body, response) => sse(response, [text("Hello "), text("there"), usage]);
    rmSync(join(root, "data"), { recursive: true, force: true });
    await resetTestDatabase(databaseUrl);
    await start();
    await signIn();
  });
  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.terminate();
    await app.close();
  });

  test("streams a reply over the socket and stores it with time and tokens", async () => {
    const { events } = await connect();
    const chatId = await send("Plan my week");
    await finished(chatId);

    const deltas = events.flatMap((event) => (event.type === "message.delta" ? [event.text] : []));
    assert.deepEqual(deltas, ["Hello ", "there"]);

    const { chat, messages } = await detail(chatId);
    assert.equal(chat.title, "Plan my week");
    assert.equal(messages[0]?.content, "Plan my week");
    assert.equal(messages[1]?.content, "Hello there");
    assert.equal(messages[1]?.status, "complete");
    assert.equal(messages[1]?.inputTokens, 11);
    assert.equal(messages[1]?.outputTokens, 7);
    assert.ok((messages[1]?.durationMs ?? -1) >= 0);
  });

  test("a chat and its context survive a restart", async () => {
    const chatId = await send("Remember the word cobalt");
    await finished(chatId);
    await app.close();
    await start();

    assert.equal((await detail(chatId)).messages[1]?.content, "Hello there");
    await finished(await send("What was the word?", chatId));
    const contents = requests.at(-1)?.messages.map((message) => message.content);
    assert.ok(contents?.includes("Remember the word cobalt"));
    assert.ok(contents?.includes("Hello there"));
  });

  test("a reply cut off by a restart is marked interrupted and left out of context", async () => {
    script = (_body, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify(text("Half a"))}\n\n`);
    };
    const chatId = await send();
    await until(async () => (await detail(chatId)).messages.length === 2, "the reply to start");
    await app.close();
    await start();

    assert.notEqual((await detail(chatId)).messages[1]?.status, "streaming");
    script = (_body, response) => sse(response, [text("Done")]);
    await finished(await send("Again", chatId));
    assert.equal(requests.at(-1)?.messages.some((message) => message.content === "Half a"), false);
  });

  test("stop ends a reply and keeps what arrived", async () => {
    script = (_body, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify(text("Partial"))}\n\n`);
    };
    const { events } = await connect();
    const chatId = await send();
    await until(() => events.some((event) => event.type === "message.delta"), "the first words");
    await rpc("chat.stop", { chatId });
    await finished(chatId);
    const reply = (await detail(chatId)).messages[1];
    assert.equal(reply?.status, "stopped");
    assert.equal(reply?.content, "Partial");
  });

  test("web_search reads the owner's search box and returns its results", async () => {
    let searchUrl = "";
    const search = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        results: [
          { title: "Cobalt Alloys Co", url: "https://example.com/cobalt", content: "Cobalt grades for tools and batteries." },
          { title: "Another result", url: "https://example.com/other", content: "Something else entirely." },
        ],
      }));
    });
    await new Promise<void>((resolve) => search.listen(0, "127.0.0.1", resolve));
    searchUrl = `http://127.0.0.1:${(search.address() as AddressInfo).port}`;
    try {
      await rpc("settings.set", { key: "sysmate.search.url", value: searchUrl });
      script = (body, response) => {
        const answered = body.messages.some((message) => message.role === "tool");
        sse(response, answered ? [text("Done.")] : [toolCall("web_search", { query: "cobalt alloys" })]);
      };
      const chatId = await send();
      await finished(chatId);
      const seen = (await detail(chatId)).messages.filter((message) => message.role === "tool").map((message) => message.content).join("\n");
      assert.match(seen, /Cobalt Alloys Co/);
      assert.match(seen, /cobalt grades for tools and batteries/i);
    } finally {
      search.closeAllConnections();
      await new Promise((resolve) => search.close(resolve));
    }
  });

  test("web_search without a search box says so instead of failing", async () => {
    script = (body, response) => {
      const answered = body.messages.some((message) => message.role === "tool");
      sse(response, answered ? [text("Done.")] : [toolCall("web_search", { query: "cobalt alloys" })]);
    };
    const chatId = await send();
    await finished(chatId);
    const seen = (await detail(chatId)).messages.filter((message) => message.role === "tool").map((message) => message.content).join("\n");
    assert.match(seen, /not set up/i);
  });

  test("a second message joins the reply in progress instead of being refused", async () => {
    let held: ServerResponse | undefined;
    script = (_body, response) => {
      if (held === undefined) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(`data: ${JSON.stringify(text("Thinking"))}\n\n`);
        held = response; // the first turn stays open, so the reply is still running
        return;
      }
      sse(response, [text("Done"), usage]);
    };
    const chatId = await send();
    await until(() => held !== undefined, "the first turn to start");
    const second = await rpc<{ running: boolean }>("chat.send", { text: "More", chatId, model: "test-model" });
    assert.equal(second.error, undefined);
    assert.equal(second.result.running, true, "the reply keeps going");
    assert.ok((await detail(chatId)).messages.some((message) => message.role === "user" && message.content === "More"));
    // Let the first turn finish: the run must answer the follow-up before it ends.
    (held as ServerResponse).end("data: [DONE]\n\n");
    await finished(chatId);
    const messages = (await detail(chatId)).messages;
    assert.equal(messages.filter((message) => message.role === "assistant").length, 2, "the follow-up was answered before the run ended");
    assert.ok(requests[1]?.messages.some((message) => message.content === "More"), "the next turn saw the follow-up");
  });

  test("model failures are shown plainly without leaking upstream detail", async () => {
    script = (_body, response) => {
      response.writeHead(500);
      response.end(SECRET_FAILURE);
    };
    const chatId = await send();
    await finished(chatId);
    const reply = (await detail(chatId)).messages[1];
    assert.equal(reply?.status, "error");
    assert.match(reply?.error ?? "", /model server/);
    assert.equal(JSON.stringify(await detail(chatId)).includes(SECRET_FAILURE), false);
  });

  test("the model list comes from the model server", async () => {
    const models = await rpc<{ models: string[] }>("model.list");
    assert.deepEqual(models.result.models, ["test-model"]);
  });

  test("the inbox allowlist covers every IMAP tool, including folder reads", async () => {
    const emailTools = ["email_inbox", "email_read", "email_folder", "email_read_folder", "email_send"];
    const makeMailBot = async (name: string) =>
      (await rpc<{ id: string }>("bot.save", { name, instructions: "Work with mail only when asked.", tools: [...emailTools, "time_now"] })).result.id;
    const deniedBot = await makeMailBot("Denied mail bot");
    const allowedBot = await makeMailBot("Allowed mail bot");
    const saved = await rpc("imap.save", {
      host: "imap.example.com", port: 993, username: "owner@example.com", password: "synthetic-mail-password", allowedBots: [allowedBot],
    });
    assert.equal(saved.error, undefined);

    const deniedChat = (await rpc<{ id: string }>("chat.send", { text: "Check mail", model: "test-model", botId: deniedBot })).result.id;
    await finished(deniedChat);
    const deniedNames = requests.at(-1)?.tools?.map((tool) => tool.function.name) ?? [];
    assert.ok(deniedNames.includes("time_now"));
    for (const name of emailTools) assert.equal(deniedNames.includes(name), false, name);

    const allowedChat = (await rpc<{ id: string }>("chat.send", { text: "Check mail", model: "test-model", botId: allowedBot })).result.id;
    await finished(allowedChat);
    const allowedNames = requests.at(-1)?.tools?.map((tool) => tool.function.name) ?? [];
    for (const name of emailTools) assert.equal(allowedNames.includes(name), true, name);
    await rpc("imap.disconnect");
  });

  test("search finds chats by message text, newest first, with a snippet", async () => {
    const first = await send("Tell me about the cobalt plan");
    await finished(first);
    const second = await send("Cobalt again, with links, please");
    await finished(second);

    const hits = (await rpc<{ chatId: string; title: string; snippet: string }[]>("chat.search", { query: "cobalt" })).result;
    assert.equal(hits.length, 2, "both conversations match");
    assert.equal(hits[0]?.chatId, second, "newest match first");
    assert.ok(hits[0]?.snippet.length > 0, "a snippet travels with the hit");

    // Case is ignored, and SQL wildcards in the needle are literals, not patterns.
    assert.equal((await rpc<unknown[]>("chat.search", { query: "COBALT" })).result.length, 2);
    assert.equal((await rpc<unknown[]>("chat.search", { query: "%" })).result.length, 0);
    assert.equal((await rpc<unknown[]>("chat.search", { query: "x" })).result.length, 0, "too short to search");
    assert.equal((await rpc<unknown[]>("chat.search", { query: "cobalt-free-term" })).result.length, 0);
  });

  describe("approvals", () => {
    const askForNote = (args: object = { title: "Milk", text: "Buy milk" }) => {
      script = (body, response) => {
        const answered = body.messages.some((message) => message.role === "tool");
        sse(response, answered ? [text("Finished")] : [toolCall("create_note", args)]);
      };
    };

    test("nothing happens until the owner approves", async () => {
      askForNote();
      const chatId = await send("Save a note");
      const approval = await pendingApproval(chatId);
      assert.deepEqual(noteFiles(), []);
      assert.match(approval.detail, /Buy milk/);

      await rpc("approval.decide", { approvalId: approval.id, approved: true });
      await finished(chatId);
      assert.deepEqual(noteFiles(), ["milk.md"]);
      assert.equal(readFileSync(join(root, "data/workspace/notes/milk.md"), "utf8"), "Buy milk");
      assert.equal((await detail(chatId)).messages.at(-1)?.content, "Finished");
    });

    test("a denied tool never runs and the model is told", async () => {
      askForNote();
      const chatId = await send();
      const approval = await pendingApproval(chatId);
      await rpc("approval.decide", { approvalId: approval.id, approved: false });
      await finished(chatId);
      assert.deepEqual(noteFiles(), []);
      assert.equal((await detail(chatId)).approvals[0]?.status, "denied");
      const toolMessage = requests.at(-1)?.messages.find((message) => message.role === "tool");
      assert.match(toolMessage?.content ?? "", /did not approve/);
    });

    test("a decision cannot be made twice", async () => {
      askForNote();
      const chatId = await send();
      const approval = await pendingApproval(chatId);
      await rpc("approval.decide", { approvalId: approval.id, approved: false });
      await finished(chatId);
      const again = await rpc("approval.decide", { approvalId: approval.id, approved: true });
      assert.equal(again.error?.code, "not_found");
      assert.deepEqual(noteFiles(), []);
    });

    test("an unanswered request expires as a denial", async () => {
      await app.close();
      await start({ approvalTimeoutMs: 30 });
      askForNote();
      const chatId = await send();
      await finished(chatId);
      assert.equal((await detail(chatId)).approvals[0]?.status, "expired");
      assert.deepEqual(noteFiles(), []);
    });

    test("a restart expires pending requests, so they cannot run later", async () => {
      askForNote();
      const chatId = await send();
      const approval = await pendingApproval(chatId);
      await app.close();
      await start();
      assert.equal((await detail(chatId)).approvals[0]?.status, "expired");
      const late = await rpc("approval.decide", { approvalId: approval.id, approved: true });
      assert.equal(late.error?.code, "not_found");
      assert.deepEqual(noteFiles(), []);
    });

    test("deleting a chat with a waiting request is safe", async () => {
      askForNote();
      const chatId = await send();
      await pendingApproval(chatId);
      await rpc("chat.delete", { chatId });
      assert.equal((await rpc("chat.get", { chatId })).error?.code, "not_found");
      assert.deepEqual(noteFiles(), []);
    });

    test("renaming a chat updates its title", async () => {
      const chatId = await send();
      const renamed = await rpc("chat.rename", { chatId, title: "Renamed Title" });
      assert.equal(renamed.error, undefined);
      const chat = await detail(chatId);
      assert.equal(chat.chat.title, "Renamed Title");
    });

    test("a hostile title cannot leave the notes folder", async () => {
      askForNote({ title: "../../../../escape", text: "x" });
      const chatId = await send();
      const approval = await pendingApproval(chatId);
      await rpc("approval.decide", { approvalId: approval.id, approved: true });
      await finished(chatId);
      assert.deepEqual(noteFiles(), ["escape.md"]);
      assert.equal(existsSync(join(root, "escape.md")), false);
    });

    test("an existing note is never replaced", async () => {
      for (const text of ["First", "Second"]) {
        askForNote({ title: "Same", text });
        const chatId = await send();
        const approval = await pendingApproval(chatId);
        await rpc("approval.decide", { approvalId: approval.id, approved: true });
        await finished(chatId);
      }
      assert.equal(readFileSync(join(root, "data/workspace/notes/same.md"), "utf8"), "First");
    });

    test("an unknown tool or bad input is refused without a request", async () => {
      script = (body, response) => {
        const answered = body.messages.some((message) => message.role === "tool");
        sse(response, answered ? [text("OK")] : [toolCall("run_shell", { command: "rm -rf /" })]);
      };
      const chatId = await send();
      await finished(chatId);
      assert.deepEqual((await detail(chatId)).approvals, []);
    });

    test("tool output reaches the model marked as untrusted", async () => {
      askForNote();
      const chatId = await send();
      const approval = await pendingApproval(chatId);
      await rpc("approval.decide", { approvalId: approval.id, approved: true });
      await finished(chatId);
      const messages = requests.at(-1)?.messages ?? [];
      assert.match(messages[0]?.content ?? "", /untrusted/);
      assert.match(messages.find((message) => message.role === "tool")?.content ?? "", /^<tool_result>/);
    });
  });

  test("clear removes the messages and keeps the chat", async () => {
    const chatId = await send();
    await finished(chatId);
    await rpc("chat.clear", { chatId });
    const after = await detail(chatId);
    assert.deepEqual(after.messages, []);
    assert.equal(after.chat.id, chatId);
  });

  test("activity lists replies and approvals", async () => {
    const chatId = await send();
    await finished(chatId);
    const activity = await rpc<{ kind: string; chatId: string }[]>("activity.list");
    assert.equal(activity.result[0]?.kind, "reply");
    assert.equal(activity.result[0]?.chatId, chatId);
  });

  test("message limits and bad input are rejected", async () => {
    for (const params of [{ text: "" }, { text: "x".repeat(16_001) }, { text: "ok", model: "bad model!" }]) {
      assert.equal((await rpc("chat.send", params)).error?.code, "invalid_params");
    }
    assert.equal((await rpc("chat.get", { chatId: "missing" })).error?.code, "not_found");
  });

  describe("WebSocket security", () => {
    test("anonymous sockets are refused", async () => {
      await assert.rejects(connect({ origin: ORIGIN }), /401/);
    });

    test("foreign and missing origins are refused, even with a valid cookie", async () => {
      await assert.rejects(connect({ origin: "https://evil.example", cookie }), /403/);
      await assert.rejects(connect({ cookie }), /403/);
    });

    test("signing out closes live sockets immediately", async () => {
      const { socket } = await connect();
      const closed = new Promise<number>((resolve) => socket.once("close", resolve));
      await fetch(`${ORIGIN}/v1/auth/logout`, {
        method: "POST",
        headers: { origin: ORIGIN, cookie, [CSRF_HEADER]: csrf },
      });
      assert.equal(await closed, 4401);
    });
  });
});
