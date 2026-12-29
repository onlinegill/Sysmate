import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { GoogleOAuth } from "../src/google-oauth.js";
import { SecretStore } from "../src/secrets.js";

const CFG = { clientId: "cid", clientSecret: "secret", redirectUri: "http://127.0.0.1:9999/oauth/cb" };

const jwt = (payload: Record<string, unknown>) => {
  const enc = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
  return `${enc({ alg: "none" })}.${enc(payload)}.`;
};

describe("Google OAuth connector", () => {
  let root: string;
  let secrets: SecretStore;
  let server: Server;
  let tokenUrl: string;
  let apiBase: string;

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "sysmate-google-"));
    secrets = new SecretStore(root);
    server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (request.method === "POST" && url.pathname === "/token") {
        let raw = "";
        request.on("data", (chunk) => { raw += chunk; });
        request.on("end", () => {
          const body = new URLSearchParams(raw);
          response.setHeader("content-type", "application/json");
          if (body.get("grant_type") === "refresh_token") {
            response.end(JSON.stringify({ access_token: "refreshed-token", expires_in: 3600 }));
            return;
          }
          response.end(JSON.stringify({
            access_token: "access-token",
            expires_in: 3600,
            refresh_token: "refresh-token",
            id_token: jwt({ email: "owner@example.com" }),
          }));
        });
        return;
      }
      if (request.method === "GET" && url.pathname.endsWith("/events")) {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ items: [{ summary: "Team sync", start: { dateTime: "2026-11-01T10:00:00Z" } }] }));
        return;
      }
      if (request.method === "POST" && url.pathname.endsWith("/messages/send")) {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ id: "message-1" }));
        return;
      }
      response.statusCode = 404;
      response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    tokenUrl = `http://127.0.0.1:${port}/token`;
    apiBase = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });

  test("reports unconfigured until OAuth credentials exist", () => {
    assert.deepEqual(new GoogleOAuth(secrets, undefined).status(), { configured: false, connected: false });
    assert.equal(new GoogleOAuth(secrets, CFG).status().configured, true);
    assert.equal(new GoogleOAuth(secrets, CFG).status().connected, false);
  });

  test("authUrl carries the client id, scopes and a state", () => {
    const url = new GoogleOAuth(secrets, CFG, tokenUrl, apiBase).authUrl();
    assert.match(url, /accounts\.google\.com\/o\/oauth2\/v2\/auth/);
    assert.match(url, /client_id=cid/);
    assert.match(url, /scope=/);
    assert.match(url, /access_type=offline/);
    assert.ok(new URL(url).searchParams.get("state"));
  });

  test("finish exchanges the code, stores tokens, and events use them", async () => {
    const google = new GoogleOAuth(secrets, CFG, tokenUrl, apiBase);
    const state = new URL(google.authUrl()).searchParams.get("state")!;
    await google.finish("some-code", state);

    assert.equal(google.status().connected, true);
    assert.equal(google.status().email, "owner@example.com");

    const events = await google.listEvents();
    assert.match(events, /Team sync/);

    await google.sendGmail("friend@example.com", "Hello", "A test.");
  });

  test("a stale state is refused, and disconnect clears the account", async () => {
    const google = new GoogleOAuth(secrets, CFG, tokenUrl, apiBase);
    await assert.rejects(google.finish("x", "unknown-state"), /expired/);
    google.disconnect();
    assert.equal(google.status().connected, false);
  });
});
