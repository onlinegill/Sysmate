import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { CSRF_HEADER, PROFILE_HEADER, type Bot, type ChatDetail, type Team, type ToolInfo } from "@sysmate/contracts";
import { buildApp } from "../src/app.js";
import { withBrowserControls } from "../src/chat-engine.js";
import { loadConfig } from "../src/config.js";
import { createTestDatabase } from "./test-database.js";

const PORT = 19895;
const ORIGIN = `http://127.0.0.1:${PORT}`;
/** Sign-in needs the token Sysmate hands out before a session exists. */
const pendingCsrf = async (): Promise<string> => {
  const response = await fetch(`${ORIGIN}/v1/auth/bootstrap`, { headers: { origin: ORIGIN } });
  return (await response.json() as { csrfToken: string }).csrfToken;
};
const PASSWORD = "synthetic-test-password-0123456789";

type ModelRequest = { messages: { role: string; content: string }[]; tools?: { function: { name: string } }[] };
type Script = (body: ModelRequest, response: ServerResponse) => void;

const sse = (response: ServerResponse, chunks: unknown[]) => {
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const chunk of chunks) response.write(`data: ${JSON.stringify(chunk)}\n\n`);
  response.end("data: [DONE]\n\n");
};
const text = (value: string) => ({ choices: [{ delta: { content: value } }] });
const toolCall = (name: string, args: object) => ({
  choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name, arguments: JSON.stringify(args) } }] } }],
});

