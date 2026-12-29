import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { CSRF_HEADER, PERSONAL_PROFILE, type ConsolidationRun, type Memory, type Profile } from "@sysmate/contracts";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createTestDatabase, queryTestDatabase } from "./test-database.js";

const PORT = 19909;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const PASSWORD = "synthetic-test-password-0123456789";

// The fullest wording, a shorter copy of it, and a note that says something else.
const RICH = "Alex likes filter coffee from the cafe on Bridge Road";
const PLAIN = "Alex likes filter coffee";
const OTHER = "The printer on floor three is out of paper";

describe("Memory auto-consolidation", () => {
  let root: string;
  let databaseUrl: string;
  let model: Server;
  let app: FastifyInstance;
  let cookie = "";
  let csrf = "";

  const rpc = async <T>(method: string, params: Record<string, unknown> = {}): Promise<{ result?: T; error?: { code: string; message: string } }> => {
    const response = await fetch(`${ORIGIN}/v1/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, cookie, [CSRF_HEADER]: csrf },
      body: JSON.stringify({ method, params }),
    });
    return await response.json() as { result?: T; error?: { code: string; message: string } };
  };
  const unwrap = async <T>(call: Promise<{ result?: T; error?: { code: string; message: string } }>): Promise<T> => {
    const response = await call;
    if (response.error) throw new Error(`${response.error.code}: ${response.error.message}`);
    assert.notEqual(response.result, undefined, "the RPC returned no result");
    return response.result as T;
  };
  const add = async (content: string) => unwrap<Memory>(rpc<Memory>("memory.add", { content }));
  const list = async () => unwrap<Memory[]>(rpc<Memory[]>("memory.list"));
  const tidy = async () => unwrap<ConsolidationRun>(rpc<ConsolidationRun>("memory.consolidate"));
  const log = async () => unwrap<ConsolidationRun[]>(rpc<ConsolidationRun[]>("memory.consolidation", { limit: 20 }));
  const use = async (id: string) => unwrap<{ selected: boolean }>(rpc<{ selected: boolean }>("profile.select", { id }));
  const until = async (check: () => Promise<boolean>, label: string) => {
    for (let attempt = 0; attempt < 600; attempt += 1) {
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail(`Timed out waiting for ${label}`);
  };
  const rows = async (profileId: string) =>
    await queryTestDatabase(
      databaseUrl,
      "SELECT id, content, created_at, merged_into FROM memories WHERE profile_id = $1 ORDER BY created_at",
      [profileId],
    );

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "sysmate-consolidation-"));
    databaseUrl = await createTestDatabase();
    writeFileSync(join(root, "password"), PASSWORD, { mode: 0o600 });
    model = createServer((request, response) => {
      if (request.url?.endsWith("/models")) {
        response.end(JSON.stringify({ data: [{ id: "test-model" }] }));
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end('data: {"choices":[{"delta":{"content":"Hi"}}]}\n\ndata: [DONE]\n\n');
    });
    await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
    const modelUrl = `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`;
    app = await buildApp(
      loadConfig({
        SYSMATE_PORT: String(PORT),
        SYSMATE_DATA_DIR: join(root, "data"),
        SYSMATE_CONFIG_DIR: join(root, "config"),
        SYSMATE_WEB_DIR: join(root, "web"),
        SYSMATE_PASSWORD_FILE: join(root, "password"),
        SYSMATE_DATABASE_URL: databaseUrl,
        SYSMATE_MODEL_BASE_URL: modelUrl,
      }),
      // A short sweep so the daily tidy-up can be seen, and a short interval so it is not skipped.
      { consolidationTickMs: 40, consolidationIntervalMs: 100 },
    ) as FastifyInstance;
    await app.listen({ port: PORT, host: "127.0.0.1" });
    const login = await fetch(`${ORIGIN}/v1/auth/login`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: ORIGIN,
        [CSRF_HEADER]: ((await (await fetch(`${ORIGIN}/v1/auth/bootstrap`, { headers: { origin: ORIGIN } })).json()) as { csrfToken: string }).csrfToken,
      },
      body: JSON.stringify({ password: PASSWORD }),
    });
    cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    csrf = ((await login.json()) as { csrfToken: string }).csrfToken;
  });

  after(async () => {
    await app.close();
    model.closeAllConnections();
    await new Promise<void>((resolve) => model.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  });

  beforeEach(async () => {
    // The daily sweep is switched off so it cannot tidy a profile out from under a test.
    await rpc("settings.set", { key: "sysmate.memory.consolidation", value: "off" });
    await queryTestDatabase(databaseUrl, "DELETE FROM consolidation_runs");
    await queryTestDatabase(databaseUrl, "DELETE FROM memories");
    await use(PERSONAL_PROFILE);
  });

  test("near-duplicate memories fold into the fullest wording and keep the first date", async () => {
    const plain = await add(PLAIN);
    const rich = await add(RICH);
    await add(OTHER);

    const run = await tidy();
    assert.equal(run.trigger, "manual");
    assert.equal(run.error, null);
    assert.equal(run.scanned, 3);
    assert.equal(run.merged, 1);
    assert.equal(run.groupsMerged, 1);
    assert.equal(run.detail[0]?.kept, rich.id);
    assert.deepEqual(run.detail[0]?.merged.map((item) => item.id), [plain.id]);

    const live = await list();
    assert.equal(live.length, 2);
    const kept = live.find((memory) => memory.id === rich.id);
    assert.equal(kept?.content, RICH);
    // The group keeps the date the first of them was noted.
    assert.equal(kept?.createdAt, plain.createdAt);

    // Nothing is thrown out: the folded note stays and points at what survived.
    const stored = await rows(PERSONAL_PROFILE);
    assert.equal(stored.length, 3);
    assert.equal(stored.find((row) => row.id === plain.id)?.merged_into, rich.id);
    assert.equal(stored.find((row) => row.id === rich.id)?.merged_into, null);
  });

  test("memories that only share a few words are left alone", async () => {
    await add("Alex likes filter coffee");
    await add("Alex likes chai");
    await add("the printer on floor three is out of paper");
    await add("the printer on floor three jams often");

    const run = await tidy();
    assert.equal(run.scanned, 4);
    assert.equal(run.merged, 0);
    assert.equal(run.groupsMerged, 0);
    assert.deepEqual(run.detail, []);
    assert.equal((await list()).length, 4);
  });

  test("a second tidy-up has nothing left to fold", async () => {
    await add(PLAIN);
    await add(RICH);
    await add(OTHER);

    assert.equal((await tidy()).merged, 1);
    const again = await tidy();
    assert.equal(again.merged, 0);
    assert.equal(again.groupsMerged, 0);
    assert.equal(again.scanned, 2);
    assert.equal((await list()).length, 2);
    assert.equal((await log()).length, 2);
  });

  test("a tidy-up never reaches into another profile's memory", async () => {
    const other = await unwrap<Profile>(rpc<Profile>("profile.create", { name: "Field" }));
    await add(PLAIN);
    await add(RICH);
    await use(other.id);
    await add(PLAIN);
    await add(RICH);
    await use(PERSONAL_PROFILE);

    assert.equal((await tidy()).merged, 1);
    assert.equal((await list()).length, 1);

    await use(other.id);
    assert.equal((await list()).length, 2);
    assert.equal((await log()).length, 0);
    assert.equal((await rows(other.id)).every((row) => row.merged_into === null), true);
    await use(PERSONAL_PROFILE);
  });

  test("the daily tidy-up runs on its own", async () => {
    await rpc("settings.set", { key: "sysmate.memory.consolidation", value: "on" });
    await add(PLAIN);
    await add(RICH);

    await until(async () => (await log()).some((run) => run.trigger === "daily"), "the daily tidy-up");
    const daily = (await log()).find((run) => run.trigger === "daily");
    assert.equal(daily?.merged, 1);
    assert.equal(daily?.groupsMerged, 1);
    assert.equal((await list()).length, 1);
  });

  test("the daily tidy-up stops when the setting is off", async () => {
    await add(PLAIN);
    await add(RICH);
    await new Promise((resolve) => setTimeout(resolve, 400));

    assert.equal((await log()).length, 0);
    assert.equal((await list()).length, 2);
  });
});
