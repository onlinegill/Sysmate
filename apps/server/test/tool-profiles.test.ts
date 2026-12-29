import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, test } from "node:test";
import { CSRF_HEADER, type AddonInfo, type McpServerInfo, type Skill, type ToolInfo } from "@sysmate/contracts";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createTestDatabase } from "./test-database.js";

const PORT = 19947;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const PASSWORD = "synthetic-test-password-0123456789";
const CLOCK = fileURLToPath(new URL("../addons/sample-clock/server.js", import.meta.url));

describe("tools are separate for Personal and Work", () => {
  let app: FastifyInstance;
  let root = "";
  let cookie = "";
  let csrf = "";

  const rpc = async (method: string, params: Record<string, unknown> = {}) => {
    const response = await fetch(`${ORIGIN}/v1/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, cookie, [CSRF_HEADER]: csrf },
      body: JSON.stringify({ id: "1", method, params }),
    });
    return (await response.json()) as { result?: unknown; error?: { code: string; message: string } };
  };
  const ok = async <T>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
    const answer = await rpc(method, params);
    assert.equal(answer.error, undefined, `${method}: ${answer.error?.message}`);
    return answer.result as T;
  };
  /** The MCP tools offered to bots in a profile. */
  const remote = async (profile: string) => {
    await ok("profile.select", { id: profile });
    return (await ok<ToolInfo[]>("tool.list")).filter((tool) => tool.name.startsWith("mcp_")).length;
  };

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "sysmate-tool-profiles-"));
    const database = await createTestDatabase();
    const addons = join(root, "config", "addons", "it");
    mkdirSync(join(addons, "skill"), { recursive: true });
    writeFileSync(join(addons, "addon.json"), JSON.stringify({
      id: "it", name: "IT tool", description: "Work only.", profiles: ["work"],
      mcpServers: [{ name: "IT clock", transport: "stdio", command: process.execPath, args: [CLOCK] }], skill: "skill",
    }));
    writeFileSync(join(addons, "skill", "SKILL.md"), "---\nname: IT skill\ndescription: Work steps.\n---\nDo it.\n");
    writeFileSync(join(root, "password"), PASSWORD, { mode: 0o600 });
    app = await buildApp(loadConfig({
      SYSMATE_PORT: String(PORT), SYSMATE_DATABASE_URL: database, SYSMATE_DATA_DIR: join(root, "data"),
      SYSMATE_CONFIG_DIR: join(root, "config"), SYSMATE_PASSWORD_FILE: join(root, "password"), SYSMATE_WEB_DIR: join(root, "web"),
    }), {});
    await app.listen({ host: "127.0.0.1", port: PORT });
    const boot = (await (await fetch(`${ORIGIN}/v1/auth/bootstrap`, { headers: { origin: ORIGIN } })).json()) as { csrfToken: string };
    const login = await fetch(`${ORIGIN}/v1/auth/login`, {
      method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, [CSRF_HEADER]: boot.csrfToken },
      body: JSON.stringify({ password: PASSWORD }),
    });
    cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    csrf = ((await login.json()) as { csrfToken: string }).csrfToken;
  });

  after(async () => {
    await app?.close();
    rmSync(root, { recursive: true, force: true });
  });

  test("the IT add-ons Sysmate ships start in Work, the general ones in both", async () => {
    const list = await ok<AddonInfo[]>("addon.list");
    const where = (id: string) => list.find((addon) => addon.id === id)?.profiles;
    for (const id of ["tickets", "halopsa", "ninjaone", "m365-msp", "unifi"]) assert.deepEqual(where(id), ["work"], id);
    assert.deepEqual(where("sample-clock"), ["personal", "work"]);
  });

  test("a Work add-on's tools and skill do not exist in Personal, until the owner says so", async () => {
    await ok("addon.setEnabled", { id: "it", enabled: true });
    const skills = async () => (await ok<Skill[]>("skill.list")).some((skill) => skill.id === "addon-it");
    assert.equal(await remote("personal"), 0);
    assert.equal(await skills(), false);
    assert.ok(await remote("work") > 0);
    assert.equal(await skills(), true);

    const both = await ok<AddonInfo>("addon.setProfiles", { id: "it", profiles: ["personal"] });
    assert.deepEqual(both.profiles, ["personal"]);
    assert.ok(await remote("personal") > 0);
    assert.equal(await skills(), true);
    assert.equal(await remote("work"), 0);
    assert.equal(await skills(), false);
    await ok("addon.setEnabled", { id: "it", enabled: false });
  });

  test("the owner's own MCP server works everywhere, then only where they pick", async () => {
    const saved = await ok<McpServerInfo>("mcp.save", { name: "Mine", transport: "stdio", command: process.execPath, args: [CLOCK] });
    assert.ok(await remote("personal") > 0);
    assert.ok(await remote("work") > 0);
    await ok("mcp.setProfiles", { id: saved.id, profiles: ["work"] });
    assert.equal(await remote("personal"), 0);
    assert.ok(await remote("work") > 0);
    await ok("mcp.setProfiles", { id: saved.id, profiles: [] });
    assert.equal(await remote("work"), 0);
    await ok("mcp.delete", { id: saved.id });
  });

  test("unknown profiles and servers are refused", async () => {
    assert.equal((await rpc("addon.setProfiles", { id: "it", profiles: ["nope"] })).error?.code, "invalid_params");
    assert.equal((await rpc("mcp.setProfiles", { id: "nope", profiles: ["work"] })).error?.code, "not_found");
  });
});
