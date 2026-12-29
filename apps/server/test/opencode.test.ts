import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { CSRF_HEADER, type ChatDetail } from "@sysmate/contracts";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createTestDatabase } from "./test-database.js";

const PORT = 19921;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const PASSWORD = "synthetic-test-password-0123456789";
const pendingCsrf = async (): Promise<string> => {
  const response = await fetch(`${ORIGIN}/v1/auth/bootstrap`, { headers: { origin: ORIGIN } });
  return (await response.json() as { csrfToken: string }).csrfToken;
};

const sse = (response: ServerResponse, chunks: unknown[]) => {
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const chunk of chunks) response.write(`data: ${JSON.stringify(chunk)}\n\n`);
  response.end("data: [DONE]\n\n");
};
const text = (value: string) => ({ choices: [{ delta: { content: value } }] });

/**
 * A stand-in for `opencode run --format json`. What each model does comes from `opencode.plan`
 * ({ "<model>": "ok" | "limit" | "tool-then-fail" }); every run's model is appended to `opencode.calls`.
 */
const FAKE_OPENCODE = `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("2.4.2"); process.exit(0); }
const model = args[args.indexOf("-m") + 1].replace(/^opencode\\//, "");
fs.appendFileSync(__filename + ".calls", model + "\\n");
fs.writeFileSync(__filename + ".args", args.join("\\n"));
const configPath = process.env.OPENCODE_CONFIG;
fs.writeFileSync(__filename + ".config", configPath ? fs.readFileSync(configPath, "utf8") : "");
const plan = JSON.parse(fs.readFileSync(__filename + ".plan", "utf8"));
const out = (line) => console.log(JSON.stringify(line));
(async () => {
  fs.writeFileSync(__filename + ".stdin", fs.readFileSync(0, "utf8"));
  out({ type: "step_start", part: { type: "step-start" } });
  const what = plan[model] || "ok";
  if (what === "limit") {
    out({ type: "error", error: { type: "provider.free-limit", message: "Free usage limit reached." } });
    process.exit(1);
  }
  if (what === "tool-then-fail") {
    const server = JSON.parse(fs.readFileSync(configPath, "utf8")).mcp.sysmate;
    const rpc = async (method, params) => (await fetch(server.url, {
      method: "POST", headers: { ...server.headers, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    })).json();
    await rpc("initialize", {});
    await rpc("tools/call", { name: "files_list", arguments: {} });
    out({ type: "error", error: { type: "provider.error", message: "Lost the connection." } });
    process.exit(1);
  }
  out({ type: "step_finish", part: { type: "step-finish", reason: "tool-calls", tokens: { input: 1, output: 1 } } });
  out({ type: "text", part: { type: "text", text: "Free reply from " + model } });
  out({ type: "step_finish", part: { type: "step-finish", reason: "stop", tokens: { input: 7, output: 3 } } });
})();
`;

