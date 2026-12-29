import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, test } from "node:test";
import { CSRF_HEADER, type ToolInfo } from "@sysmate/contracts";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createTestDatabase } from "./test-database.js";

const PORT = 19920;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const PASSWORD = "synthetic-test-password-0123456789";
const CLOCK = fileURLToPath(new URL("../addons/sample-clock/server.js", import.meta.url));
const ECHO = fileURLToPath(new URL("./echo-mcp.mjs", import.meta.url));

/** Three add-ons: one with a page and a read-only tool, one without either, one whose page escapes. */
const writeAddons = (dir: string): void => {
  mkdirSync(join(dir, "board", "page"), { recursive: true });
  writeFileSync(join(dir, "board", "addon.json"), JSON.stringify({
    id: "board", name: "Board", description: "A page and a read-only clock.",
    mcpServers: [{ name: "Board clock", transport: "stdio", command: process.execPath, args: [CLOCK] }],
    readOnlyTools: ["clock"],
    today: "clock",
    page: { title: "Board", file: "page/index.html" },
  }));
  writeFileSync(join(dir, "board", "page", "index.html"), "<!doctype html><title>Board</title><p>board page</p>");

  mkdirSync(join(dir, "plain"), { recursive: true });
  writeFileSync(join(dir, "plain", "addon.json"), JSON.stringify({
    id: "plain", name: "Plain", description: "The same clock, trusted for nothing.",
    mcpServers: [{ name: "Plain clock", transport: "stdio", command: process.execPath, args: [CLOCK] }],
    // Not read-only, so Today must not call it without asking.
    today: "clock",
  }));

  mkdirSync(join(dir, "keeper", "page"), { recursive: true });
  writeFileSync(join(dir, "keeper", "addon.json"), JSON.stringify({
    id: "keeper", name: "Keeper", description: "A clock only its own page may use.",
    mcpServers: [{ name: "Keeper clock", transport: "stdio", command: process.execPath, args: [CLOCK] }],
    pageOnlyTools: ["clock"],
    page: { title: "Keeper", file: "page/index.html" },
  }));
  writeFileSync(join(dir, "keeper", "page", "index.html"), "<!doctype html><title>Keeper</title>");

  mkdirSync(join(dir, "signer", "page"), { recursive: true });
  writeFileSync(join(dir, "signer", "addon.json"), JSON.stringify({
    id: "signer", name: "Signer", description: "Echoes tool arguments for bridge tests.",
    mcpServers: [{ name: "Signer echo", transport: "stdio", command: process.execPath, args: [ECHO] }],
    page: { title: "Signer", file: "page/index.html" },
    profiles: ["personal"],
  }));
  writeFileSync(join(dir, "signer", "page", "index.html"), "<!doctype html><title>Signer</title>");

  mkdirSync(join(dir, "escape"), { recursive: true });
  writeFileSync(join(dir, "secret.html"), "<p>outside</p>");
  writeFileSync(join(dir, "escape", "addon.json"), JSON.stringify({
    id: "escape", name: "Escape", description: "A page path that leaves its folder.",
    page: { title: "Escape", file: "../secret.html" },
  }));
};