describe("Bots, teams and tools", () => {
  let root: string;
  let databaseUrl: string;
  let workspace: string;
  let cliDir: string;
  let model: Server;
  let site: Server;
  let sitePort: number;
  let script: Script;
  let requests: ModelRequest[];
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
  const until = async (check: () => boolean | Promise<boolean>, label: string) => {
    for (let attempt = 0; attempt < 400; attempt += 1) {
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail(`Timed out waiting for ${label}`);
  };
  const finished = (chatId: string) => until(async () => !(await detail(chatId)).chat.running, "the reply");
  const pending = async (chatId: string) => {
    await until(async () => (await detail(chatId)).approvals.some((item) => item.status === "pending"), "an approval");
    return (await detail(chatId)).approvals.find((item) => item.status === "pending")!;
  };
  const makeBot = async (fields: Partial<Bot> = {}) =>
    (await rpc<Bot>("bot.save", { name: "Researcher", instructions: "Be brief.", tools: [], ...fields })).result;
  const talk = async (params: object) =>
    (await rpc<{ id: string }>("chat.send", { text: "hello", model: "test-model", ...params })).result.id;
  const callOnce = (name: string, args: object) => {
    script = (body, response) => {
      const answered = body.messages.some((message) => message.role === "tool");
      sse(response, answered ? [text("Finished")] : [toolCall(name, args)]);
    };
  };
  const toolResult = () => requests.at(-1)?.messages.find((message) => message.role === "tool")?.content ?? "";

  before(async () => {
    databaseUrl = await createTestDatabase();
    root = mkdtempSync(join(tmpdir(), "sysmate-bots-"));
    workspace = join(root, "data/workspace");
    cliDir = join(root, "cli");
    mkdirSync(cliDir);
    writeFileSync(join(root, "password"), PASSWORD, { mode: 0o600 });
    writeFileSync(join(root, "outside.txt"), "outside secret");

    const fakeCli = (lines: object[]) => `#!/bin/bash
printf '%s\\n' "$@" > "$0.args"
cat > "$0.stdin"
pwd > "$0.cwd"
${lines.map((line) => `echo '${JSON.stringify(line)}'`).join("\n")}
`;
    writeFileSync(join(cliDir, "claude"), fakeCli([
      { type: "system", subtype: "init" },
      { type: "stream_event", event: { delta: { type: "text_delta", text: "Hello from " } } },
      { type: "stream_event", event: { delta: { type: "text_delta", text: "Claude" } } },
      { type: "result", usage: { input_tokens: 5, output_tokens: 2 } },
    ]));
    writeFileSync(join(cliDir, "claude"), `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "auth") process.exit(0); // Signed in.
fs.writeFileSync(__filename + ".args", args.join("\\n"));
const out = (line) => console.log(JSON.stringify(line));
const say = (text) => out({ type: "stream_event", event: { delta: { type: "text_delta", text } } });
(async () => {
  const stdin = fs.readFileSync(0, "utf8");
  fs.writeFileSync(__filename + ".stdin", stdin);
  fs.writeFileSync(__filename + ".cwd", process.cwd());
  if (stdin.includes("use-browser-mcp")) {
    const config = JSON.parse(fs.readFileSync(args[args.indexOf("--mcp-config") + 1], "utf8")).mcpServers.sysmate;
    await fetch(config.url, {
      method: "POST", headers: { ...config.headers, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "browser_snapshot", arguments: {} } }),
    });
    say("Looked");
  } else if (stdin.includes("use-mcp")) {
    const config = JSON.parse(fs.readFileSync(args[args.indexOf("--mcp-config") + 1], "utf8")).mcpServers.sysmate;
    fs.writeFileSync(__filename + ".bridge", JSON.stringify(config));
    const rpc = async (method, params) => (await fetch(config.url, {
      method: "POST", headers: { ...config.headers, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    })).json();
    await rpc("initialize", {});
    const tools = (await rpc("tools/list", {})).result.tools.map((tool) => tool.name);
    fs.writeFileSync(__filename + ".tools", JSON.stringify(tools));
    const called = await rpc("tools/call", { name: "terminal_run", arguments: { command: "echo via-mcp > mcp.txt" } });
    say(called.result.content[0].text.includes("did not approve") ? "Denied" : "Ran it");
  } else {
    say("Hello from "); say("Claude");
  }
  out({ type: "result", usage: { input_tokens: 5, output_tokens: 2 } });
})();
`);
    writeFileSync(join(cliDir, "codex"), `#!/bin/bash\n[ "$1" = login ] && exit 0\nprintf '%s\\n' "$@" > "$0.args"\ncat > /dev/null\necho '${JSON.stringify({ type: "turn.failed" })}'\n`);
    chmodSync(join(cliDir, "claude"), 0o755);
    chmodSync(join(cliDir, "codex"), 0o755);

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

    site = createServer((request, response) => {
      response.setHeader("content-type", "text/html");
      response.end(request.url === "/next"
        ? "<title>Next page</title><h1>Arrived</h1>"
        : request.url === "/stories"
        ? `<title>Stories</title><form method="post" action="/deleted" onsubmit="return confirm('Delete this story?');"><button>Delete story</button></form>`
        : request.url === "/deleted"
        ? "<title>Deleted</title><h1>Story deleted</h1>"
        : `<title>Shop</title><a href="/next">Continue</a><input aria-label="Search" id="q"><input type="password" aria-label="Password">`);
    });
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
    sitePort = (site.address() as AddressInfo).port;

    app = await buildApp(loadConfig({
      SYSMATE_PORT: String(PORT),
      SYSMATE_DATA_DIR: join(root, "data"),
      SYSMATE_CONFIG_DIR: join(root, "config"),
      SYSMATE_WEB_DIR: join(root, "web"),
      SYSMATE_PASSWORD_FILE: join(root, "password"),
        SYSMATE_DATABASE_URL: databaseUrl,
      SYSMATE_CLI_DIR: cliDir,
      SYSMATE_MODEL_BASE_URL: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`,
    }), { resolveHost: async (host) => (host === "shop.test" ? "127.0.0.1" : undefined) });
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
    site.closeAllConnections();
    await new Promise((resolve) => site.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });
  beforeEach(() => {
    requests = [];
    script = (_body, response) => sse(response, [text("Hi")]);
  });

  test("bots can be created, edited, duplicated and deleted", async () => {
    const bot = await makeBot({ name: "Editor", jobTitle: "Copy editor", signature: "Editor\nCopy desk\nExample Co" });
    const edited = await rpc<Bot>("bot.save", { ...bot, instructions: "Fix typos." });
    assert.equal(edited.result.id, bot.id);
    assert.equal(edited.result.instructions, "Fix typos.");
    assert.equal(edited.result.signature, bot.signature);
    const copy = await rpc<Bot>("bot.duplicate", { id: bot.id });
    assert.equal(copy.result.name, "Editor copy");
    assert.equal(copy.result.signature, bot.signature);
    assert.notEqual(copy.result.id, bot.id);
    await rpc("bot.delete", { id: copy.result.id });
    await rpc("bot.delete", { id: bot.id });
    const ids = (await rpc<Bot[]>("bot.list")).result.map((item) => item.id);
    assert.equal(ids.includes(bot.id), false);
  });

  test("model context resolves the drafting and hand-off models with local/paid flags", async () => {
    const bot = await makeBot({ name: "Context bot", model: "local-test-model" });
    const initial = (await rpc<{ draft: { model: string | null; local: boolean; source: string }; bots: { id: string; model: string | null; local: boolean }[] }>("model.context", { botId: bot.id })).result;
    assert.equal(initial.draft.model, "local-test-model");
    assert.equal(initial.draft.local, true);
    assert.equal(initial.draft.source, "bot");
    assert.equal(initial.bots.find((item) => item.id === bot.id)?.local, true);
    await rpc("settings.set", { key: "sysmate.draft.model", value: "deepseek:deepseek-chat" });
    const configured = (await rpc<{ draft: { model: string | null; local: boolean; source: string } }>("model.context", { botId: bot.id })).result;
    assert.equal(configured.draft.model, "deepseek:deepseek-chat");
    assert.equal(configured.draft.local, false);
    assert.equal(configured.draft.source, "draft setting");
    await rpc("settings.set", { key: "sysmate.draft.model", value: "" });
  });

  test("bad bot and team input is refused", async () => {
    assert.ok((await rpc("bot.save", { name: "  " })).error);
    assert.ok((await rpc("bot.save", { name: "x", tools: ["rm_everything"] })).error);
    assert.ok((await rpc("bot.save", { name: "x", model: "bad model!" })).error);
    assert.ok((await rpc("bot.save", { id: "missing", name: "x" })).error);
    assert.ok((await rpc("bot.save", { name: "x", signature: "x".repeat(2001) })).error);
    assert.ok((await rpc("team.save", { name: "x", botIds: ["missing"] })).error);
    const bots = await Promise.all(Array.from({ length: 9 }, (_, index) => makeBot({ name: `Bot ${index}` })));
    assert.equal((await rpc("team.save", { name: "Huge", botIds: bots.map((bot) => bot.id) })).error?.code, "limit");
    for (const bot of bots) await rpc("bot.delete", { id: bot.id });
  });

  test("a bot's instructions reach the model and its name is on the reply", async () => {
    const bot = await makeBot({ name: "Ada", jobTitle: "Analyst", instructions: "Answer in French." });
    const chatId = await talk({ botId: bot.id });
    await finished(chatId);
    const system = requests[0]?.messages[0]?.content ?? "";
    assert.match(system, /You are Ada, Analyst/);
    assert.match(system, /Answer in French/);
    const { chat, messages } = await detail(chatId);
    assert.equal(chat.botId, bot.id);
    assert.equal(messages.at(-1)?.author, "Ada");
  });

  test("a tab keeps working in the profile it shows after another tab switches the sign-in", async () => {
    // Tabs share one sign-in. Switching in one moved every tab's profile, so a tab still
    // showing Personal saved a Personal bot "into Work" and was told the bot no longer exists.
    const bot = await makeBot({ name: "Tab bot" });
    const home = (await rpc<{ active: string }>("profile.list")).result.active;
    const other = (await rpc<{ id: string }>("profile.create", { name: "Other tab" })).result.id;
    await rpc("profile.select", { id: other }); // the other tab switches
    const save = (header?: string) => fetch(`${ORIGIN}/v1/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, cookie, [CSRF_HEADER]: csrf, ...(header ? { [PROFILE_HEADER]: header } : {}) },
      body: JSON.stringify({ method: "bot.save", params: { id: bot.id, name: "Tab bot", tools: ["files_read"] } }),
    }).then((response) => response.json() as Promise<{ result?: Bot; error?: { code: string } }>);
    assert.equal((await save()).error?.code, "not_found", "without its profile the tab hits the switched one");
    const saved = await save(home);
    assert.equal(saved.error, undefined);
    assert.deepEqual(saved.result?.tools, ["files_read"]);
    assert.equal(saved.result?.profileId, home, "the bot stays in its own profile");
    assert.equal((await save("no-such-profile")).error?.code, "not_found", "an unknown profile is ignored");
    await rpc("profile.select", { id: home });
    await rpc("bot.delete", { id: bot.id });
  });

  test("a message sent while the bot works joins its work instead of being refused", async () => {
    const bot = await makeBot({ tools: ["terminal_run"] });
    script = (body, response) => {
      const last = body.messages.at(-1);
      if (!body.messages.some((message) => message.role === "tool")) sse(response, [toolCall("terminal_run", { command: "echo hi" })]);
      else sse(response, [text(last?.role === "user" ? `Done, and noted: ${last.content}` : "Finished")]);
    };
    const chatId = await talk({ botId: bot.id });
    const waiting = await pending(chatId); // the bot is mid-run, waiting on its tool
    const followUp = await rpc<{ id: string; running: boolean }>("chat.send", { chatId, text: "also add a smiley", model: "test-model" });
    assert.equal(followUp.error, undefined, "not refused as busy");
    assert.equal(followUp.result.running, true, "the run carries on");
    await rpc("approval.decide", { approvalId: waiting.id, approved: true });
    await finished(chatId);

    // The model got the tool's result right after its call, then the follow-up.
    const roles = (requests.at(-1)?.messages ?? []).filter((message) => message.role !== "system").map((message) => message.role);
    assert.deepEqual(roles.slice(-3), ["assistant", "tool", "user"]);
    const { messages } = await detail(chatId);
    assert.equal(messages.at(-1)?.content, "Done, and noted: also add a smiley");
    assert.equal(messages.filter((message) => message.role === "user").length, 2, "both messages are in the chat");
    assert.equal(requests.length, 2, "no extra reply after the follow-up was answered");
  });

  test("a chat started without a bot goes to the profile's bot, and so does an old bot-less chat", async () => {
    const bot = await makeBot({ name: "Default helper" });
    script = (_body, response) => sse(response, [text("Hi")]);
    await finished(await talk({ botId: bot.id })); // now the bot last talked to
    const fresh = await talk({});
    await finished(fresh);
    assert.equal((await detail(fresh)).chat.botId, bot.id, "a new chat goes to the bot last talked to");
    await rpc("bot.delete", { id: bot.id });
  });

  test("a bot offers the model only its own tools", async () => {
    const bot = await makeBot({ tools: ["files_read"] });
    await finished(await talk({ botId: bot.id }));
    assert.deepEqual(requests[0]?.tools?.map((tool) => tool.function.name), ["files_read"]);
    const bare = await makeBot({ tools: [] });
    await finished(await talk({ botId: bare.id }));
    assert.equal(requests[1]?.tools, undefined);
  });

  test("a bot that may open pages is also given the controls to click and type on them", async () => {
    // Without a click the bot can only guess addresses, and lands on a site's raw data.
    const bot = await makeBot({ tools: ["browser_open"] });
    await finished(await talk({ botId: bot.id }));
    const offered = requests[0]?.tools?.map((tool) => tool.function.name) ?? [];
    for (const name of ["browser_open", "browser_snapshot", "browser_click", "browser_click_text", "browser_type", "browser_back"]) {
      assert.ok(offered.includes(name), `${name} is offered`);
    }
    assert.equal(offered.includes("files_read"), false, "nothing outside the browser is added");
  });

  test("a bot cannot use a tool it was not given, even if the model asks", async () => {
    const bot = await makeBot({ tools: ["files_read"] });
    callOnce("terminal_run", { command: "touch escaped-tool" });
    const chatId = await talk({ botId: bot.id });
    await finished(chatId);
    assert.deepEqual((await detail(chatId)).approvals, []);
    assert.equal(existsSync(join(workspace, "escaped-tool")), false);
    assert.match(toolResult(), /not available/);
  });

  test("terminal_run shows the exact command and waits, then runs it in the workspace", async () => {
    const bot = await makeBot({ tools: ["terminal_run"] });
    callOnce("terminal_run", { command: "echo approved-$((40+2)) > ran.txt; pwd" });
    const chatId = await talk({ botId: bot.id });
    const approval = await pending(chatId);
    assert.equal(approval.detail, "echo approved-$((40+2)) > ran.txt; pwd");
    assert.equal(existsSync(join(workspace, "ran.txt")), false);
    await rpc("approval.decide", { approvalId: approval.id, approved: true });
    await finished(chatId);
    assert.equal(readFileSync(join(workspace, "ran.txt"), "utf8"), "approved-42\n");
    assert.match(toolResult(), /Exit code 0/);
    assert.match(toolResult(), /^<tool_result>/);
  });

  test("a denied command never runs", async () => {
    const bot = await makeBot({ tools: ["terminal_run"] });
    callOnce("terminal_run", { command: "touch denied.txt" });
    const chatId = await talk({ botId: bot.id });
    const approval = await pending(chatId);
    await rpc("approval.decide", { approvalId: approval.id, approved: false });
    await finished(chatId);
    assert.equal(existsSync(join(workspace, "denied.txt")), false);
  });

  test("Stop during a waiting approval cancels the tool and ends the reply", async () => {
    const bot = await makeBot({ tools: ["terminal_run"] });
    callOnce("terminal_run", { command: "touch stopped.txt" });
    const chatId = await talk({ botId: bot.id });
    const approval = await pending(chatId);
    await rpc("chat.stop", { chatId });
    await finished(chatId);
    assert.equal((await detail(chatId)).approvals[0]?.status, "expired");
    assert.equal(existsSync(join(workspace, "stopped.txt")), false);
    assert.equal((await rpc("approval.decide", { approvalId: approval.id, approved: true })).error?.code, "not_found");
    assert.equal(existsSync(join(workspace, "stopped.txt")), false);
  });

  describe("Tool calls written as text", () => {
    const written = (name: string, parameter: string, value: string) =>
      `<tool_call> <function=${name}> <parameter=${parameter}> ${value} </parameter> </function> </tool_call>`;

    test("a reply that is only a written call runs through the normal gate", async () => {
      const bot = await makeBot({ tools: ["terminal_run"] });
      script = (body, response) => {
        const answered = body.messages.some((message) => message.role === "tool");
        sse(response, answered ? [text("Done")] : [text(written("terminal_run", "command", "touch written.txt"))]);
      };
      const chatId = await talk({ botId: bot.id });
      const approval = await pending(chatId);
      assert.equal(approval.detail, "touch written.txt");
      assert.equal(existsSync(join(workspace, "written.txt")), false);
      await rpc("approval.decide", { approvalId: approval.id, approved: false });
      await finished(chatId);
      assert.equal((await detail(chatId)).messages.some((message) => message.content.includes("<tool_call>")), false);
    });

    test("a call quoted inside a normal reply never runs", async () => {
      const bot = await makeBot({ tools: ["files_read"] });
      writeFileSync(join(workspace, "quoted.txt"), "secret");
      script = (_body, response) => sse(response, [text(`The page says: ${written("files_read", "path", "quoted.txt")}`)]);
      const chatId = await talk({ botId: bot.id });
      await finished(chatId);
      const { messages } = await detail(chatId);
      assert.equal(messages.some((message) => message.role === "tool"), false);
      assert.match(messages.at(-1)?.content ?? "", /The page says/);
    });

    test("a written call on the final round shows a plain message, and nothing runs", async () => {
      const bot = await makeBot({ tools: ["files_list"] });
      script = (body, response) => {
        const final = body.messages.some((message) => message.content.includes("no tools left"));
        sse(response, final ? [text(written("files_list", "path", ""))] : [toolCall("files_list", {})]);
      };
      const chatId = await talk({ botId: bot.id });
      await finished(chatId);
      const last = (await detail(chatId)).messages.at(-1);
      assert.match(last?.content ?? "", /ran out of steps/);
      assert.deepEqual(last?.toolCalls, []);
    });
  });

  test("Sysmate's settings stay out of commands", async () => {
    process.env.SYSMATE_SECRET_TEST = "do-not-leak";
    const bot = await makeBot({ tools: ["terminal_run"] });
    callOnce("terminal_run", { command: "echo value=$SYSMATE_SECRET_TEST;" });
    const chatId = await talk({ botId: bot.id });
    await rpc("approval.decide", { approvalId: (await pending(chatId)).id, approved: true });
    await finished(chatId);
    delete process.env.SYSMATE_SECRET_TEST;
    assert.equal(toolResult().includes("do-not-leak"), false);
  });

  test("workspace reads run without approval, but stay in the workspace", async () => {
    writeFileSync(join(workspace, "public.txt"), "readable");
    const bot = await makeBot({ tools: ["files_read", "files_list"] });
    callOnce("files_read", { path: "public.txt" });
    const chatId = await talk({ botId: bot.id });
    await finished(chatId);
    assert.deepEqual((await detail(chatId)).approvals, []);
    assert.match(toolResult(), /readable/);

    callOnce("files_read", { path: "../../outside.txt" });
    await finished(await talk({ botId: bot.id }));
    assert.equal(toolResult().includes("outside secret"), false);
  });

  test("files_write needs approval and cannot leave the workspace", async () => {
    const bot = await makeBot({ tools: ["files_write"] });
    callOnce("files_write", { path: "written.md", content: "from a bot" });
    let chatId = await talk({ botId: bot.id });
    assert.equal(existsSync(join(workspace, "written.md")), false);
    await rpc("approval.decide", { approvalId: (await pending(chatId)).id, approved: true });
    await finished(chatId);
    assert.equal(readFileSync(join(workspace, "written.md"), "utf8"), "from a bot");

    callOnce("files_write", { path: "../../escaped.md", content: "x" });
    chatId = await talk({ botId: bot.id });
    await rpc("approval.decide", { approvalId: (await pending(chatId)).id, approved: true });
    await finished(chatId);
    assert.equal(existsSync(join(root, "escaped.md")), false);
  });

  test("team members reply in order and see each other", async () => {
    const first = await makeBot({ name: "First" });
    const second = await makeBot({ name: "Second" });
    const { result: team } = await rpc<Team>("team.save", { name: "Duo", botIds: [first.id, second.id] });
    script = (body, response) => {
      const name = /You are (First|Second)/.exec(body.messages[0]?.content ?? "")?.[1];
      sse(response, [text(`${name} here`)]);
    };
    const chatId = await talk({ teamId: team.id });
    await finished(chatId);
    const { chat, messages } = await detail(chatId);
    assert.equal(chat.teamId, team.id);
    assert.deepEqual(messages.filter((item) => item.role === "assistant").map((item) => item.author), ["First", "Second"]);
    assert.ok(requests[1]?.messages.some((message) => message.role === "user" && /First said:\nFirst here/.test(message.content)));
  });

  test("an empty team cannot start a chat, and deleting a bot leaves it", async () => {
    const bot = await makeBot();
    const { result: team } = await rpc<Team>("team.save", { name: "Solo", botIds: [bot.id] });
    await rpc("bot.delete", { id: bot.id });
    const updated = (await rpc<Team[]>("team.list")).result.find((item) => item.id === team.id);
    assert.deepEqual(updated?.botIds, []);
    assert.ok((await rpc("chat.send", { text: "hi", model: "m", teamId: team.id })).error);
  });

  test("a chat keeps working after its bot is deleted", async () => {
    const bot = await makeBot({ name: "Gone" });
    const chatId = await talk({ botId: bot.id });
    await finished(chatId);
    await rpc("bot.delete", { id: bot.id });
    await finished(await talk({ chatId }));
    assert.equal((await detail(chatId)).messages[1]?.author, "Gone");
  });

  test("the tool list says which tools ask first", async () => {
    const tools = (await rpc<ToolInfo[]>("tool.list")).result;
    for (const name of ["terminal_run", "files_write", "browser_read", "create_note"]) {
      assert.equal(tools.find((tool) => tool.name === name)?.needsApproval, true, name);
    }
    assert.equal(tools.find((tool) => tool.name === "files_read")?.needsApproval, false);
  });

  describe("Bot browser control", () => {
    const browserTools = [
      "browser_open", "browser_snapshot", "browser_click", "browser_type", "browser_press", "browser_scroll",
      "browser_back", "browser_forward", "browser_reload", "browser_tabs", "browser_new_tab", "browser_switch_tab",
      "browser_close_tab", "browser_screenshot", "browser_wait",
    ];
    const home = () => `http://shop.test:${sitePort}/`;
    /** Plays the calls in order, then finishes. */
    const steps = (calls: [string, object][]) => {
      script = (body, response) => {
        const done = body.messages.filter((message) => message.role === "tool").length;
        const next = calls[done];
        sse(response, next ? [toolCall(next[0], next[1])] : [text("Finished")]);
      };
    };
    const results = async (chatId: string) =>
      (await detail(chatId)).messages.filter((message) => message.role === "tool").map((message) => message.content);
    const allowAll = async (chatId: string) => {
      for (;;) {
        const current = await detail(chatId);
        const waiting = current.approvals.find((item) => item.status === "pending");
        if (waiting) await rpc("approval.decide", { approvalId: waiting.id, approved: true });
        else if (!current.chat.running) return current;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };
    const refOf = (snapshot: string, label: string) => Number(new RegExp(`\\[(\\d+)\\][^\\n]*${label}`).exec(snapshot)?.[1]);
    const closeBrowsers = async () => {
      for (const { id } of (await rpc<{ id: string }[]>("browser.list")).result) await rpc("browser.close", { id });
    };

    test("a bot given only browser_open can still click through a site instead of guessing addresses", async () => {
      const bot = await makeBot({ tools: ["browser_open"] });
      steps([["browser_open", { url: home() }], ["browser_snapshot", {}]]);
      let chatId = await talk({ botId: bot.id });
      await allowAll(chatId);
      const snapshot = (await results(chatId)).at(-1) ?? "";
      assert.match(snapshot, /call browser_click with its number/, "the snapshot says how to press a control");
      steps([["browser_click", { ref: refOf(snapshot, "Continue") }], ["browser_snapshot", {}]]);
      chatId = await talk({ botId: bot.id });
      await allowAll(chatId);
      assert.match((await results(chatId)).at(-1) ?? "", /Arrived/, "the click followed the link");
      await closeBrowsers();
    });

    test("a page's \"Are you sure?\" box after a bot's click is answered OK, and the bot is told", async () => {
      // Chrome under automation would dismiss it as Cancel, so the delete would silently not happen.
      const bot = await makeBot({ tools: ["browser_open"] });
      steps([["browser_open", { url: `${home()}stories` }], ["browser_snapshot", {}]]);
      let chatId = await talk({ botId: bot.id });
      await allowAll(chatId);
      const snapshot = (await results(chatId)).at(-1) ?? "";
      steps([["browser_click", { ref: refOf(snapshot, "Delete story") }], ["browser_snapshot", {}]]);
      chatId = await talk({ botId: bot.id });
      await allowAll(chatId);
      const [click, after] = (await results(chatId)).slice(-2);
      assert.match(click ?? "", /The page asked "Delete this story\?" and Sysmate answered OK/);
      assert.match(after ?? "", /Story deleted/, "the form went through");
      await closeBrowsers();
    });

    test("while the owner has control the bot's action waits, and it carries on after Done", async () => {
      const bot = await makeBot({ tools: ["browser_open"] });
      steps([["browser_open", { url: home() }], ["browser_snapshot", {}]]);
      let chatId = await talk({ botId: bot.id });
      await allowAll(chatId);
      const snapshot = (await results(chatId)).at(-1) ?? "";
      const id = (await rpc<{ id: string }[]>("browser.list")).result[0]?.id as string;
      assert.equal((await rpc<{ ownerControl: boolean }>("browser.takeControl", { id })).result.ownerControl, true);

      steps([["browser_click", { ref: refOf(snapshot, "Continue") }], ["browser_snapshot", {}]]);
      chatId = await talk({ botId: bot.id });
      // Approve as it asks, but leave control with the owner for a while.
      const until = Date.now() + 1_500;
      while (Date.now() < until) {
        const waiting = (await detail(chatId)).approvals.find((item) => item.status === "pending");
        if (waiting) await rpc("approval.decide", { approvalId: waiting.id, approved: true });
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const during = await detail(chatId);
      assert.equal(during.chat.running, true, "the bot is waiting, not finished");
      assert.equal((await results(chatId)).length, 0, "nothing ran while the owner had control");
      assert.equal(
        (await rpc<{ ownerControl: boolean }[]>("browser.list")).result[0]?.ownerControl, true,
        "the bot could not take control back",
      );

      await rpc("browser.done", { id });
      await allowAll(chatId);
      const [click, after] = await results(chatId);
      // The owner may have changed the page, so the bot's old numbers no longer count.
      assert.match(click ?? "", /Take a new snapshot/);
      assert.match(after ?? "", /Shop/, "and then it carries on");
      await closeBrowsers();
    });

    test("a bot opens a page, sees it, clicks, and each action names what it does", async () => {
      const bot = await makeBot({ tools: browserTools });
      steps([["browser_open", { url: home() }], ["browser_snapshot", {}]]);
      let chatId = await talk({ botId: bot.id });
      const open = await pending(chatId);
      assert.equal(open.detail, home());
      assert.equal((await rpc<{ id: string }[]>("browser.list")).result.length, 0, "nothing opens before approval");
      await allowAll(chatId);
      const snapshot = (await results(chatId)).at(-1) ?? "";
      assert.match(snapshot, /Shop/);
      assert.match(snapshot, /Continue/);
      assert.equal((await rpc<{ id: string }[]>("browser.list")).result.length, 1, "it is the owner's visible browser");

      steps([["browser_click", { ref: refOf(snapshot, "Continue") }], ["browser_snapshot", {}]]);
      chatId = await talk({ botId: bot.id });
      const click = await pending(chatId);
      assert.match(click.detail, /Continue/);
      await allowAll(chatId);
      assert.match((await results(chatId)).at(-1) ?? "", /Arrived/);
      await closeBrowsers();
    });

    test("typing works, and password fields are refused", async () => {
      const bot = await makeBot({ tools: browserTools });
      steps([["browser_open", { url: home() }], ["browser_snapshot", {}]]);
      let chatId = await talk({ botId: bot.id });
      await allowAll(chatId);
      const snapshot = (await results(chatId)).at(-1) ?? "";

      steps([["browser_type", { ref: refOf(snapshot, "Search"), text: "shoes" }], ["browser_type", { ref: refOf(snapshot, "Password"), text: "hunter2" }]]);
      chatId = await talk({ botId: bot.id });
      await allowAll(chatId);
      const [typed, refused] = await results(chatId);
      assert.match(typed ?? "", /Typed/);
      assert.match(refused ?? "", /password/i);
      await closeBrowsers();
    });

    test("private addresses and stale elements are refused", async () => {
      const bot = await makeBot({ tools: browserTools });
      steps([["browser_open", { url: "http://127.0.0.1:8080/v1/models" }], ["browser_click", { ref: 99 }]]);
      const chatId = await talk({ botId: bot.id });
      await allowAll(chatId);
      const [blocked, stale] = await results(chatId);
      assert.match(blocked ?? "", /public web addresses/);
      assert.match(stale ?? "", /snapshot/);
      await closeBrowsers();
    });

    test("a denied click doesn't happen, and a bot without the tools can't control it", async () => {
      const bot = await makeBot({ tools: browserTools });
      steps([["browser_open", { url: home() }], ["browser_snapshot", {}]]);
      let chatId = await talk({ botId: bot.id });
      await allowAll(chatId);
      const ref = refOf((await results(chatId)).at(-1) ?? "", "Continue");

      steps([["browser_click", { ref }], ["browser_snapshot", {}]]);
      chatId = await talk({ botId: bot.id });
      await rpc("approval.decide", { approvalId: (await pending(chatId)).id, approved: false });
      await finished(chatId);
      assert.doesNotMatch((await results(chatId)).at(-1) ?? "", /Arrived/);

      const plain = await makeBot({ tools: [] });
      steps([["browser_click", { ref }]]);
      chatId = await talk({ botId: plain.id });
      await finished(chatId);
      assert.deepEqual((await detail(chatId)).approvals, []);
      assert.match((await results(chatId))[0] ?? "", /not available/);
      await closeBrowsers();
    });

    test("the owner's setting lets a bot work without asking, for the browser only", async () => {
      await rpc("settings.set", { key: "sysmate.browser.agentApproval", value: "auto" });
      const bot = await makeBot({ tools: [...browserTools, "terminal_run"] });
      steps([["browser_open", { url: home() }], ["browser_snapshot", {}]]);
      let chatId = await talk({ botId: bot.id });
      await finished(chatId);
      assert.deepEqual((await detail(chatId)).approvals, []);
      assert.match((await results(chatId)).at(-1) ?? "", /Shop/);

      steps([["terminal_run", { command: "true" }]]);
      chatId = await talk({ botId: bot.id });
      assert.equal((await pending(chatId)).tool, "terminal_run");
      await allowAll(chatId);
      await rpc("settings.set", { key: "sysmate.browser.agentApproval", value: "ask" });
      await closeBrowsers();
    });
  });

  describe("MCP bridge", () => {
    const post = (headers: Record<string, string>, body: object = { jsonrpc: "2.0", id: 1, method: "tools/list" }) =>
      fetch(`${ORIGIN}/v1/mcp`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

    test("a CLI's tool calls reach Sysmate's tools and the same approval card", async () => {
      const bot = await makeBot({ tools: ["terminal_run", "browser_snapshot"], model: "claude-code:sonnet" });
      const chatId = (await rpc<{ id: string }>("chat.send", { text: "use-mcp", botId: bot.id })).result.id;
      const approval = await pending(chatId);
      assert.equal(approval.detail, "echo via-mcp > mcp.txt");
      assert.equal(existsSync(join(workspace, "mcp.txt")), false);
      // Reading pages brings the controls to use them (click, type, back), as for any bot.
      assert.deepEqual(
        JSON.parse(readFileSync(join(cliDir, "claude.tools"), "utf8")).sort(),
        withBrowserControls(["terminal_run", "browser_snapshot"]).sort(),
      );

      await rpc("approval.decide", { approvalId: approval.id, approved: true });
      await finished(chatId);
      assert.equal(readFileSync(join(workspace, "mcp.txt"), "utf8"), "via-mcp\n");
      assert.equal((await detail(chatId)).messages.at(-1)?.content, "Ran it");
      assert.equal(readFileSync(join(cliDir, "claude.cwd"), "utf8").endsWith("cli-empty"), true);
    });

    test("a CLI's browser step shows on the chat like a model's", async () => {
      const bot = await makeBot({ tools: ["browser_snapshot"], model: "claude-code:sonnet" });
      const chatId = (await rpc<{ id: string }>("chat.send", { text: "use-browser-mcp", botId: bot.id })).result.id;
      await finished(chatId);
      const reply = (await detail(chatId)).messages.at(-1);
      assert.equal(reply?.content, "Looked");
      assert.equal(reply?.toolCalls[0]?.name, "browser_snapshot");
      const steps = (await rpc<{ toolCallId: string; ok: boolean }[]>("browser.steps", { chatId })).result;
      assert.equal(steps[0]?.toolCallId, reply?.toolCalls[0]?.id);
    });

    test("Claude Code's own read-only default removes tools that ask first, for it alone", async () => {
      const bot = await makeBot({ tools: ["terminal_run", "browser_snapshot"], model: "claude-code:sonnet" });
      await rpc("settings.set", { key: "sysmate.agents.permission.claude", value: "readOnly" });
      const chatId = (await rpc<{ id: string }>("chat.send", { text: "use-browser-mcp", botId: bot.id })).result.id;
      await finished(chatId);
      await rpc("settings.set", { key: "sysmate.agents.permission.claude", value: "ask" });
      const steps = (await rpc<unknown[]>("browser.steps", { chatId })).result;
      assert.equal(steps.length, 1, "a read tool still works");
      const denied = (await rpc<{ id: string }>("chat.send", { text: "use-mcp", botId: bot.id })).result.id;
      assert.ok((await pending(denied)).id, "asking works again once the default is back");
      await rpc("approval.decide", { approvalId: (await pending(denied)).id, approved: false });
      await finished(denied);
    });

    test("a denied MCP call never runs", async () => {
      const bot = await makeBot({ tools: ["terminal_run"], model: "claude-code:sonnet" });
      rmSync(join(workspace, "mcp.txt"), { force: true });
      const chatId = (await rpc<{ id: string }>("chat.send", { text: "use-mcp", botId: bot.id })).result.id;
      await rpc("approval.decide", { approvalId: (await pending(chatId)).id, approved: false });
      await finished(chatId);
      assert.equal(existsSync(join(workspace, "mcp.txt")), false);
      assert.equal((await detail(chatId)).messages.at(-1)?.content, "Denied");
    });

    test("a token dies with its run, and the config file is removed", async () => {
      const { headers } = JSON.parse(readFileSync(join(cliDir, "claude.bridge"), "utf8")) as { headers: Record<string, string> };
      assert.equal((await post(headers)).status, 401);
      const leftovers = readdirSync(join(root, "data/cli-empty"));
      assert.deepEqual(leftovers, []);
    });

    test("no token, a wrong token, and any browser origin are refused", async () => {
      assert.equal((await post({})).status, 401);
      assert.equal((await post({ authorization: "Bearer wrong" })).status, 401);
      assert.equal((await post({ origin: "https://evil.example", authorization: "Bearer x" })).status, 403);
      assert.equal((await post({ origin: ORIGIN, cookie, [CSRF_HEADER]: csrf })).status, 403);
    });
  });

  describe("CLI providers", () => {
    test("installed CLIs appear as models", async () => {
      const { result } = await rpc<{ models: string[] }>("model.list");
      assert.ok(result.models.includes("claude-code:sonnet"));
      assert.ok(result.models.includes("codex:default"));
    });

    test("Claude Code replies, streams, and runs with its tools off in an empty folder", async () => {
      const chatId = (await rpc<{ id: string }>("chat.send", { text: "hello cli", model: "claude-code:sonnet" })).result.id;
      await finished(chatId);
      const reply = (await detail(chatId)).messages.at(-1);
      assert.equal(reply?.content, "Hello from Claude");
      assert.equal(reply?.outputTokens, 2);

      const args = readFileSync(join(cliDir, "claude.args"), "utf8").split("\n");
      assert.equal(args[args.indexOf("--tools") + 1], "");
      assert.ok(args.includes("--strict-mcp-config"));
      assert.equal(args.includes("--dangerously-skip-permissions"), false);
      assert.match(readFileSync(join(cliDir, "claude.stdin"), "utf8"), /hello cli/);
      assert.match(readFileSync(join(cliDir, "claude.cwd"), "utf8"), /cli-empty/);
    });


    test("Codex runs read-only and a failure tells the owner to sign in", async () => {
      const chatId = (await rpc<{ id: string }>("chat.send", { text: "hi", model: "codex:default" })).result.id;
      await finished(chatId);
      const args = readFileSync(join(cliDir, "codex.args"), "utf8").split("\n");
      assert.equal(args[args.indexOf("--sandbox") + 1], "read-only");
      assert.ok(args.includes("features.shell_tool=false"));
      assert.match((await detail(chatId)).messages.at(-1)?.error ?? "", /sign in/);
    });
  });
});
