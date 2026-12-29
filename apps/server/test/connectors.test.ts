import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import {
  CSRF_HEADER,
  PERSONAL_PROFILE,
  type ConnectorStatus,
  type TaskInfo,
} from "@sysmate/contracts";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import type { SecretStore } from "../src/secrets.js";
import { createTestDatabase, queryTestDatabase } from "./test-database.js";

const PORT = 19912;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const PASSWORD = "synthetic-test-password-0123456789";

/** What the stand-in service hands back when Sysmate trades a sign-in code for a token. */
const ACCESS_TOKEN = "fake-access-token";
const REFRESH_TOKEN = "fake-refresh-token";
const ACCOUNT_BODY = JSON.stringify([{ full_name: "octocat/hello-bel" }]);

type ModelRequest = { messages: { role: string; content: string }[] };
type TokenForm = Record<string, string>;
type ApiCall = { path: string; authorization: string | undefined };

const pendingCsrf = async (): Promise<string> => {
  const response = await fetch(`${ORIGIN}/v1/auth/bootstrap`, { headers: { origin: ORIGIN } });
  return (await response.json() as { csrfToken: string }).csrfToken;
};
const sse = (response: import("node:http").ServerResponse, chunks: unknown[]) => {
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const chunk of chunks) response.write(`data: ${JSON.stringify(chunk)}\n\n`);
  response.end("data: [DONE]\n\n");
};
const text = (content: string) => ({ choices: [{ delta: { content } }] });
const toolCall = (name: string, args: object) => ({
  choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name, arguments: JSON.stringify(args) } }] } }]
});

