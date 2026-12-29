import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { CSRF_HEADER } from "@sysmate/contracts";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { authHeaders } from "./test-auth.js";
import { createTestDatabase, resetTestDatabase } from "./test-database.js";

const ORIGIN = "https://sysmate.example.com:9898";
const HOST = "sysmate.example.com:9898";
const PASSWORD = "synthetic-test-password-0123456789";
const headers = { host: HOST, origin: ORIGIN };

describe("Documents", () => {
  let databaseUrl = "";
  let root = "";
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: Record<string, string>;

  const rpc = (method: string, params?: unknown) =>
    app.inject({ method: "POST", url: "/v1/rpc", headers: { ...headers, ...auth }, payload: { id: 1, method, params } });

  before(async () => {
    databaseUrl = await createTestDatabase();
    root = mkdtempSync(join(tmpdir(), "sysmate-documents-"));
    writeFileSync(join(root, "password"), PASSWORD, { mode: 0o600 });
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  beforeEach(async () => {
    await app?.close();
    await resetTestDatabase(databaseUrl);
    app = await buildApp(
      loadConfig({
        SYSMATE_PORT: "19897",
        SYSMATE_DATA_DIR: join(root, "data"),
        SYSMATE_CONFIG_DIR: join(root, "config"),
        SYSMATE_WEB_DIR: join(root, "web"),
        SYSMATE_PASSWORD_FILE: join(root, "password"),
        SYSMATE_DATABASE_URL: databaseUrl,
        SYSMATE_PUBLIC_ORIGIN: ORIGIN,
      }),
    );
    const response = await app.inject({ method: "POST", url: "/v1/auth/login", headers: await authHeaders(app, headers), payload: { password: PASSWORD } });
    const cookie = response.cookies[0];
    assert.ok(cookie);
    auth = { cookie: `${cookie.name}=${cookie.value}`, [CSRF_HEADER]: response.json<{ csrfToken: string }>().csrfToken };
  });
  after(async () => app?.close());

  test("create, list, read, update and delete", async () => {
    const created = await rpc("document.save", { title: "Plan", body: "Hello" });
    assert.equal(created.statusCode, 200);
    const id = created.json().result.id;

    const list = await rpc("document.list");
    assert.equal(list.json().result.length, 1);
    assert.equal(list.json().result[0].title, "Plan");

    const got = await rpc("document.get", { id });
    assert.equal(got.json().result.body, "Hello");

    const saved = await rpc("document.save", { id, title: "Plan v2", body: "Updated" });
    assert.equal(saved.statusCode, 200);
    assert.equal((await rpc("document.get", { id })).json().result.title, "Plan v2");

    const removed = await rpc("document.delete", { id });
    assert.equal(removed.json().result.deleted, true);
    assert.equal((await rpc("document.list")).json().result.length, 0);
  });

  test("rejects an empty title and a missing document", async () => {
    assert.equal((await rpc("document.save", { title: "", body: "x" })).json().error.code, "invalid_params");
    assert.equal((await rpc("document.get", { id: "missing" })).json().error.code, "not_found");
  });
});
