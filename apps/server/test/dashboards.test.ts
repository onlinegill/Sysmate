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

describe("Dashboards", () => {
  let databaseUrl = "";
  let root = "";
  let app: Awaited<ReturnType<typeof buildApp>>;
  let auth: Record<string, string>;

  const rpc = (method: string, params?: unknown) =>
    app.inject({ method: "POST", url: "/v1/rpc", headers: { ...headers, ...auth }, payload: { id: 1, method, params } });

  before(async () => {
    databaseUrl = await createTestDatabase();
    root = mkdtempSync(join(tmpdir(), "sysmate-dashboards-"));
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
    const widgets = [
      { id: "w1", kind: "text" as const, title: "Status", text: "All good" },
      { id: "w2", kind: "list" as const, title: "Focus", rows: ["one", "two"] },
    ];
    const created = await rpc("dashboard.save", { title: "Ops", widgets });
    assert.equal(created.statusCode, 200);
    const id = created.json().result.id;

    const list = await rpc("dashboard.list");
    assert.equal(list.json().result.length, 1);
    assert.equal(list.json().result[0].title, "Ops");
    assert.equal(list.json().result[0].widgets.length, 2);

    const got = await rpc("dashboard.get", { id });
    assert.equal(got.json().result.widgets[1].rows.join(","), "one,two");

    const saved = await rpc("dashboard.save", { id, title: "Ops v2", widgets: [ { id: "w1", kind: "text", title: "Status", text: "Done" } ] });
    assert.equal(saved.statusCode, 200);
    assert.equal((await rpc("dashboard.get", { id })).json().result.title, "Ops v2");

    const removed = await rpc("dashboard.delete", { id });
    assert.equal(removed.json().result.deleted, true);
    assert.equal((await rpc("dashboard.list")).json().result.length, 0);
  });

  test("rejects bad widgets and missing dashboards", async () => {
    assert.equal((await rpc("dashboard.save", { title: "", widgets: [] })).json().error.code, "invalid_params");
    assert.equal((await rpc("dashboard.save", { title: "X", widgets: [ { id: "w", kind: "chart" } ] })).json().error.code, "invalid_params");
    assert.equal((await rpc("dashboard.get", { id: "missing" })).json().error.code, "not_found");
  });
});
