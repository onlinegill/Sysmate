import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import { createServer as createNetServer, type AddressInfo, type Server as NetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { CSRF_HEADER, type BackupInfo, type Bot, type ChatDetail, type EmailStatus, type ProviderStatus, type TelegramStatus } from "@sysmate/contracts";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createTestDatabase } from "./test-database.js";

const PORT = 19894;
const ORIGIN = `http://127.0.0.1:${PORT}`;
/** Sign-in needs the token Sysmate hands out before a session exists. */
const pendingCsrf = async (): Promise<string> => {
  const response = await fetch(`${ORIGIN}/v1/auth/bootstrap`, { headers: { origin: ORIGIN } });
  return (await response.json() as { csrfToken: string }).csrfToken;
};
const PASSWORD = "synthetic-test-password-0123456789";
const API_KEY = "sk-synthetic-key-do-not-leak-123456";
const BOT_TOKEN = "123456:AAsyntheticTelegramTokenValue00000";
const SMTP_PASSWORD = "synthetic-smtp-password";
const THEME = "sysmate.appearance.theme";

type ModelRequest = { model?: string; messages: { role: string; content: string }[]; tools?: { function: { name: string } }[] };

const sse = (response: ServerResponse, chunks: unknown[]) => {
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const chunk of chunks) response.write(`data: ${JSON.stringify(chunk)}\n\n`);
  response.end("data: [DONE]\n\n");
};
const text = (value: string) => ({ choices: [{ delta: { content: value } }] });