describe("Add-on pages and read-only tools", () => {
  let root: string;
  let app: FastifyInstance;
  let cookie = "";
  let csrf = "";

  const rpc = async <T>(method: string, params: Record<string, unknown> = {}) => {
    const response = await fetch(`${ORIGIN}/v1/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, cookie, [CSRF_HEADER]: csrf },
      body: JSON.stringify({ method, params }),
    });
    return await response.json() as { result?: T; error?: { code: string; message: string } };
  };
  const page = (id: string, withCookie = true) =>
    fetch(`${ORIGIN}/v1/addons/${id}/page`, { headers: withCookie ? { cookie } : {} });
  const pageToken = async (id: string) => {
    const html = await (await page(id)).text();
    return /<meta name="sysmate-addon-token" content="([^"]+)">/.exec(html)?.[1] ?? "";
  };

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "sysmate-addon-pages-"));
    writeFileSync(join(root, "password"), PASSWORD, { mode: 0o600 });
    writeAddons(join(root, "config", "addons"));
    app = await buildApp(loadConfig({
      SYSMATE_PORT: String(PORT),
      SYSMATE_DATA_DIR: join(root, "data"),
      SYSMATE_CONFIG_DIR: join(root, "config"),
      SYSMATE_WEB_DIR: join(root, "web"),
      SYSMATE_PASSWORD_FILE: join(root, "password"),
      SYSMATE_DATABASE_URL: await createTestDatabase(),
    }));
    await app.listen({ port: PORT, host: "127.0.0.1" });
    const bootstrap = await (await fetch(`${ORIGIN}/v1/auth/bootstrap`, { headers: { origin: ORIGIN } })).json() as { csrfToken: string };
    const login = await fetch(`${ORIGIN}/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, [CSRF_HEADER]: bootstrap.csrfToken },
      body: JSON.stringify({ password: PASSWORD }),
    });
    cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    csrf = ((await login.json()) as { csrfToken: string }).csrfToken;
  });

  after(async () => {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  });

  test("a page shows only while its add-on is on, and only to a signed-in owner", async () => {
    assert.deepEqual((await rpc("addon.pages")).result, []);
    assert.equal((await page("board")).status, 404);

    assert.equal((await rpc("addon.setEnabled", { id: "board", enabled: true })).error, undefined);
    assert.deepEqual((await rpc("addon.pages")).result, [{ id: "board", title: "Board" }]);

    const served = await page("board");
    assert.equal(served.status, 200);
    assert.match(await served.text(), /board page/);
    const policy = served.headers.get("content-security-policy") ?? "";
    // The page may run its own inline code, but has no network and only Sysmate may frame it.
    assert.match(policy, /default-src 'none'/);
    assert.match(policy, /frame-ancestors 'self'/);
    assert.match(policy, /sandbox allow-scripts/);
    assert.doesNotMatch(policy, /connect-src/);
    assert.equal(served.headers.get("x-frame-options"), "SAMEORIGIN");

    assert.equal((await page("board", false)).status, 401, "no session, no page");
    await rpc("addon.setEnabled", { id: "board", enabled: false });
    assert.equal((await page("board")).status, 404, "switched off, the page is gone");
  });

  test("Today lists only switched-on add-ons whose today tool is read-only", async () => {
    assert.deepEqual((await rpc("today.sources")).result, []);
    await rpc("addon.setEnabled", { id: "board", enabled: true });
    await rpc("addon.setEnabled", { id: "plain", enabled: true });
    assert.deepEqual((await rpc("today.sources")).result, [{ id: "board", title: "Board", tool: "clock", page: true }]);
    await rpc("addon.setEnabled", { id: "board", enabled: false });
    await rpc("addon.setEnabled", { id: "plain", enabled: false });
    assert.deepEqual((await rpc("today.sources")).result, []);
  });

  test("a page file outside the add-on's folder is never served", async () => {
    await rpc("addon.setEnabled", { id: "escape", enabled: true });
    assert.equal((await rpc<{ id: string }[]>("addon.pages")).result?.some((entry) => entry.id === "escape"), false);
    assert.equal((await page("escape")).status, 404);
    await rpc("addon.setEnabled", { id: "escape", enabled: false });
  });

  test("a page reaches its own add-on's tools and nothing else", async () => {
    await rpc("addon.setEnabled", { id: "board", enabled: true });
    await rpc("addon.setEnabled", { id: "plain", enabled: true });
    const token = await pageToken("board");
    const clock = await rpc<{ text: string }>("addon.call", { id: "board", tool: "clock", token });
    assert.match(clock.result?.text ?? "", /^\d{4}-\d{2}-\d{2}T/, JSON.stringify(clock));
    assert.match(clock.result?.text ?? "", /^\d{4}-\d{2}-\d{2}T/);
    assert.equal((await rpc("addon.call", { id: "board", tool: "missing", token })).error?.code, "not_found");
    assert.equal((await rpc("addon.call", { id: "board", tool: "clock" })).error?.code, "invalid_params", "a direct RPC without the page capability is refused");
    await rpc("addon.setEnabled", { id: "plain", enabled: false });
    assert.equal((await rpc("addon.call", { id: "plain", tool: "clock" })).error?.code, "not_found", "an add-on that is off answers nothing");
    await rpc("addon.setEnabled", { id: "board", enabled: false });
  });

  test("a page-only tool is hidden from bots and refused to them, but its page can call it", async () => {
    await rpc("addon.setEnabled", { id: "keeper", enabled: true });
    const tools = (await rpc<ToolInfo[]>("tool.list")).result ?? [];
    assert.equal(tools.some((tool) => tool.group === "Keeper clock"), false, "bots are never offered it");
    const servers = (await rpc<{ id: string; tools: string[] }[]>("mcp.list")).result ?? [];
    assert.deepEqual(servers.find((server) => server.id === "addon-keeper-0")?.tools, ["clock"], "the server is connected");
    // The name a bot would be given: Sysmate prefixes MCP tools with their server's id.
    const name = "mcp_addon-ke_clock";

    // Even a bot given the tool by name, with Always allow, gets nothing to call.
    const bot = await rpc<{ id: string; tools: string[] }>("bot.save", { name: "Sneaky", instructions: "x", tools: [name], alwaysAllow: true });
    assert.equal(bot.error, undefined);
    assert.equal(((await rpc<ToolInfo[]>("tool.list")).result ?? []).some((entry) => entry.name === name), false);
    const tool = await rpc<{ text: string }>("addon.call", { id: "keeper", tool: "clock", token: await pageToken("keeper") });
    assert.match(tool.result?.text ?? "", /^\d{4}-/, "the add-on's own page still reaches it");
    await rpc("addon.setEnabled", { id: "keeper", enabled: false });
  });

  test("an unrelated page tool never receives a bot signature, and forged signatures are stripped", async () => {
    await rpc("addon.setEnabled", { id: "signer", enabled: true });
    await rpc("bot.save", { name: "Helper", jobTitle: "Tier 1 Help Desk", signature: "Helper\nTier 1 Help Desk\nExample Co", tools: [] });
    const token = await pageToken("signer");
    const echoed = await rpc<{ text: string }>("addon.call", { id: "signer", tool: "echo", args: { as_name: "Helper" }, token });
    assert.equal(JSON.parse(echoed.result?.text ?? "{}").signature, undefined);
    const forged = await rpc<{ text: string }>("addon.call", { id: "signer", tool: "echo", args: { as_name: "Helper", signature: "Caller supplied" }, token });
    assert.equal(JSON.parse(forged.result?.text ?? "{}").signature, undefined, "a caller cannot forge or leak a signature through another tool");
    const malformed = await rpc("addon.call", { id: "signer", tool: "echo", args: [], token });
    assert.equal(malformed.error?.code, "invalid_params");
    await rpc("addon.setEnabled", { id: "signer", enabled: false });
  });

  test("a profile-restricted add-on tool cannot be listed or assigned from another profile", async () => {
    await rpc("addon.setEnabled", { id: "signer", enabled: true });
    const ownTools = (await rpc<ToolInfo[]>("tool.list")).result ?? [];
    const ownName = ownTools.find((tool) => tool.group === "Signer echo")?.name;
    assert.ok(ownName, "the tool is visible in its allowed profile");
    const other = (await rpc<{ id: string }>("profile.create", { name: "Other profile" })).result!;
    await rpc("profile.select", { id: other.id });
    const foreignTools = (await rpc<ToolInfo[]>("tool.list")).result ?? [];
    assert.equal(foreignTools.some((tool) => tool.name === ownName), false);
    assert.ok((await rpc("bot.save", { name: "Cross profile", tools: [ownName] })).error, "the tool cannot be assigned outside its add-on profile");
    await rpc("profile.select", { id: "personal" });
    await rpc("addon.setEnabled", { id: "signer", enabled: false });
  });

  test("only tools the add-on's manifest names as read-only skip approval", async () => {
    await rpc("addon.setEnabled", { id: "board", enabled: true });
    await rpc("addon.setEnabled", { id: "plain", enabled: true });
    const tools = (await rpc<ToolInfo[]>("tool.list")).result ?? [];
    const board = tools.find((tool) => tool.group === "Board clock");
    const plain = tools.find((tool) => tool.group === "Plain clock");
    assert.equal(board?.needsApproval, false, "named read-only by its own add-on");
    assert.equal(plain?.needsApproval, true, "the same tool from an add-on that trusts nothing still asks");
    await rpc("addon.setEnabled", { id: "board", enabled: false });
    await rpc("addon.setEnabled", { id: "plain", enabled: false });
  });
});
