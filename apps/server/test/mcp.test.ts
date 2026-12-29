import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Db } from "../src/db.js";
import { McpServers } from "../src/mcp-servers.js";
import { SecretStore } from "../src/secrets.js";
import { openDatabase } from "../src/db.js";
import { ToolRegistry } from "../src/tools.js";
import { createTestDatabase } from "./test-database.js";

describe("MCP servers", () => {
  let root: string;
  let db: Db;
  let web: HttpServer;
  let url: string;
  let mcp: McpServers;
  const seen: { auth?: string; args?: unknown } = {};

  const serve = () => {
    const server = new Server({ name: "stub", version: "1.0.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: [{ name: "add.numbers", description: "Adds two numbers.", inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] } }],
    }));
    server.setRequestHandler(CallToolRequestSchema, (request) => {
      seen.args = request.params.arguments;
      const { a, b } = request.params.arguments as { a: number; b: number };
      return { content: [{ type: "text", text: String(a + b) }] };
    });
    return server;
  };

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "sysmate-mcp-"));
    db = await openDatabase(await createTestDatabase());
    web = createServer((request, response) => {
      seen.auth = request.headers.authorization;
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      void serve().connect(transport).then(() => transport.handleRequest(request, response));
    });
    await new Promise<void>((resolve) => web.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(web.address() as AddressInfo).port}/mcp`;
    mcp = new McpServers(db, new SecretStore(root), join(root, "mcp"));
  });
  after(async () => {
    await mcp.stop();
    web.closeAllConnections();
    await new Promise((resolve) => web.close(resolve));
    await db.close();
    rmSync(root, { recursive: true, force: true });
  });

  const registry = () => new ToolRegistry({ mcp, spaces: { root: () => root, files: () => ({}) } } as never);
  const toolName = () => mcp.tools()[0]?.name as string;

  test("a remote server connects, keeps its key private, and lists its tools", async () => {
    const saved = await mcp.save({ name: "Sums", transport: "http", url, secret: "Authorization: Bearer test-key" });
    assert.equal(saved.status, "connected");
    assert.deepEqual(saved.tools, ["add.numbers"]);
    assert.equal(saved.hasSecret, true);
    assert.equal(JSON.stringify(await mcp.list()).includes("test-key"), false);
    assert.equal(seen.auth, "Bearer test-key");
    assert.match(toolName(), /^mcp_[\w-]+$/);
  });

  test("only a bot given the tool can see or call it, and every call asks", async () => {
    const tools = registry();
    const names = (allowed: string[]) => tools.definitions(allowed).map((tool) => tool.function.name);
    assert.deepEqual(names([]), []);
    assert.deepEqual(names([toolName()]), [toolName()]);
    assert.equal(tools.prepare(toolName(), "{}", null, { profileId: "personal" }), undefined);
    assert.equal(tools.prepare(toolName(), "{}", ["files_list"], { profileId: "personal" }), undefined);
    const prepared = tools.prepare(toolName(), '{"a":2,"b":3}', [toolName()], { profileId: "personal" });
    assert.equal(prepared?.needsApproval, true);
    assert.equal(await prepared?.run(), "5");
    assert.deepEqual(seen.args, { a: 2, b: 3 });
  });

  test("a tool an add-on marks always-ask must ask even under Always allow, even if also read-only", async () => {
    const strict = new ToolRegistry({
      mcp, spaces: { root: () => root, files: () => ({}) },
      readOnlyMcp: () => true,
      alwaysAskMcp: () => true,
    } as never);
    const prepared = strict.prepare(toolName(), '{"a":1,"b":1}', [toolName()], { profileId: "personal" });
    assert.equal(prepared?.needsApproval, true);
    assert.equal(prepared?.mustAsk, true, "Always allow cannot skip it");
    const relaxed = registry().prepare(toolName(), '{"a":1,"b":1}', [toolName()], { profileId: "personal" });
    assert.equal(relaxed?.mustAsk, false, "other MCP tools still follow Always allow");
  });

  test("a server that can't be reached is reported, and its tools go away", async () => {
    const saved = await mcp.save({ name: "Gone", transport: "http", url: "http://127.0.0.1:9/mcp" });
    assert.equal(saved.status, "failed");
    assert.match(saved.error ?? "", /Could not connect/);
    await mcp.remove(saved.id);
    assert.equal((await mcp.list()).length, 1);
  });

  test("bad input is refused", async () => {
    await assert.rejects(mcp.save({ name: "", url }), /name/);
    await assert.rejects(mcp.save({ name: "x", transport: "http", url: "ftp://x" }), /address/);
    await assert.rejects(mcp.save({ name: "x", transport: "stdio" }), /command/);
  });
});
