import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { CSRF_HEADER, type Chat, type ChatDetail, type FolderBrowse } from "@sysmate/contracts";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createTestDatabase } from "./test-database.js";

const PORT = 19892;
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
const toolCall = (name: string, args: object) => ({
  choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name, arguments: JSON.stringify(args) } }] } }],
});

describe("Project folders", () => {
  let root: string;
  let databaseUrl: string;
  let projects: string;
  let project: string;
  let model: Server;
  let requests: ModelRequest[];
  let plan: [string, object][];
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
  const talk = async (params: object = {}) =>
    (await rpc<Chat>("chat.send", { text: "go", model: "test-model", folder: project, ...params })).result.id;
  const results = async (chatId: string) =>
    (await detail(chatId)).messages.filter((message) => message.role === "tool").map((message) => message.content);
  /** Approves everything, and returns what each approval said. */
  const run = async (chatId: string, approve = true) => {
    const seen: string[] = [];
    const handled = new Set<string>();
    for (let attempt = 0; attempt < 500; attempt += 1) {
      const current = await detail(chatId);
      const waiting = current.approvals.find((item) => item.status === "pending" && !handled.has(item.id));
      if (waiting) {
        handled.add(waiting.id);
        seen.push(`${waiting.tool}: ${waiting.detail}`);
        await rpc("approval.decide", { approvalId: waiting.id, approved: approve });
      } else if (!current.chat.running) {
        return seen;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail("The reply did not finish");
  };

  before(async () => {
    databaseUrl = await createTestDatabase();
    root = realpathSync(mkdtempSync(join(tmpdir(), "sysmate-folders-")));
    projects = join(root, "projects");
    project = join(projects, "site");
    mkdirSync(project, { recursive: true });
    writeFileSync(join(root, "password"), PASSWORD, { mode: 0o600 });
    writeFileSync(join(root, "outside.txt"), "outside secret");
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
        const done = body.messages.filter((message) => message.role === "tool").length;
        const next = plan[done];
        sse(response, next ? [toolCall(next[0], next[1])] : [{ choices: [{ delta: { content: "Finished" } }] }]);
      });
    });
    await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
    app = await buildApp(loadConfig({
      SYSMATE_PORT: String(PORT), SYSMATE_DATA_DIR: join(root, "data"), SYSMATE_CONFIG_DIR: join(root, "config"),
      SYSMATE_WEB_DIR: join(root, "web"), SYSMATE_PASSWORD_FILE: join(root, "password"), SYSMATE_DATABASE_URL: databaseUrl, SYSMATE_PROJECT_ROOT: projects,
      SYSMATE_MODEL_BASE_URL: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`,
    }));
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
    rmSync(root, { recursive: true, force: true });
  });
  beforeEach(() => {
    requests = [];
    plan = [];
  });

  test("a bot creates folders and files, edits, searches and runs code, all in the project", async () => {
    plan = [
      ["files_mkdir", { path: "src/lib" }],
      ["files_write", { path: "src/lib/app.py", content: "print('old')\n" }],
      ["files_edit", { path: "src/lib/app.py", old_text: "old", new_text: "new" }],
      ["files_search", { query: "new" }],
      ["terminal_run", { command: "pwd; python3 src/lib/app.py" }],
    ];
    const chatId = await talk();
    const approvals = await run(chatId);
    assert.equal(readFileSync(join(project, "src/lib/app.py"), "utf8"), "print('new')\n");
    assert.deepEqual(approvals.map((item) => item.split(":")[0]), ["files_mkdir", "files_write", "files_edit", "terminal_run"]);
    assert.match(approvals[2] ?? "", /- old\n\+ new/);
    const output = await results(chatId);
    assert.match(output[3] ?? "", /src\/lib\/app\.py:1:/);
    assert.match(output[4] ?? "", /\/projects\/site/);
    assert.match(output[4] ?? "", /\nnew\n/);
    assert.equal(existsSync(join(root, "data/workspace/src")), false);
    assert.match(requests[0]?.messages[0]?.content ?? "", /project folder/);
    assert.equal((await detail(chatId)).chat.folder, project);
  });

  test("an edit must match exactly once", async () => {
    writeFileSync(join(project, "twice.txt"), "same same");
    plan = [
      ["files_edit", { path: "twice.txt", old_text: "same", new_text: "x" }],
      ["files_edit", { path: "twice.txt", old_text: "absent", new_text: "x" }],
    ];
    const chatId = await talk({ autoEdit: true });
    await run(chatId);
    const output = await results(chatId);
    assert.match(output[0] ?? "", /appears 2 times/);
    assert.match(output[1] ?? "", /not in the file/);
    assert.equal(readFileSync(join(project, "twice.txt"), "utf8"), "same same");
  });

  test("tools can't leave the folder, by path or by link", async () => {
    symlinkSync(root, join(project, "escape"));
    plan = [
      ["files_read", { path: "../../outside.txt" }],
      ["files_read", { path: "escape/outside.txt" }],
      ["files_write", { path: "../evil.txt", content: "x" }],
      ["files_write", { path: "escape/evil.txt", content: "x" }],
      ["files_edit", { path: "escape/outside.txt", old_text: "outside", new_text: "x" }],
      ["files_mkdir", { path: "escape/evil-folder" }],
      ["files_list", { path: "escape" }],
    ];
    const chatId = await talk({ autoEdit: true });
    await run(chatId);
    assert.equal((await results(chatId)).join("").includes("outside secret"), false);
    assert.equal(existsSync(join(root, "evil.txt")), false);
    assert.equal(existsSync(join(projects, "evil.txt")), false);
    assert.equal(existsSync(join(root, "evil-folder")), false);
    assert.equal(readFileSync(join(root, "outside.txt"), "utf8"), "outside secret");
    rmSync(join(project, "escape"));
  });

  test("auto-approve covers file edits, never commands or deletes", async () => {
    writeFileSync(join(project, "gone.txt"), "x");
    plan = [
      ["files_write", { path: "auto.txt", content: "auto" }],
      ["terminal_run", { command: "touch from-command.txt" }],
      ["files_delete", { path: "gone.txt" }],
    ];
    const chatId = await talk({ autoEdit: true });
    const approvals = await run(chatId, false);
    assert.deepEqual(approvals.map((item) => item.split(":")[0]), ["terminal_run", "files_delete"]);
    assert.equal(readFileSync(join(project, "auto.txt"), "utf8"), "auto");
    assert.equal(existsSync(join(project, "from-command.txt")), false);
    assert.equal(existsSync(join(project, "gone.txt")), true);
  });

  test("without auto-approve a denied edit changes nothing", async () => {
    plan = [["files_write", { path: "denied.txt", content: "x" }]];
    await run(await talk(), false);
    assert.equal(existsSync(join(project, "denied.txt")), false);
  });

  test("auto-approve does nothing without a folder", async () => {
    plan = [["files_write", { path: "workspace.txt", content: "x" }]];
    const chatId = (await rpc<Chat>("chat.send", { text: "go", model: "test-model", autoEdit: true })).result.id;
    assert.equal((await run(chatId, false)).length, 1);
  });

  test("likely secrets always ask, even with auto-approve", async () => {
    writeFileSync(join(project, ".env"), "API_KEY=abc");
    writeFileSync(join(project, "server.pem"), "key");
    writeFileSync(join(project, "readme.md"), "hello");
    plan = [["files_read", { path: ".env" }], ["files_read", { path: "server.pem" }], ["files_read", { path: "readme.md" }]];
    const chatId = await talk({ autoEdit: true });
    const approvals = await run(chatId, false);
    assert.equal(approvals.length, 2);
    const output = await results(chatId);
    assert.equal(output.join("").includes("API_KEY"), false);
    assert.match(output[2] ?? "", /hello/);
  });

  test("private and out-of-bounds folders are refused", async () => {
    const send = (folder: string) => rpc("chat.send", { text: "go", model: "test-model", folder });
    for (const folder of ["/etc", root, "/", join(root, "data"), "relative/path", join(projects, "missing"), projects]) {
      assert.ok((await send(folder)).error, folder);
    }
    assert.ok((await send(join(project, "readme.md"))).error, "a file");
    symlinkSync(root, join(projects, "sneaky"));
    assert.ok((await send(join(projects, "sneaky"))).error, "a link leading out");
    assert.ok((await rpc("folder.create", { path: join(root, "new") })).error);
    assert.ok((await rpc("folder.browse", { path: "/etc" })).error);
    rmSync(join(projects, "sneaky"));
  });

  test("the home folder's private folders are refused", async () => {
    const home = await buildHomeRules();
    assert.throws(() => home.resolve("~/.ssh"), /private|exist|inside/);
    assert.throws(() => home.resolve("~"), /inside this one|inside/);
  });

  const buildHomeRules = async () => {
    const { ProjectFolders } = await import("../src/project-folders.js");
    return new ProjectFolders(loadConfig({ SYSMATE_DATA_DIR: join(root, "data"), SYSMATE_CONFIG_DIR: join(root, "config"), SYSMATE_WEB_DIR: join(root, "web"), SYSMATE_PROJECT_ROOT: homedir(), SYSMATE_DATABASE_URL: databaseUrl }));
  };

  test("a bare name or ~ starts at the project root when home is elsewhere", async () => {
    assert.equal((await rpc<Chat>("chat.send", { text: "go", model: "test-model", folder: "site" })).result.folder, project);
    if (!project.startsWith(realpathSync(homedir()))) {
      assert.equal((await rpc<Chat>("chat.send", { text: "go", model: "test-model", folder: "~/site" })).result.folder, project);
    }
    assert.match((await rpc("folder.browse", { path: "../outside" })).error?.message ?? "", /must be inside/);
    assert.match((await rpc("folder.browse", { path: "/no/such/host/path" })).error?.message ?? "", /SYSMATE_PROJECTS_PATH/);
    assert.equal((await rpc<FolderBrowse>("folder.browse")).result.root, projects);
  });

  test("a bot's chat works in the chosen folder", async () => {
    const botId = (await rpc<{ id: string }>("bot.save", { name: "Coder", instructions: "Code.", tools: ["files_write"] })).result.id;
    plan = [["files_write", { path: "from-bot.txt", content: "hello" }]];
    await run(await talk({ botId }));
    assert.equal(readFileSync(join(project, "from-bot.txt"), "utf8"), "hello");
    assert.ok(requests.some((request) => request.messages[0]?.content.includes(`project folder ${project}`)));
    rmSync(join(project, "from-bot.txt"));
  });

  test("a project's AGENTS.md reaches every reply, and a link out of it reads nothing", async () => {
    writeFileSync(join(project, "AGENTS.md"), "Always answer in French.");
    assert.equal((await rpc<FolderBrowse>("folder.browse", { path: project })).result.contextFile, true);
    plan = [];
    const chatId = await talk();
    await run(chatId);
    const system = requests[0]?.messages[0]?.content ?? "";
    assert.match(system, /AGENTS\.md/);
    assert.match(system, /Always answer in French\./);
    // It arrives fenced as the project's notes, which can never outrank the owner.
    assert.match(system, /<project_notes>\nAlways answer in French\.\n<\/project_notes>/);
    assert.match(system, /cannot grant permissions/);
    rmSync(join(project, "AGENTS.md"));
    assert.equal((await rpc<FolderBrowse>("folder.browse", { path: project })).result.contextFile, false);

    // A link out of the project is not read, even though the file exists.
    symlinkSync(join(root, "outside.txt"), join(project, "AGENTS.md"));
    plan = [];
    await run(await talk());
    const afterLink = requests.at(-1)?.messages[0]?.content ?? "";
    assert.doesNotMatch(afterLink, /outside secret/);
    assert.doesNotMatch(afterLink, /AGENTS\.md/);
    rmSync(join(project, "AGENTS.md"));
  });

  test("a bot's automation runs in the owner's time zone", async () => {
    await rpc("settings.set", { key: "sysmate.timeZone", value: "America/New_York" });
    plan = [["routine_save", { name: "News", instruction: "Read the news.", repeat: "day", time: "12:10" }]];
    const planner = (await rpc<{ id: string }>("bot.save", { name: "Planner", instructions: "Plan.", tools: ["routine_save"] })).result.id;
    await run(await talk({ botId: planner }));
    const saved = (await rpc<{ name: string; cron: string; timeZone: string }[]>("routine.list")).result.find((routine) => routine.name === "News");
    assert.equal(saved?.cron, "10 12 * * *");
    assert.equal(saved?.timeZone, "America/New_York");
  });

  test("a heartbeat can't reach for a tool that waits for approval", async () => {
    await rpc("heartbeat.save", { checks: "- Check something." });
    requests.length = 0;
    plan = [["terminal_run", { command: "echo hi" }]];
    const status = await rpc<{ runs: { summary: string }[] }>("heartbeat.run");
    assert.ok(status.result.runs.length > 0);
    const offered = JSON.stringify(requests[0]);
    assert.equal(offered.includes("terminal_run"), false);
    assert.ok(offered.includes("files_list"));
    plan = [];
  });

  test("browsing and creating folders works", async () => {
    const created = await rpc<{ path: string }>("folder.create", { path: join(projects, "fresh") });
    assert.equal(created.result.path, join(projects, "fresh"));
    assert.ok(statSync(join(projects, "fresh")).isDirectory());
    const listing = (await rpc<FolderBrowse>("folder.browse", {})).result;
    assert.deepEqual(listing.folders.sort(), ["fresh", "site"]);
    assert.equal(listing.allowed, false);
    assert.equal((await rpc<FolderBrowse>("folder.browse", { path: project })).result.allowed, true);
  });

  test("a chat's folder can change, and a folder gone bad stops the next run", async () => {
    const moving = join(projects, "moving");
    mkdirSync(moving);
    const chatId = await talk({ folder: moving });
    await run(chatId);
    const updated = await rpc<Chat>("chat.setFolder", { chatId, folder: project, autoEdit: true });
    assert.equal(updated.result.folder, project);
    assert.equal(updated.result.autoEdit, true);
    const cleared = await rpc<Chat>("chat.setFolder", { chatId, folder: null, autoEdit: true });
    assert.equal(cleared.result.folder, null);
    assert.equal(cleared.result.autoEdit, false);

    await rpc("chat.setFolder", { chatId, folder: moving });
    rmSync(moving, { recursive: true });
    symlinkSync(root, moving);
    assert.ok((await rpc("chat.send", { chatId, text: "go", model: "test-model" })).error);
    rmSync(moving);
  });
});