describe("Sysmate's managed connectors", () => {
  let root: string;
  let databaseUrl: string;
  let model: Server;
  let modelUrl: string;
  let service: Server;
  let serviceUrl: string;
  let requests: ModelRequest[];
  let tokens: TokenForm[];
  let apiCalls: ApiCall[];
  /** What the model should ask for, in order, per conversation. */
  let plan: [string, object][];
  let app: FastifyInstance;
  let secrets: SecretStore;
  let cookie = "";
  let csrf = "";

  const rpc = async <T = unknown>(method: string, params: Record<string, unknown> = {}) => {
    const response = await fetch(`${ORIGIN}/v1/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, cookie, [CSRF_HEADER]: csrf },
      body: JSON.stringify({ method, params }),
    });
    return (await response.json()) as { result?: T; error?: { code: string; message: string } };
  };
  const unwrap = async <T>(call: Promise<{ result?: T; error?: { code: string; message: string } }>): Promise<T> => {
    const answer = await call;
    if (answer.error) throw new Error(`${answer.error.code}: ${answer.error.message}`);
    return answer.result as T;
  };
  const use = async (id: string) => unwrap<{ selected: boolean }>(rpc<{ selected: boolean }>("profile.select", { id }));
  const signIn = async () => {
    const login = await fetch(`${ORIGIN}/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, [CSRF_HEADER]: await pendingCsrf() },
      body: JSON.stringify({ password: PASSWORD }),
    });
    return {
      cookie: (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "",
      csrf: ((await login.json()) as { csrfToken: string }).csrfToken,
    };
  };
  const bot = async (tools: string[] = []) =>
    unwrap<{ id: string; name: string }>(
      rpc<{ id: string; name: string }>("bot.save", { name: `Bot ${Math.random().toString(36).slice(2, 7)}`, instructions: "Work on your own.", tools, alwaysAllow: true }),
    );
  const list = async () => unwrap<ConnectorStatus[]>(rpc<ConnectorStatus[]>("connector.list"));
  const statusOf = async (id: string) => (await list()).find((item) => item.id === id);
  const configure = async (id: string, clientId: string, clientSecret: string) =>
    unwrap<ConnectorStatus>(rpc<ConnectorStatus>("connector.configure", { id, clientId, clientSecret }));
  const authUrl = async (id: string) => unwrap<{ url: string }>(rpc<{ url: string }>("connector.authUrl", { id }));
  /** The sign-in comes back from the other company's site, so it carries no session cookie. */
  const callback = async (id: string, code: string, state: string) =>
    await fetch(`${ORIGIN}/v1/connectors/${id}/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`, { redirect: "manual" });
  /** Keys in, click Connect, and let the service redirect back. */
  const connect = async (id = "github") => {
    await configure(id, "client-id-1", "client-secret-1");
    const state = new URL((await authUrl(id)).url).searchParams.get("state") ?? "";
    return await callback(id, "the-sign-in-code", state);
  };
  /** What the model was told after each tool it called. */
  const toolAnswers = () => requests.flatMap((request) => request.messages.filter((message) => message.role === "tool").map((message) => message.content));
  /** Waits for Sysmate to get around to something, and fails the test if it never does. */
  const until = async <T>(read: () => Promise<T>, ready: (value: T) => boolean) => {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const value = await read();
      if (ready(value)) return value;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return assert.fail("Sysmate never got to this in time");
  };
  const settled = async (id: string) => {
    const tasks = await until(async () => await unwrap<TaskInfo[]>(rpc<TaskInfo[]>("task.list")), (rows) => rows.some((row) => row.id === id && row.status !== "running"));
    return tasks.find((row) => row.id === id)!;
  };
  const rows = async (sql: string, ...values: unknown[]) => await queryTestDatabase(databaseUrl, sql, values);

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "sysmate-connectors-"));
    databaseUrl = await createTestDatabase();
    writeFileSync(join(root, "password"), PASSWORD, { mode: 0o600 });
    model = createServer(async (request, response) => {
      if (request.url?.endsWith("/models")) {
        response.end(JSON.stringify({ data: [{ id: "test-model" }] }));
        return;
      }
      let raw = "";
      for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw) as ModelRequest;
      requests.push(body);
      const done = body.messages.filter((message) => message.role === "tool").length;
      const next = plan[done];
      sse(response, next ? [toolCall(next[0], next[1])] : [text("Done")]);
    });
    await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
    modelUrl = `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`;
    service = createServer(async (request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/token") {
        let raw = "";
        for await (const chunk of request) raw += chunk;
        tokens.push(Object.fromEntries(new URLSearchParams(raw)));
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ access_token: ACCESS_TOKEN, refresh_token: REFRESH_TOKEN, expires_in: 3600 }));
        return;
      }
      if (url.pathname === "/account") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ login: "octocat", name: "The Octocat" }));
        return;
      }
      apiCalls.push({ path: url.pathname, authorization: request.headers.authorization });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(ACCOUNT_BODY);
    });
    await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
    serviceUrl = `http://127.0.0.1:${(service.address() as AddressInfo).port}`;
    app = await buildApp(loadConfig({
      SYSMATE_PORT: String(PORT),
      SYSMATE_DATA_DIR: join(root, "data"),
      SYSMATE_CONFIG_DIR: join(root, "config"),
      SYSMATE_WEB_DIR: join(root, "web"),
      SYSMATE_PASSWORD_FILE: join(root, "password"),
      SYSMATE_DATABASE_URL: databaseUrl,
      SYSMATE_MODEL_BASE_URL: modelUrl,
    }), {
      approvalTimeoutMs: 400,
      feedTickMs: 40,
      connectorEndpoints: {
        github: {
          authorize: `${serviceUrl}/authorize`,
          token: `${serviceUrl}/token`,
          account: `${serviceUrl}/account`,
          api: serviceUrl,
        },
      },
    }) as FastifyInstance;
    secrets = (app as FastifyInstance & { secrets: SecretStore }).secrets;
    await app.listen({ port: PORT, host: "127.0.0.1" });
    ({ cookie, csrf } = await signIn());
  });
  after(async () => {
    model.closeAllConnections();
    await new Promise<void>((resolve) => model.close(() => resolve()));
    service.closeAllConnections();
    await new Promise<void>((resolve) => service.close(() => resolve()));
    await app.close();
    rmSync(root, { recursive: true, force: true });
  });
  beforeEach(async () => {
    requests = [];
    tokens = [];
    apiCalls = [];
    plan = [];
    await rows("DELETE FROM connectors");
    for (const name of secrets.names()) {
      if (name.startsWith("connector.")) secrets.delete(name);
    }
    await use(PERSONAL_PROFILE);
  });

  test("nothing is connected until the owner puts keys in", async () => {
    const all = await list();
    assert.deepEqual(all.map((item) => item.id), ["github", "slack", "microsoft"]);
    assert.ok(all.every((item) => !item.configured && !item.connected && item.account === null));

    const half = await rpc("connector.configure", { id: "github", clientId: "only-the-id" });
    assert.equal(half.error?.code, "invalid_params");
    const tooLong = await rpc("connector.configure", { id: "github", clientId: "a", clientSecret: "x".repeat(500) });
    assert.equal(tooLong.error?.code, "limit");
    const missing = await rpc("connector.authUrl", { id: "github" });
    assert.equal(missing.error?.code, "unavailable");
    const nope = await rpc("connector.configure", { id: "whatsapp", clientId: "a", clientSecret: "b" });
    assert.equal(nope.error?.code, "not_found");
    assert.equal(tokens.length, 0);
  });

  test("the sign-in link is the service's own and carries a state Sysmate checks", async () => {
    await configure("github", "client-id-1", "client-secret-1");
    const link = new URL((await authUrl("github")).url);
    assert.equal(`${link.origin}${link.pathname}`, `${serviceUrl}/authorize`);
    assert.equal(link.searchParams.get("client_id"), "client-id-1");
    assert.equal(link.searchParams.get("redirect_uri"), `${ORIGIN}/v1/connectors/github/callback`);
    assert.equal(link.searchParams.get("response_type"), "code");
    assert.equal(link.searchParams.get("scope"), "read:user repo");
    assert.ok(link.searchParams.get("state"));

    const forged = await callback("github", "the-sign-in-code", "not-a-state-Sysmate-made");
    assert.equal(forged.status, 302);
    assert.equal(forged.headers.get("location"), "/#/settings/connectors?connector=github&error=1");
    assert.equal((await statusOf("github"))?.connected, false);
    assert.equal(tokens.length, 0);
  });

  test("the owner signs in on the service's site and Sysmate keeps the account", async () => {
    const back = await connect();
    assert.equal(back.status, 302);
    assert.equal(back.headers.get("location"), "/#/settings/connectors");

    const github = await statusOf("github");
    assert.equal(github?.configured, true);
    assert.equal(github?.connected, true);
    assert.equal(github?.account, "octocat");
    assert.ok(Number(github?.connectedAt) > 0);
    assert.deepEqual(tokens, [{
      code: "the-sign-in-code",
      client_id: "client-id-1",
      client_secret: "client-secret-1",
      redirect_uri: `${ORIGIN}/v1/connectors/github/callback`,
      grant_type: "authorization_code",
    }]);
    assert.equal(secrets.get("connector.github.accessToken"), ACCESS_TOKEN);
    assert.equal(secrets.get("connector.github.refreshToken"), REFRESH_TOKEN);
    assert.deepEqual(await rows("SELECT id, account, scopes FROM connectors"), [{ id: "github", account: "octocat", scopes: "read:user repo" }]);

    const same = await callback("github", "the-sign-in-code", new URL((await authUrl("github")).url).searchParams.get("state") ?? "");
    assert.equal(same.status, 302);
    assert.equal(same.headers.get("location"), "/#/settings/connectors");
    const twice = await callback("github", "the-sign-in-code", "not-a-state-Sysmate-made");
    assert.equal(twice.headers.get("location"), "/#/settings/connectors?connector=github&error=1");
  });

  test("a bot with the connector tool reads the service's own API", async () => {
    await connect();
    const helper = await bot(["connector_fetch"]);
    plan = [["connector_fetch", { connector: "github", path: "/user/repos" }]];

    const started = await unwrap<TaskInfo>(rpc<TaskInfo>("task.create", { botId: helper.id, prompt: "What repos does the owner have?" }));
    const finished = await settled(started.id);
    assert.equal(finished.status, "done");

    assert.deepEqual(apiCalls, [{ path: "/user/repos", authorization: `Bearer ${ACCESS_TOKEN}` }]);
    assert.match(toolAnswers().join("\n"), /octocat\/hello-bel/);
  });

  test("Sysmate will not be pointed at somebody else's site", async () => {
    await connect();
    const helper = await bot(["connector_fetch"]);
    plan = [
      ["connector_fetch", { connector: "github", path: "https://evil.example/secrets" }],
      ["connector_fetch", { connector: "github", path: "/../etc/passwd" }],
      ["connector_fetch", { connector: "github", path: "/user/repos" }],
    ];

    const started = await unwrap<TaskInfo>(rpc<TaskInfo>("task.create", { botId: helper.id, prompt: "Look this up for me" }));
    const finished = await settled(started.id);
    assert.equal(finished.status, "done");

    const answers = toolAnswers().join("\n");
    assert.match(answers, /Give a path on the service/);
    assert.match(answers, /That path is not allowed/);
    assert.match(answers, /octocat\/hello-bel/);
    assert.deepEqual(apiCalls, [{ path: "/user/repos", authorization: `Bearer ${ACCESS_TOKEN}` }]);
  });

  test("disconnect keeps the keys, forgetting clears them", async () => {
    await connect();

    const dropped = await unwrap<ConnectorStatus>(rpc<ConnectorStatus>("connector.disconnect", { id: "github" }));
    assert.equal(dropped.connected, false);
    assert.equal(dropped.configured, true);
    assert.equal(dropped.account, null);
    assert.equal(secrets.get("connector.github.accessToken"), undefined);
    assert.equal(secrets.get("connector.github.refreshToken"), undefined);
    assert.equal(secrets.get("connector.github.clientId"), "client-id-1");
    assert.ok((await authUrl("github")).url.startsWith(`${serviceUrl}/authorize`));
    assert.equal((await statusOf("github"))?.connected, false);

    const cleared = await unwrap<ConnectorStatus>(rpc<ConnectorStatus>("connector.forget", { id: "github" }));
    assert.equal(cleared.configured, false);
    assert.equal(cleared.connected, false);
    assert.equal(secrets.get("connector.github.clientId"), undefined);
    assert.equal(secrets.get("connector.github.clientSecret"), undefined);
    assert.equal((await rows("SELECT id FROM connectors")).length, 0);
  });
});