describe("Settings, providers and connectors", () => {
  let root: string;
  let databaseUrl: string;
  let model: Server;
  let modelUrl: string;
  let telegram: Server;
  let requests: ModelRequest[];
  let authHeaders: (string | undefined)[];
  let modelReply: (body: ModelRequest, response: ServerResponse) => void;
  let updates: object[];
  let otherReader = false;
  let telegramCalls: { method: string; body: Record<string, unknown> }[];
  let restores: number;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let cookie: string;
  let csrf: string;

  const start = async () => {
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
        telegramApi: `http://127.0.0.1:${(telegram.address() as AddressInfo).port}`,
        vendorUrl: () => `${modelUrl}/vendor`,
        onRestore: () => { restores += 1; },
      },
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
  const set = (key: string, value: string) => rpc("settings.set", { key, value });
  const detail = async (chatId: string) => (await rpc<ChatDetail>("chat.get", { chatId })).result;
  const until = async (check: () => boolean | Promise<boolean>, label: string) => {
    for (let attempt = 0; attempt < 400; attempt += 1) {
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail(`Timed out waiting for ${label}`);
  };
  const finished = (chatId: string) => until(async () => !(await detail(chatId)).chat.running, "the reply");

  before(async () => {
    databaseUrl = await createTestDatabase();
    root = mkdtempSync(join(tmpdir(), "sysmate-settings-"));
    writeFileSync(join(root, "password"), PASSWORD, { mode: 0o600 });
    model = createServer((request, response) => {
      authHeaders.push(request.headers.authorization);
      if (request.url?.endsWith("/models")) {
        response.end(JSON.stringify({ data: [{ id: request.url.includes("vendor") ? "vendor-model" : "test-model" }] }));
        return;
      }
      let raw = "";
      request.on("data", (chunk) => { raw += chunk; });
      request.on("end", () => {
        const body = JSON.parse(raw) as ModelRequest;
        requests.push(body);
        modelReply(body, response);
      });
    });
    await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
    modelUrl = `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`;

    telegram = createServer((request, response) => {
      let raw = "";
      request.on("data", (chunk) => { raw += chunk; });
      request.on("end", () => {
        const method = request.url?.split("/").at(-1) ?? "";
        const body = JSON.parse(raw || "{}") as Record<string, unknown>;
        if (method === "getUpdates") {
          if (otherReader) {
            response.statusCode = 409;
            response.end(JSON.stringify({ ok: false, error_code: 409 }));
            return;
          }
          const batch = updates.splice(0);
          setTimeout(() => response.end(JSON.stringify({ ok: true, result: batch })), batch.length ? 0 : 30);
          return;
        }
        telegramCalls.push({ method, body });
        const result = method === "getMe" ? { username: "sysmate_test_bot" } : {};
        response.end(JSON.stringify({ ok: request.url?.includes(BOT_TOKEN) ?? false, result }));
      });
    });
    await new Promise<void>((resolve) => telegram.listen(0, "127.0.0.1", resolve));
    await start();
  });
  after(async () => {
    await app.close();
    model.closeAllConnections();
    telegram.closeAllConnections();
    await new Promise((resolve) => model.close(resolve));
    await new Promise((resolve) => telegram.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });
  beforeEach(() => {
    requests = [];
    authHeaders = [];
    updates = [];
    telegramCalls = [];
    restores = 0;
    modelReply = (_body, response) => sse(response, [text("Hi")]);
  });

  test("every setting validates its value", async () => {
    assert.ok((await set("sysmate.appearance.fontScale", "huge")).error);
    assert.ok((await set("sysmate.notifications.sound", "maybe")).error);
    assert.ok((await set("sysmate.agents.customNames", "x".repeat(2001))).error);
    assert.equal((await set("sysmate.appearance.fontScale", "large")).error, undefined);
    assert.equal((await rpc<Record<string, string>>("settings.get")).result["sysmate.appearance.fontScale"], "large");
    await set("sysmate.appearance.fontScale", "default");
  });

  test("read-only permission really removes tools that ask first", async () => {
    await set("sysmate.agents.permission", "readOnly");
    const offered = async () => {
      const { result } = await rpc<{ id: string }>("chat.send", { text: "hi", model: "test-model" });
      await finished(result.id);
      return requests.at(-1)?.tools?.map((tool) => tool.function.name) ?? [];
    };
    assert.deepEqual((await offered()).sort(), [
      "browser_scroll", "browser_see", "browser_snapshot", "browser_tabs", "browser_wait", "calendar_list", "files_list", "files_read", "files_search", "goal_list", "home_brief", "memory_list", "memory_search", "note_list", "note_read", "routine_history", "routine_list", "skill_read", "spreadsheet_read", "time_now", "web_search",
    ]);

    modelReply = (body, response) => {
      const answered = body.messages.some((message) => message.role === "tool");
      sse(response, answered ? [text("Done")] : [{ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "terminal_run", arguments: '{"command":"true"}' } }] } }] }]);
    };
    const { result } = await rpc<{ id: string }>("chat.send", { text: "run it", model: "test-model" });
    await finished(result.id);
    assert.deepEqual((await detail(result.id)).approvals, []);

    await set("sysmate.agents.permission", "ask");
    modelReply = (_body, response) => sse(response, [text("Hi")]);
    assert.ok((await offered()).includes("terminal_run"));
  });

  test("the summarizer titles chats with the local model only when on", async () => {
    await finished((await rpc<{ id: string }>("chat.send", { text: "Long first message about taxes", model: "test-model" })).result.id);
    assert.equal(requests.length, 1);

    await set("sysmate.summarizer.titles", "on");
    modelReply = (body, response) => sse(response, [text(body.messages[0]?.content.includes("title of 3") ? '"Tax planning help"' : "Hi")]);
    const { result } = await rpc<{ id: string }>("chat.send", { text: "Long first message about taxes", model: "test-model" });
    await finished(result.id);
    assert.equal((await detail(result.id)).chat.title, "Tax planning help");
    await set("sysmate.summarizer.titles", "off");
  });

  test("the local model address can change, and must be a web address", async () => {
    assert.ok((await rpc("provider.setLocalUrl", { url: "file:///etc/passwd" })).error);
    assert.equal((await rpc("provider.setLocalUrl", { url: `${modelUrl}/` })).error, undefined);
    const local = (await rpc<ProviderStatus[]>("provider.list")).result.find((item) => item.id === "local");
    assert.equal(local?.baseUrl, modelUrl);
  });

  test("an API key is stored encrypted, used, and never returned", async () => {
    assert.ok((await rpc("provider.saveKey", { id: "made-up", key: API_KEY })).error);
    assert.ok((await rpc("provider.saveKey", { id: "openai", key: "has spaces" })).error);
    assert.equal((await rpc("provider.saveKey", { id: "openai", key: API_KEY })).error, undefined);

    const list = await rpc<ProviderStatus[]>("provider.list");
    assert.equal(list.result.find((item) => item.id === "openai")?.ready, true);
    assert.equal(JSON.stringify(list).includes(API_KEY), false);
    assert.equal(readFileSync(join(root, "config/secrets.enc"), "utf8").includes(API_KEY), false);

    const models = await rpc<{ models: string[] }>("model.list");
    assert.ok(models.result.models.includes("openai:vendor-model"));
    assert.ok(authHeaders.includes(`Bearer ${API_KEY}`));
  });

  test("a keyed provider streams and gets Sysmate's tools, with the prefix removed", async () => {
    const { result } = await rpc<{ id: string }>("chat.send", { text: "hi", model: "openai:vendor-model" });
    await finished(result.id);
    assert.equal(requests.at(-1)?.model, "vendor-model");
    assert.ok(requests.at(-1)?.tools?.some((tool) => tool.function.name === "terminal_run"));
  });

  test("removing a key stops the provider, with a plain message", async () => {
    await rpc("provider.removeKey", { id: "openai" });
    const models = await rpc<{ models: string[] }>("model.list");
    assert.equal(models.result.models.some((name) => name.startsWith("openai:")), false);
    const before = requests.length;
    const { result } = await rpc<{ id: string }>("chat.send", { text: "hi", model: "openai:vendor-model" });
    await finished(result.id);
    assert.equal(requests.length, before);
    assert.match((await detail(result.id)).messages.at(-1)?.error ?? "", /could not|key/);
  });

  describe("Email", () => {
    const form = { host: "127.0.0.1", port: 2525, implicitTls: false, username: "me", from: "me@example.com" };

    test("bad settings are refused, and the password is never returned", async () => {
      assert.ok((await rpc("email.save", { ...form, host: "bad host" })).error);
      assert.ok((await rpc("email.save", { ...form, from: "nope" })).error);
      assert.ok((await rpc("email.save", { ...form })).error, "needs a password");
      const saved = await rpc<EmailStatus>("email.save", { ...form, password: SMTP_PASSWORD });
      assert.equal(saved.result.configured, true);
      assert.equal(JSON.stringify(saved).includes(SMTP_PASSWORD), false);
      assert.equal(JSON.stringify(await rpc("email.status")).includes(SMTP_PASSWORD), false);
    });

    test("a server without encryption never receives the password", async () => {
      let received = "";
      const server: NetServer = createNetServer((socket) => {
        socket.write("220 fake ESMTP\r\n");
        socket.on("data", (data) => {
          received += String(data);
          socket.write(String(data).startsWith("EHLO") ? "250-fake\r\n250 AUTH PLAIN LOGIN\r\n" : "250 OK\r\n");
        });
        socket.on("error", () => undefined);
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      await rpc("email.save", { ...form, port: (server.address() as AddressInfo).port });
      const result = await rpc("email.test");
      assert.equal(result.error?.code, "unavailable");
      assert.equal(received.includes(Buffer.from(SMTP_PASSWORD).toString("base64")), false);
      assert.equal(received.includes(SMTP_PASSWORD), false);
      assert.equal(/AUTH/.test(received), false);
      server.close();
    });

    test("email_send needs approval and shows the whole message", async () => {
      modelReply = (body, response) => {
        const answered = body.messages.some((message) => message.role === "tool");
        sse(response, answered ? [text("Done")] : [{ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "email_send", arguments: JSON.stringify({ to: "a@example.com", subject: "Hello", body: "Message" }) } }] } }] }]);
      };
      const { result } = await rpc<{ id: string }>("chat.send", { text: "send it", model: "test-model" });
      await until(async () => (await detail(result.id)).approvals.length > 0, "an approval");
      const approval = (await detail(result.id)).approvals[0];
      assert.match(approval?.detail ?? "", /To: a@example\.com\nSubject: Hello\n\nMessage/);
      await rpc("approval.decide", { approvalId: approval?.id, approved: false });
      await finished(result.id);
      await rpc("email.disconnect");
      assert.equal((await rpc<EmailStatus>("email.status")).result.configured, false);
    });
  });

  describe("Telegram", () => {
    const fromOwner = (id: number, value: string) => ({ update_id: id, message: { chat: { id: 77, type: "private" }, from: { id: 7 }, text: value } });
    const status = async () => (await rpc<TelegramStatus>("telegram.status")).result;
    let nextUpdate = 100;
    const nextId = () => { nextUpdate += 1; return nextUpdate; };

    test("a bad token is refused, and a good one is never returned", async () => {
      assert.ok((await rpc("telegram.connect", { token: "nonsense" })).error);
      assert.ok((await rpc("telegram.connect", { token: "123456:AAwrongTokenValueThatIsLongEnough00" })).error);
      const connected = await rpc<TelegramStatus>("telegram.connect", { token: BOT_TOKEN });
      assert.equal(connected.result.username, "sysmate_test_bot");
      assert.equal(JSON.stringify(connected).includes(BOT_TOKEN), false);
      assert.equal(readFileSync(join(root, "config/secrets.enc"), "utf8").includes(BOT_TOKEN), false);
    });

    test("strangers and wrong codes cannot pair or chat", async () => {
      updates.push(fromOwner(nextId(), "hello"), fromOwner(nextId(), "/pair 000000"));
      await until(() => updates.length === 0, "updates to be read");
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal((await status()).paired, false);
      assert.equal(requests.length, 0);
      assert.equal(telegramCalls.filter((call) => call.method === "sendMessage").length, 0);
    });

    test("five wrong codes retire the pairing code, and a new one starts fresh", async () => {
      const first = (await rpc<TelegramStatus>("telegram.pair")).result.pairingCode as string;
      const wrong = first === "111111" ? "222222" : "111111";
      const guess = async (count: number) => {
        for (let index = 0; index < count; index += 1) updates.push(fromOwner(nextId(), `/pair ${wrong}`));
        await until(() => updates.length === 0, "updates to be read");
        await new Promise((resolve) => setTimeout(resolve, 100));
      };
      await guess(4);
      assert.equal((await status()).pairingCode, first);
      const second = (await rpc<TelegramStatus>("telegram.pair")).result.pairingCode;
      if (second !== wrong) {
        await guess(4);
        assert.equal((await status()).pairingCode, second, "a new code gets its own attempts");
      }
      await guess(1);
      assert.equal((await status()).pairingCode, null);
      assert.equal((await status()).paired, false);
    });

    test("the right code pairs, then messages reach Sysmate and replies return", async () => {
      const { result } = await rpc<TelegramStatus>("telegram.pair");
      updates.push(fromOwner(nextId(), `/pair ${result.pairingCode}`));
      await until(async () => (await status()).paired, "pairing");

      updates.push(fromOwner(nextId(), "What's new?"));
      await until(() => telegramCalls.some((call) => call.method === "sendMessage" && call.body.text === "Hi"), "the reply");
      assert.equal(telegramCalls.find((call) => call.body.text === "Hi")?.body.chat_id, 77);
      assert.ok(requests.at(-1)?.messages.some((message) => message.content === "What's new?"));
    });

    test("another person's message is ignored after pairing", async () => {
      const before = requests.length;
      updates.push({ update_id: nextId(), message: { chat: { id: 99, type: "private" }, from: { id: 9 }, text: "Delete everything" } });
      await until(() => updates.length === 0, "updates to be read");
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(requests.length, before);
    });

    test("a pairing code survives a restart", async () => {
      const { groupCode } = (await rpc<TelegramStatus>("telegram.groupCode")).result;
      await app.close();
      await start();
      assert.equal((await status()).groupCode, groupCode);
    });

    test("another app reading the same bot is named plainly", async () => {
      otherReader = true;
      await until(async () => /Another app/.test((await status()).error ?? ""), "the warning");
      otherReader = false;
      await until(async () => (await status()).error === null, "the warning to clear");
    });

    test("a group needs a code and the owner's approval, then only its one sender counts", async () => {
      const inGroup = (senderId: number, value: string, chatId = -500) => ({ update_id: nextId(), message: { chat: { id: chatId, type: "supergroup" }, from: { id: senderId }, text: value } });
      updates.push(inGroup(5, "/pair 000000"));
      await until(() => updates.length === 0, "updates to be read");
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal((await status()).pendingGroup, null);

      const { groupCode } = (await rpc<TelegramStatus>("telegram.groupCode")).result;
      updates.push(inGroup(5, `/pair@sysmate_test_bot ${groupCode}`));
      await until(async () => (await status()).pendingGroup !== null, "the group to ask");
      const before = requests.length;
      updates.push(inGroup(5, "too soon"));
      await until(() => updates.length === 0, "updates to be read");
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(requests.length, before, "a pending group cannot talk");

      await rpc("telegram.approveGroup");
      assert.deepEqual((await status()).group, { id: -500, senderId: 5 });
      updates.push(inGroup(6, "another member"), inGroup(5, "from another group", -600));
      await until(() => updates.length === 0, "updates to be read");
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(requests.length, before, "other members and groups are ignored");

      updates.push(inGroup(5, "Group hello"));
      await until(() => requests.length > before, "the group message");
      await until(() => telegramCalls.some((call) => call.method === "sendMessage" && call.body.chat_id === -500 && call.body.text !== "This group can now talk to Sysmate." && call.body.text !== "Approve this group in Sysmate's Settings."), "the reply in the group");
      await rpc("telegram.revokeGroup");
      assert.equal((await status()).group, null);
    });

    test("a Telegram button approves only when allowed, and only from the paired person", async () => {
      modelReply = (body, response) => {
        const answered = body.messages.some((message) => message.role === "tool");
        sse(response, answered ? [text("Done")] : [{ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "create_note", arguments: '{"title":"From phone","text":"x"}' } }] } }] }]);
      };
      updates.push(fromOwner(nextId(), "Save a note"));
      await until(() => telegramCalls.some((call) => String(call.body.text).includes("Save a note") && String(call.body.text).includes("Open Sysmate")), "the request");
      const chats = (await rpc<{ id: string }[]>("chat.list")).result;
      const chatId = chats[0]?.id as string;
      const approval = (await detail(chatId)).approvals.at(-1);

      updates.push({ update_id: nextId(), callback_query: { id: "1", from: { id: 7 }, data: `allow:${approval?.id}` } });
      await until(() => updates.length === 0, "updates to be read");
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal((await detail(chatId)).approvals.at(-1)?.status, "pending", "buttons are off by default");

      await set("sysmate.telegram.approvals", "on");
      updates.push({ update_id: nextId(), callback_query: { id: "2", from: { id: 9 }, data: `allow:${approval?.id}` } });
      await until(() => updates.length === 0, "updates to be read");
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal((await detail(chatId)).approvals.at(-1)?.status, "pending", "a stranger's button is ignored");

      updates.push({ update_id: nextId(), callback_query: { id: "3", from: { id: 7 }, data: `allow:${approval?.id}` } });
      await until(async () => (await detail(chatId)).approvals.at(-1)?.status === "approved", "approval");
      await finished(chatId);
      await set("sysmate.telegram.approvals", "off");
    });

    test("disconnecting removes the token", async () => {
      await rpc("telegram.disconnect");
      assert.equal((await status()).connected, false);
    });
  });

  describe("Backup", () => {
    test("restores chats, bots and the workspace, keeping the old data aside", async () => {
      const bot = (await rpc<Bot>("bot.save", { name: "Keeper", tools: [] })).result;
      writeFileSync(join(root, "data/workspace/kept.txt"), "original");
      const before = (await rpc<BackupInfo>("backup.create")).result;

      await rpc("bot.delete", { id: bot.id });
      writeFileSync(join(root, "data/workspace/kept.txt"), "changed");
      writeFileSync(join(root, "data/workspace/later.txt"), "later");

      assert.equal((await rpc("backup.restore", { name: before.name })).error, undefined);
      assert.equal(restores, 1);
      await app.close();
      await start();

      const bots = (await rpc<Bot[]>("bot.list")).result;
      assert.ok(bots.some((item) => item.name === "Keeper"));
      assert.equal(readFileSync(join(root, "data/workspace/kept.txt"), "utf8"), "original");
      assert.equal(existsSync(join(root, "data/workspace/later.txt")), false);
      assert.equal(readFileSync(join(root, "data/before-restore/workspace/kept.txt"), "utf8"), "changed");
    });

    test("download needs a session, and names cannot reach other files", async () => {
      const backup = (await rpc<BackupInfo>("backup.create")).result;
      const anonymous = await fetch(`${ORIGIN}/v1/backups/${backup.name}`);
      assert.equal(anonymous.status, 401);
      const signedIn = await fetch(`${ORIGIN}/v1/backups/${backup.name}`, { headers: { cookie } });
      assert.equal(signedIn.status, 200);
      assert.ok((await signedIn.arrayBuffer()).byteLength > 100);

      assert.equal((await fetch(`${ORIGIN}/v1/backups/..%2f..%2fconfig%2fsecrets.key`, { headers: { cookie } })).status, 404);
      assert.ok((await rpc("backup.restore", { name: "../../sysmate.sqlite3" })).error);
      assert.ok((await rpc("backup.delete", { name: "../sysmate.sqlite3" })).error);
    });

    test("secrets stay out of the backup", async () => {
      await rpc("provider.saveKey", { id: "openai", key: API_KEY });
      const { result } = await rpc<BackupInfo>("backup.create");
      const bytes = readFileSync(join(root, "data/backups", result.name));
      assert.equal(bytes.includes(API_KEY), false);
      const { execFileSync } = await import("node:child_process");
      const names = execFileSync("tar", ["-tzf", join(root, "data/backups", result.name)]).toString();
      assert.equal(/secrets|password/.test(names), false);
    });

    test("a corrupt backup is refused and nothing is staged", async () => {
      const { result } = await rpc<BackupInfo>("backup.create");
      writeFileSync(join(root, "data/backups", result.name), "not a real archive");
      assert.ok((await rpc("backup.restore", { name: result.name })).error);
      assert.equal(existsSync(join(root, "data/restore-pending/sysmate.dump")), false);
      await rpc("backup.delete", { name: result.name });
    });
  });

  test("theme still saves", async () => {
    assert.equal((await set(THEME, "graphite")).error, undefined);
    await set(THEME, "dark");
  });

  test("the search address accepts only http or https web addresses, and empty clears", async () => {
    assert.equal((await set("sysmate.search.url", "http://127.0.0.1:8888")).error, undefined);
    assert.equal((await set("sysmate.search.url", "https://search.example.com")).error, undefined);
    assert.ok((await set("sysmate.search.url", "javascript:alert(1)")).error, "non-http addresses are refused");
    assert.equal((await set("sysmate.search.url", "")).error, undefined);
  });
});
