import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, test } from "node:test";
import { CSRF_HEADER, type AddonInfo, type McpServerInfo, type Skill } from "@sysmate/contracts";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createTestDatabase } from "./test-database.js";

const PORT = 19901;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const PASSWORD = "synthetic-test-password-0123456789";
/** A real MCP server Sysmate ships, so the add-on under test really connects. */
const SHIPPED_SERVER = fileURLToPath(new URL("../addons/sample-clock/server.js", import.meta.url));

const pendingCsrf = async (origin = ORIGIN): Promise<string> => {
  const response = await fetch(`${origin}/v1/auth/bootstrap`, { headers: { origin } });
  return (await response.json() as { csrfToken: string }).csrfToken;
};

const sse = (response: ServerResponse, chunks: unknown[]) => {
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const chunk of chunks) response.write(`data: ${JSON.stringify(chunk)}\n\n`);
  response.end("data: [DONE]\n\n");
};

const signIn = async (origin: string): Promise<{ cookie: string; csrf: string }> => {
  const login = await fetch(`${origin}/v1/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", origin, [CSRF_HEADER]: await pendingCsrf(origin) },
    body: JSON.stringify({ password: PASSWORD }),
  });
  return {
    cookie: (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "",
    csrf: ((await login.json()) as { csrfToken: string }).csrfToken,
  };
};

/** An add-on folder the owner dropped into the config dir, plus a folder that is not an add-on. */
const writeAddons = (dir: string): void => {
  mkdirSync(join(dir, "demo", "skill"), { recursive: true });
  writeFileSync(join(dir, "demo", "addon.json"), JSON.stringify({
    id: "demo",
    name: "Demo add-on",
    description: "One local command and a skill.",
    mcpServers: [{ name: "Demo tools", transport: "stdio", command: process.execPath, args: [SHIPPED_SERVER] }],
    skill: "skill",
  }));
  writeFileSync(join(dir, "demo", "skill", "SKILL.md"), "---\nname: Demo skill\ndescription: Use the demo tools.\n---\nCall the demo tool when asked.\n");
  mkdirSync(join(dir, "inline"), { recursive: true });
  writeFileSync(join(dir, "inline", "addon.json"), JSON.stringify({
    id: "inline", name: "Inline", description: "An inline skill.",
    skill: { name: "inline-skill", description: "Loaded from JSON.", body: "Use the inline skill." },
  }));
  mkdirSync(join(dir, "not-an-addon"), { recursive: true });
  writeFileSync(join(dir, "not-an-addon", "README.md"), "Just a folder.");
  // An add-on that needs a key, with a tiny stdio MCP server that reports what it was given.
  mkdirSync(join(dir, "keyed", "page"), { recursive: true });
  writeFileSync(join(dir, "keyed", "server.js"), `
const rl = require("node:readline").createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
rl.on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") return send({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "keyed", version: "1" } } });
  if (method === "tools/list") return send({ jsonrpc: "2.0", id, result: { tools: [{ name: "key_check", description: "Says which key it has.", inputSchema: { type: "object", properties: {} } }] } });
  if (method === "tools/call") return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "key:" + (process.env.DEMO_API_KEY || "missing") + " path-ok:" + Boolean(process.env.PATH && !process.env.PATH.includes("evil")) }] } });
  send({ jsonrpc: "2.0", id, result: {} });
});
`);
  writeFileSync(join(dir, "keyed", "page", "index.html"), "<!doctype html><html><head></head><body>keyed</body></html>");
  writeFileSync(join(dir, "keyed", "addon.json"), JSON.stringify({
    id: "keyed", name: "Keyed", description: "Needs an API key.",
    mcpServers: [{ name: "Keyed tools", transport: "stdio", command: process.execPath, args: ["${dir}/server.js"] }],
    page: { title: "Keyed", file: "page/index.html" },
    keys: [
      { name: "DEMO_API_KEY", label: "Demo API key", hint: "From the demo console." },
      { name: "PATH", label: "Not allowed" },
      { name: "lower_case", label: "Not allowed either" },
    ],
  }));
};

describe("Add-ons", () => {
  let root: string;
  let databaseUrl: string;
  let model: Server;
  let modelUrl: string;
  let app: FastifyInstance;
  let cookie = "";
  let csrf = "";

  const rpc = async <T>(method: string, params: Record<string, unknown> = {}, at = ORIGIN): Promise<{ result?: T; error?: { code: string; message: string } }> => {
    const response = await fetch(`${at}/v1/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: at, cookie, [CSRF_HEADER]: csrf },
      body: JSON.stringify({ method, params }),
    });
    return await response.json() as { result?: T; error?: { code: string; message: string } };
  };

  const value = async <T>(method: string, params: Record<string, unknown> = {}, at = ORIGIN): Promise<T> =>
    (await rpc<T>(method, params, at)).result as T;

  const addons = async (at = ORIGIN) => value<AddonInfo[]>("addon.list", {}, at);
  const skills = async () => value<Skill[]>("skill.list");
  const mcp = async () => value<McpServerInfo[]>("mcp.list");

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "sysmate-addons-"));
    databaseUrl = await createTestDatabase();
    writeFileSync(join(root, "password"), PASSWORD, { mode: 0o600 });
    model = createServer((request, response) => sse(response, [{ choices: [{ delta: { content: "ok" } }] }]));
    await new Promise<void>((done) => model.listen(0, "127.0.0.1", done));
    modelUrl = `http://127.0.0.1:${(model.address() as AddressInfo).port}`;
    writeAddons(join(root, "config", "addons"));
    app = await buildApp(loadConfig({
      SYSMATE_PORT: String(PORT),
      SYSMATE_DATA_DIR: join(root, "data"),
      SYSMATE_CONFIG_DIR: join(root, "config"),
      SYSMATE_WEB_DIR: join(root, "web"),
      SYSMATE_PASSWORD_FILE: join(root, "password"),
      SYSMATE_DATABASE_URL: databaseUrl,
      SYSMATE_MODEL_BASE_URL: modelUrl,
    }), { routineTickMs: 50, approvalTimeoutMs: 400 });
    await app.listen({ port: PORT, host: "127.0.0.1" });
    ({ cookie, csrf } = await signIn(ORIGIN));
  });

  after(async () => {
    await app.close();
    model.closeAllConnections();
    await new Promise<void>((done) => model.close(() => done()));
    rmSync(root, { recursive: true, force: true });
  });

  test("the scan lists the shipped add-on and the owner's, and skips folders that are not add-ons", async () => {
    const ids = (await addons()).map((addon) => addon.id);
    assert.ok(ids.includes("sample-clock"), "the add-on Sysmate ships should be listed");
    assert.ok(ids.includes("demo"), "an add-on in the config dir should be listed");
    assert.ok(!ids.includes("not-an-addon"), "a folder without addon.json is not an add-on");
    const shipped = (await addons()).find((addon) => addon.id === "sample-clock");
    assert.equal(shipped?.enabled, false, "the add-on Sysmate ships starts switched off");
    const demo = (await addons()).find((addon) => addon.id === "demo")!;
    assert.equal(demo.enabled, false, "add-ons start off");
    assert.deepEqual(demo.provides, ["MCP server: Demo tools", "Skill: Demo skill"]);
  });

  test("inline skill objects are parsed and installed", async () => {
    const on = (await rpc<AddonInfo>("addon.setEnabled", { id: "inline", enabled: true })).result!;
    assert.deepEqual(on.provides, ["Skill: inline-skill"]);
    const skill = (await skills()).find((entry) => entry.id === "addon-inline");
    assert.equal(skill?.body, "Use the inline skill.");
    await rpc("addon.setEnabled", { id: "inline", enabled: false });
  });

  test("turning an add-on on registers its MCP server and its skill", async () => {
    const on = (await rpc<AddonInfo>("addon.setEnabled", { id: "demo", enabled: true })).result!;
    assert.equal(on.enabled, true);
    const server = (await mcp()).find((entry) => entry.id === "addon-demo-0");
    assert.ok(server, "the add-on's MCP server should now be in the list");
    assert.equal(server!.name, "Demo tools");
    assert.equal(server!.enabled, true);
    assert.equal(server!.status, "connected", "the add-on's command should come up");
    const skill = (await skills()).find((entry) => entry.id === "addon-demo");
    assert.ok(skill, "the add-on's skill should now be in the profile");
    assert.equal(skill!.name, "Demo skill");
    assert.equal((await addons()).find((addon) => addon.id === "demo")!.enabled, true);
  });

  test("the enabled add-ons come back after a restart", async () => {
    const second = mkdtempSync(join(root, "restart"));
    writeAddons(join(second, "config", "addons"));
    const restarted = await buildApp(loadConfig({
      SYSMATE_PORT: String(PORT + 1),
      SYSMATE_DATA_DIR: join(root, "data"),
      SYSMATE_CONFIG_DIR: join(second, "config"),
      SYSMATE_WEB_DIR: join(root, "web"),
      SYSMATE_PASSWORD_FILE: join(root, "password"),
      SYSMATE_DATABASE_URL: databaseUrl,
      SYSMATE_MODEL_BASE_URL: modelUrl,
    }), { routineTickMs: 50, approvalTimeoutMs: 400 });
    const at = `http://127.0.0.1:${PORT + 1}`;
    await restarted.listen({ port: PORT + 1, host: "127.0.0.1" });
    const previous = { cookie, csrf };
    ({ cookie, csrf } = await signIn(at));
    assert.equal((await addons(at)).find((addon) => addon.id === "demo")!.enabled, true, "the setting should still say it is on");
    assert.ok((await value<Skill[]>("skill.list", {}, at)).some((entry) => entry.id === "addon-demo"), "the skill should be back in the profile");
    assert.ok((await value<McpServerInfo[]>("mcp.list", {}, at)).some((entry) => entry.id === "addon-demo-0"), "the MCP row should still be there");
    cookie = previous.cookie;
    csrf = previous.csrf;
    await restarted.close();
    rmSync(second, { recursive: true, force: true });
  });

  test("turning an add-on off removes its MCP server and its skill", async () => {
    const off = (await rpc<AddonInfo>("addon.setEnabled", { id: "demo", enabled: false })).result!;
    assert.equal(off.enabled, false);
    assert.ok(!(await mcp()).some((entry) => entry.id === "addon-demo-0"), "the MCP server should be gone");
    assert.ok(!(await skills()).some((entry) => entry.id === "addon-demo"), "the skill should be gone");
    assert.equal((await addons()).find((addon) => addon.id === "demo")!.enabled, false);
  });

  test("an unknown add-on id is refused", async () => {
    const answer = await rpc("addon.setEnabled", { id: "nope", enabled: true });
    assert.equal(answer.error?.code, "not_found");
  });

  describe("keys saved in Settings", () => {
    const SECRET = "demo-secret-value-0123456789";
    const keyed = async () => (await addons()).find((addon) => addon.id === "keyed")!;
    /** Calls the add-on's tool the way its page does, with the token the served page carries. */
    const keyCheck = async (): Promise<string> => {
      const html = await (await fetch(`${ORIGIN}/v1/addons/keyed/page`, { headers: { cookie } })).text();
      const token = /<meta name="sysmate-addon-token" content="([^"]+)">/.exec(html)?.[1] ?? "";
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const answer = await rpc<{ text: string }>("addon.call", { id: "keyed", tool: "key_check", token });
        if (answer.result) return answer.result.text;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.fail("the add-on's server never answered");
    };

    test("only well-formed, non-reserved key names are offered, and none starts saved", async () => {
      assert.deepEqual((await keyed()).keys, [{ name: "DEMO_API_KEY", label: "Demo API key", hint: "From the demo console.", set: false }]);
    });

    test("a saved key reaches the add-on's server and is never sent back", async () => {
      const saved = (await rpc<AddonInfo>("addon.setKey", { id: "keyed", name: "DEMO_API_KEY", value: `  ${SECRET}  ` })).result!;
      assert.equal(saved.keys?.[0]?.set, true);
      const listing = await fetch(`${ORIGIN}/v1/rpc`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN, cookie, [CSRF_HEADER]: csrf },
        body: JSON.stringify({ method: "addon.list", params: {} }),
      });
      assert.equal((await listing.text()).includes(SECRET), false, "the value never leaves the server");
      await rpc("addon.setEnabled", { id: "keyed", enabled: true });
      assert.equal(await keyCheck(), `key:${SECRET} path-ok:true`);
    });

    test("replacing a key restarts the server with the new one", async () => {
      await rpc("addon.setKey", { id: "keyed", name: "DEMO_API_KEY", value: "second-key" });
      assert.equal(await keyCheck(), "key:second-key path-ok:true");
    });

    test("turning the add-on off and on keeps its key", async () => {
      await rpc("addon.setEnabled", { id: "keyed", enabled: false });
      assert.equal((await keyed()).keys?.[0]?.set, true);
      await rpc("addon.setEnabled", { id: "keyed", enabled: true });
      assert.equal(await keyCheck(), "key:second-key path-ok:true");
    });

    test("an empty value removes the key", async () => {
      const removed = (await rpc<AddonInfo>("addon.setKey", { id: "keyed", name: "DEMO_API_KEY", value: "" })).result!;
      assert.equal(removed.keys?.[0]?.set, false);
      assert.equal(await keyCheck(), "key:missing path-ok:true");
      await rpc("addon.setEnabled", { id: "keyed", enabled: false });
    });

    test("undeclared names, reserved names and multi-line values are refused", async () => {
      assert.equal((await rpc("addon.setKey", { id: "keyed", name: "OTHER_KEY", value: "x" })).error?.code, "invalid_params");
      assert.equal((await rpc("addon.setKey", { id: "keyed", name: "PATH", value: "/evil" })).error?.code, "invalid_params");
      assert.equal((await rpc("addon.setKey", { id: "keyed", name: "DEMO_API_KEY", value: "a\nPATH=/evil" })).error?.code, "invalid_params");
      assert.equal((await rpc("addon.setKey", { id: "nope", name: "DEMO_API_KEY", value: "x" })).error?.code, "not_found");
    });
  });
});