describe("OpenCode engine and the free-first fallback", () => {
  let root: string;
  let cliDir: string;
  let model: Server;
  let modelCalls: number;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let cookie: string;
  let csrf: string;

  const opencode = () => join(cliDir, "opencode");
  const plan = (value: Record<string, string>) => writeFileSync(`${opencode()}.plan`, JSON.stringify(value));
  const calls = () => (existsSync(`${opencode()}.calls`) ? readFileSync(`${opencode()}.calls`, "utf8").trim().split("\n") : []);

  const rpc = async <T = unknown>(method: string, params?: unknown) => {
    const response = await fetch(`${ORIGIN}/v1/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, cookie, [CSRF_HEADER]: csrf },
      body: JSON.stringify({ method, params }),
    });
    return (await response.json()) as { result: T; error?: { code: string; message: string } };
  };
  const detail = async (chatId: string) => (await rpc<ChatDetail>("chat.get", { chatId })).result;
  const reply = async (prompt: string) => {
    const chatId = (await rpc<{ id: string }>("chat.send", { text: prompt, model: "opencode:free" })).result.id;
    for (let attempt = 0; attempt < 500; attempt += 1) {
      if (!(await detail(chatId)).chat.running) return (await detail(chatId)).messages.at(-1);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail("Timed out waiting for the reply");
  };

  before(async () => {
    const databaseUrl = await createTestDatabase();
    root = mkdtempSync(join(tmpdir(), "sysmate-opencode-"));
    cliDir = join(root, "cli");
    mkdirSync(cliDir);
    writeFileSync(join(root, "password"), PASSWORD, { mode: 0o600 });
    writeFileSync(opencode(), FAKE_OPENCODE);
    chmodSync(opencode(), 0o755);

    model = createServer((request, response) => {
      if (request.url?.endsWith("/models")) {
        response.end(JSON.stringify({ data: [{ id: "local-model" }] }));
        return;
      }
      request.resume();
      request.on("end", () => {
        modelCalls += 1;
        sse(response, [text("Local reply")]);
      });
    });
    await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));

    app = await buildApp(loadConfig({
      SYSMATE_PORT: String(PORT),
      SYSMATE_DATA_DIR: join(root, "data"),
      SYSMATE_CONFIG_DIR: join(root, "config"),
      SYSMATE_WEB_DIR: join(root, "web"),
      SYSMATE_PASSWORD_FILE: join(root, "password"),
      SYSMATE_DATABASE_URL: databaseUrl,
      SYSMATE_CLI_DIR: cliDir,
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
    modelCalls = 0;
    rmSync(`${opencode()}.calls`, { force: true });
    plan({});
  });

  test("OpenCode's free models appear as models", async () => {
    const { result } = await rpc<{ models: string[] }>("model.list");
    assert.ok(result.models.includes("opencode:free"));
    assert.ok(result.models.includes("opencode:deepseek-v4.1-flash-free"));
  });

  test("a free reply runs OpenCode with its own tools off, Sysmate's bridge, and the prompt on stdin", async () => {
    const message = await reply("hello free");
    assert.equal(message?.content, "Free reply from deepseek-v4.1-flash-free");
    assert.equal(message?.outputTokens, 3);
    assert.deepEqual(calls(), ["deepseek-v4.1-flash-free"]);

    const args = readFileSync(`${opencode()}.args`, "utf8").split("\n");
    assert.ok(args.includes("--standalone"));
    assert.equal(args[args.indexOf("--format") + 1], "json");
    assert.equal(args.some((arg) => arg.includes("hello free")), false, "the prompt never goes on the command line");
    assert.match(readFileSync(`${opencode()}.stdin`, "utf8"), /hello free/);

    const config = JSON.parse(readFileSync(`${opencode()}.config`, "utf8"));
    assert.deepEqual(config.tools, { "*": false, "sysmate_*": true });
    assert.equal(config.permission["*"], "deny");
    assert.equal(config.mcp.sysmate.type, "remote");
    assert.match(config.mcp.sysmate.headers.Authorization, /^Bearer /);
  });

  test("at the free limit it moves to the next free model", async () => {
    plan({ "deepseek-v4.1-flash-free": "limit" });
    const message = await reply("second");
    assert.equal(message?.content, "Free reply from hy4-flash-free");
    assert.deepEqual(calls(), ["deepseek-v4.1-flash-free", "hy4-flash-free"]);
    assert.equal(modelCalls, 0);
  });

  test("when every free model is at its limit, the local model answers", async () => {
    plan({ "deepseek-v4.1-flash-free": "limit", "hy4-flash-free": "limit" });
    const message = await reply("third");
    assert.equal(message?.content, "Local reply");
    assert.equal(message?.error ?? null, null);
    assert.equal(modelCalls, 1);
  });

  test("after a tool has run, a failure is not retried on another model", async () => {
    plan({ "deepseek-v4.1-flash-free": "tool-then-fail" });
    const message = await reply("list my files");
    assert.match(message?.error ?? "", /OpenCode could not reply/);
    assert.deepEqual(calls(), ["deepseek-v4.1-flash-free"]);
    assert.equal(modelCalls, 0);
  });
});
