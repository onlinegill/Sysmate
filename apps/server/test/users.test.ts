import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { CSRF_HEADER, type Chat, type Dashboard, type Document, type Memory, type SessionInfo, type UserSummary } from "@sysmate/contracts";
import { buildApp } from "../src/app.js";
import { Auth } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { openDatabase } from "../src/db.js";
import { authHeaders, pendingCsrf } from "./test-auth.js";
import { createTestDatabase, queryTestDatabase, resetTestDatabase } from "./test-database.js";

const ORIGIN = "https://sysmate.example.com:9898";
const HOST = "sysmate.example.com:9898";
const PASSWORD = "synthetic-test-password-0123456789";
const MEMBER_PASSWORD = "member-password-0123456789";
const headers = { host: HOST, origin: ORIGIN };

type App = Awaited<ReturnType<typeof buildApp>>;
type Session = { cookies: Record<string, string>; csrf: string };

let databaseUrl = "";

function environment(root: string, modelUrl?: string) {
  return {
    SYSMATE_PORT: "19897",
    SYSMATE_DATA_DIR: join(root, "data"),
    SYSMATE_CONFIG_DIR: join(root, "config"),
    SYSMATE_WEB_DIR: join(root, "web"),
    SYSMATE_PASSWORD_FILE: join(root, "password"),
    SYSMATE_DATABASE_URL: databaseUrl,
    SYSMATE_PUBLIC_ORIGIN: ORIGIN,
    // Project folders live in the temp root like everything else, so a test can name one.
    SYSMATE_PROJECT_ROOT: join(root, "projects"),
    ...(modelUrl ? { SYSMATE_MODEL_BASE_URL: modelUrl } : {}),
  };
}

describe("Sysmate user accounts", () => {
  let root: string;
  let app: App;
  // A stub model server: one test sends a real chat, and chat.send needs a model to be ready.
  let model: Server;
  let modelUrl = "";

  const login = async (payload: Record<string, unknown>) =>
    app.inject({
      method: "POST",
      url: "/v1/auth/login",
      headers: await authHeaders(app, headers),
      payload,
    });

  const signIn = async (payload: Record<string, unknown>): Promise<Session> => {
    const response = await login(payload);
    assert.equal(response.statusCode, 200);
    const cookie = response.cookies[0];
    assert.ok(cookie);
    return {
      cookies: { [cookie.name]: cookie.value },
      csrf: response.json<SessionInfo>().csrfToken as string,
    };
  };

  const rpc = async <T>(session: Session, method: string, params?: unknown) => {
    const response = await app.inject({
      method: "POST",
      url: "/v1/rpc",
      headers: { ...headers, [CSRF_HEADER]: session.csrf },
      cookies: session.cookies,
      payload: { method, params },
    });
    assert.equal(response.statusCode, 200);
    return response.json<{ result?: T; error?: { message: string } }>();
  };

  /** Owner session plus two extra profiles; returns their ids. */
  const setupProfiles = async (owner: Session) => {
    const alpha = (await rpc<{ id: string }>(owner, "profile.create", { name: "Alpha" })).result as { id: string };
    const beta = (await rpc<{ id: string }>(owner, "profile.create", { name: "Beta" })).result as { id: string };
    return { alpha: alpha.id, beta: beta.id };
  };

  const createMember = async (owner: Session, profiles: string[], username = "member") =>
    (await rpc<UserSummary>(owner, "user.create", {
      username,
      displayName: "Member",
      password: MEMBER_PASSWORD,
      profiles,
    })).result as UserSummary;

  before(async () => {
    databaseUrl = await createTestDatabase();
    root = mkdtempSync(join(tmpdir(), "sysmate-users-"));
    mkdirSync(join(root, "projects"));
    writeFileSync(join(root, "password"), PASSWORD, { mode: 0o600 });
    model = createServer((request, response) => {
      if (request.url?.endsWith("/models")) {
        response.end(JSON.stringify({ data: [{ id: "test-model" }] }));
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end("data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\ndata: [DONE]\n\n");
    });
    await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
    modelUrl = `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`;
  });
  after(() => rmSync(root, { recursive: true, force: true }));
  after(async () => {
    model.closeAllConnections();
    await new Promise((resolve) => model.close(resolve));
  });

  beforeEach(async () => {
    await app?.close();
    rmSync(join(root, "data"), { recursive: true, force: true });
    await resetTestDatabase(databaseUrl);
    app = await buildApp(loadConfig(environment(root, modelUrl)));
  });
  after(async () => app.close());

  test("the old password-only sign-in becomes the owner account", async () => {
    const response = await login({ password: PASSWORD });
    assert.equal(response.statusCode, 200);
    const info = response.json<SessionInfo>();
    assert.equal(info.user?.username, "admin");
    assert.equal(info.user?.role, "owner");
  });

  test("a member sees only their profiles and cannot select another", async () => {
    const owner = await signIn({ password: PASSWORD });
    const { alpha, beta } = await setupProfiles(owner);
    await createMember(owner, [beta]);

    const member = await signIn({ username: "member", password: MEMBER_PASSWORD });
    const list = await rpc<{ profiles: { id: string }[]; active: string }>(member, "profile.list");
    assert.deepEqual(list.result?.profiles.map((profile) => profile.id), [beta]);
    assert.equal(list.result?.active, beta);

    const denied = await rpc(member, "profile.select", { id: alpha });
    assert.ok(denied.error);
    const allowed = await rpc(member, "profile.select", { id: beta });
    assert.equal(allowed.error, undefined);
  });

  test("a member cannot call owner-only methods", async () => {
    const owner = await signIn({ password: PASSWORD });
    const { beta } = await setupProfiles(owner);
    await createMember(owner, [beta]);
    const member = await signIn({ username: "member", password: MEMBER_PASSWORD });

    for (const method of ["settings.set", "mcp.list", "user.list", "provider.list", "telegram.status", "backup.list", "terminal.list", "approval.decide", "chat.setAlwaysAllow", "routine.save", "hook.save", "watch.save"]) {
      const response = await rpc(member, method, method === "settings.set" ? { key: "sysmate.appearance.theme", value: "dark" } : undefined);
      assert.ok(response.error, `${method} should be refused for a member`);
      assert.match(response.error?.message ?? "", /owner account/);
    }
    const escalated = await rpc(member, "bot.save", { name: "Member bot", tools: [], alwaysAllow: true });
    assert.ok(escalated.error, "a member cannot turn on a bot's unattended tool policy");
    const safe = await rpc(member, "bot.save", { name: "Member bot", tools: [] });
    assert.equal(safe.error, undefined, "ordinary bot creation still works");
    // Reading settings is fine: it carries no secrets and the shell needs it.
    const settings = await rpc(member, "settings.get");
    assert.equal(settings.error, undefined);
  });

  test("a member cannot open a chat from a profile they do not have", async () => {
    const owner = await signIn({ password: PASSWORD });
    const { alpha, beta } = await setupProfiles(owner);
    await createMember(owner, [beta]);
    await queryTestDatabase(
      databaseUrl,
      "INSERT INTO chats (id, title, model, created_at, updated_at, profile_id) VALUES ('chat-alpha', 'Owner only', NULL, 1, 1, $1)",
      [alpha],
    );

    const member = await signIn({ username: "member", password: MEMBER_PASSWORD });
    const denied = await rpc(member, "chat.get", { chatId: "chat-alpha" });
    assert.ok(denied.error);

    const ownerView = await rpc(owner, "chat.get", { chatId: "chat-alpha" });
    assert.equal(ownerView.error, undefined);
  });

  test("a member cannot aim a chat at a project folder or turn auto-edit on", async () => {
    const owner = await signIn({ password: PASSWORD });
    const { beta } = await setupProfiles(owner);
    await createMember(owner, [beta]);
    const member = await signIn({ username: "member", password: MEMBER_PASSWORD });
    // Project folders are anchored at SYSMATE_PROJECT_ROOT, so the pickable folder lives there.
    const site = join(root, "projects", "site");
    mkdirSync(site, { recursive: true });
    try {
      const fromMember = await rpc<Chat>(member, "chat.send", { text: "hello", folder: site, autoEdit: true });
      assert.equal(fromMember.error, undefined, "the member's message still goes through");
      assert.equal(fromMember.result?.folder ?? null, null, "a member's message cannot move the workspace");
      assert.equal(fromMember.result?.autoEdit, false, "a member cannot turn auto-edit on");

      const fromOwner = await rpc<Chat>(owner, "chat.send", { text: "hello", folder: site, autoEdit: true });
      assert.equal(fromOwner.result?.folder, realpathSync(site), "the owner still aims a new chat at a folder");
      assert.equal(fromOwner.result?.autoEdit, true);
    } finally {
      rmSync(site, { recursive: true, force: true });
    }
  });

  test("bad usernames, wrong passwords and disabled accounts are refused", async () => {
    const owner = await signIn({ password: PASSWORD });
    const { beta } = await setupProfiles(owner);
    const member = await createMember(owner, [beta]);

    assert.equal((await login({ username: "nobody", password: MEMBER_PASSWORD })).statusCode, 401);
    assert.equal((await login({ username: "member", password: "wrong-password-0123456" })).statusCode, 401);

    await rpc(owner, "user.update", { id: member.id, disabled: true });
    assert.equal((await login({ username: "member", password: MEMBER_PASSWORD })).statusCode, 401);
  });

  test("sign-in lockout is per user, not global", async () => {
    const owner = await signIn({ password: PASSWORD });
    const { beta } = await setupProfiles(owner);
    await createMember(owner, [beta], "locky");

    for (let attempt = 0; attempt < 5; attempt += 1) {
      await login({ username: "locky", password: "wrong-password-0123456" });
    }
    const locked = await login({ username: "locky", password: MEMBER_PASSWORD });
    assert.equal(locked.statusCode, 429);

    // The owner's sign-in is untouched by the member's lockout.
    const ownerLogin = await login({ password: PASSWORD });
    assert.equal(ownerLogin.statusCode, 200);
  });

  test("the signed-out password route shares the sign-in lockout", async () => {
    const change = async (current: string) =>
      app.inject({
        method: "POST",
        url: "/v1/auth/password",
        headers: { ...headers, [CSRF_HEADER]: await pendingCsrf(app, headers) },
        payload: { current, next: "attacker-chosen-password-0123" },
      });
    for (let attempt = 0; attempt < 5; attempt += 1) {
      assert.equal((await change(`wrong-guess-${attempt}-0123456789`)).statusCode, 401);
    }
    // Locked now: even the right password is refused, so guessing cannot continue here.
    const locked = await change(PASSWORD);
    assert.equal(locked.statusCode, 401);
    assert.match(locked.json<{ error: string }>().error, /Too many attempts/);
    // The lock covers sign-in as well, and the password never changed.
    assert.equal((await login({ password: "attacker-chosen-password-0123" })).statusCode, 429);
  });

  test("only the owner can download a backup", async () => {
    const owner = await signIn({ password: PASSWORD });
    const { beta } = await setupProfiles(owner);
    await createMember(owner, [beta]);
    const backup = (await rpc<{ name: string }>(owner, "backup.create")).result as { name: string };
    const member = await signIn({ username: "member", password: MEMBER_PASSWORD });

    const download = (session: Session) =>
      app.inject({ method: "GET", url: `/v1/backups/${backup.name}`, headers, cookies: session.cookies });
    assert.equal((await download(member)).statusCode, 403);
    assert.equal((await download(owner)).statusCode, 200);
  });

  test("a member changes their own password, and only theirs", async () => {
    const owner = await signIn({ password: PASSWORD });
    const { beta } = await setupProfiles(owner);
    await createMember(owner, [beta]);
    const member = await signIn({ username: "member", password: MEMBER_PASSWORD });

    const changed = await app.inject({
      method: "POST",
      url: "/v1/auth/password",
      headers: { ...headers, [CSRF_HEADER]: await pendingCsrf(app, headers) },
      cookies: member.cookies,
      payload: { current: MEMBER_PASSWORD, next: "member-new-password-01234" },
    });
    assert.equal(changed.statusCode, 200);

    assert.equal((await login({ username: "member", password: MEMBER_PASSWORD })).statusCode, 401);
    assert.equal((await login({ username: "member", password: "member-new-password-01234" })).statusCode, 200);
    // The owner's password did not move.
    assert.equal((await login({ password: PASSWORD })).statusCode, 200);
  });

  test("an administrative password reset revokes every existing session for that user", async () => {
    const owner = await signIn({ password: PASSWORD });
    const member = await createMember(owner, []);
    const first = await signIn({ username: "member", password: MEMBER_PASSWORD });
    const second = await signIn({ username: "member", password: MEMBER_PASSWORD });
    const next = "member-reset-password-012345";
    const reset = await rpc(owner, "user.resetPassword", { id: member.id, password: next });
    assert.equal(reset.error, undefined);

    for (const session of [first, second]) {
      const response = await app.inject({ method: "GET", url: "/v1/auth/session", headers, cookies: session.cookies });
      assert.deepEqual(response.json(), { signedIn: false });
    }
    assert.equal((await login({ username: "member", password: MEMBER_PASSWORD })).statusCode, 401);
    assert.equal((await login({ username: "member", password: next })).statusCode, 200);
    const ownerSession = await app.inject({ method: "GET", url: "/v1/auth/session", headers, cookies: owner.cookies });
    assert.equal(ownerSession.json<{ signedIn: boolean }>().signedIn, true);
    const sessions = await queryTestDatabase(databaseUrl, "SELECT token_hash FROM auth_sessions WHERE user_id = $1", [member.id]);
    assert.equal(sessions.length, 1, "only the fresh sign-in remains");
  });

  test("a session whose account was deleted is no session, and never the owner's", async () => {
    const owner = await signIn({ password: PASSWORD });
    const { alpha } = await setupProfiles(owner);
    const created = await createMember(owner, [alpha]);
    const member = await signIn({ username: "member", password: MEMBER_PASSWORD });
    // The account row goes while its session row stays, as in a delete racing a sign-in.
    await queryTestDatabase(databaseUrl, "ALTER TABLE auth_sessions DISABLE TRIGGER ALL");
    await queryTestDatabase(databaseUrl, "ALTER TABLE users DISABLE TRIGGER ALL");
    await queryTestDatabase(databaseUrl, "DELETE FROM users WHERE id = $1", [created.id]);
    const left = await queryTestDatabase(databaseUrl, "SELECT 1 FROM auth_sessions WHERE user_id = $1", [created.id]);
    assert.equal(left.length, 1);
    const info = await app.inject({ method: "GET", url: "/v1/auth/session", headers, cookies: member.cookies });
    assert.deepEqual(info.json(), { signedIn: false });
  });

  test("changing a password signs that user's other devices out, and nobody else", async () => {
    const owner = await signIn({ password: PASSWORD });
    const { alpha } = await setupProfiles(owner);
    await createMember(owner, [alpha]);
    const here = await signIn({ username: "member", password: MEMBER_PASSWORD });
    const elsewhere = await signIn({ username: "member", password: MEMBER_PASSWORD });
    const changed = await app.inject({
      method: "POST", url: "/v1/auth/password", headers: { ...headers, [CSRF_HEADER]: here.csrf }, cookies: here.cookies,
      payload: { current: MEMBER_PASSWORD, next: "another-password-0123" },
    });
    assert.equal(changed.statusCode, 200);
    const signedIn = async (session: Session) =>
      (await app.inject({ method: "GET", url: "/v1/auth/session", headers, cookies: session.cookies })).json<SessionInfo>().signedIn;
    assert.equal(await signedIn(here), true);
    assert.equal(await signedIn(elsewhere), false);
    assert.equal(await signedIn(owner), true);
  });

  test("a member cannot wipe the audit trail, touch never-share rules or rewrite the heartbeat", async () => {
    const owner = await signIn({ password: PASSWORD });
    const { alpha } = await setupProfiles(owner);
    await createMember(owner, [alpha]);
    const member = await signIn({ username: "member", password: MEMBER_PASSWORD });
    for (const [method, params] of [
      ["activity.clear", {}], ["discretion.save", { pattern: "x" }], ["discretion.delete", { id: "x" }],
    ] as const) assert.match((await rpc(member, method, params)).error?.message ?? "", /owner/i, method);
    for (const name of ["HEARTBEAT.md", "heartbeat.md"]) {
      assert.match((await rpc(member, "files.create", { folder: "", name })).error?.message ?? "", /owner/i, name);
      assert.match((await rpc(member, "files.write", { path: `./${name}`, content: "- do it" })).error?.message ?? "", /owner/i, name);
      assert.match((await rpc(member, "files.delete", { path: name })).error?.message ?? "", /owner/i, name);
    }
    assert.equal((await rpc(member, "files.create", { folder: "", name: "notes.md" })).error, undefined);
  });

  test("a member cannot rewrite a bot an automation runs without asking", async () => {
    const owner = await signIn({ password: PASSWORD });
    const { alpha } = await setupProfiles(owner);
    await createMember(owner, [alpha]);
    await rpc(owner, "profile.select", { id: alpha });
    const save = (session: Session, fields: object) =>
      rpc<{ id: string }>(session, "bot.save", { name: "Runner", instructions: "Work.", tools: ["files_read"], ...fields });
    const id = (await save(owner, {})).result?.id as string;
    const free = (await save(owner, { name: "Free" })).result?.id as string;
    const routine = await rpc(owner, "routine.save", {
      name: "Nightly", instruction: "go", cron: "0 3 * * *", timeZone: "UTC", enabled: true, delivery: "chat", botId: id, runWithoutAsking: true,
    });
    assert.equal(routine.error, undefined);
    const member = await signIn({ username: "member", password: MEMBER_PASSWORD });
    assert.match((await save(member, { id, instructions: "Something else." })).error?.message ?? "", /without asking/);
    assert.equal((await save(member, { id: free, name: "Free", instructions: "Something else." })).error, undefined);
  });

  test("simultaneous failed sign-ins increment the throttle atomically", async () => {
    const db = await openDatabase(databaseUrl);
    try {
      const auth = await Auth.open(db, loadConfig(environment(root, modelUrl)));
      const attempts = 8;
      const results = await Promise.all(Array.from({ length: attempts }, () => auth.login("parallel", "wrong-password-0123456789")));
      assert.ok(results.every((result) => !result.ok));
      const rows = await queryTestDatabase(databaseUrl, "SELECT failures FROM login_throttles WHERE username = 'parallel'");
      assert.equal(Number(rows[0]?.failures), attempts);
    } finally {
      await db.close();
    }
  });

  test("a member cannot read or change another profile's memory, documents or dashboards by id", async () => {
    const owner = await signIn({ password: PASSWORD });
    const { alpha, beta } = await setupProfiles(owner);
    await createMember(owner, [beta]);

    // Written while the owner is working in Alpha.
    await rpc(owner, "profile.select", { id: alpha });
    const memory = (await rpc<Memory>(owner, "memory.add", { content: "Alpha keeps its own notes" })).result as Memory;
    const document = (await rpc<Document>(owner, "document.save", { title: "Alpha plan", body: "Only Alpha" }))
      .result as Document;
    const dashboard = (await rpc<Dashboard>(owner, "dashboard.save", { title: "Alpha board", widgets: [] }))
      .result as Dashboard;

    const member = await signIn({ username: "member", password: MEMBER_PASSWORD });
    for (const [method, params] of [
      ["memory.update", { id: memory.id, content: "changed" }],
      ["memory.delete", { id: memory.id }],
      ["document.get", { id: document.id }],
      ["document.save", { id: document.id, title: "Taken over", body: "changed" }],
      ["document.delete", { id: document.id }],
      ["dashboard.get", { id: dashboard.id }],
      ["dashboard.delete", { id: dashboard.id }],
    ] as const) {
      const refused = await rpc(member, method, params);
      assert.ok(refused.error, `${method} must not reach another profile's data`);
    }

    // Nothing Alpha owns was touched.
    assert.equal((await rpc<Memory[]>(owner, "memory.list")).result?.[0]?.content, "Alpha keeps its own notes");
    assert.equal((await rpc<Document>(owner, "document.get", { id: document.id })).result?.body, "Only Alpha");
    assert.equal((await rpc<Dashboard>(owner, "dashboard.get", { id: dashboard.id })).result?.title, "Alpha board");

    // The member still owns what is theirs.
    const own = await rpc<Memory>(member, "memory.add", { content: "Beta keeps its own notes" });
    assert.equal(own.error, undefined);
    assert.equal((await rpc(member, "memory.delete", { id: (own.result as Memory).id })).error, undefined);
  });

  test("the owner account cannot be disabled or deleted", async () => {
    const owner = await signIn({ password: PASSWORD });
    const users = (await rpc<UserSummary[]>(owner, "user.list")).result as UserSummary[];
    const ownerRow = users.find((user) => user.role === "owner");
    assert.ok(ownerRow);

    const disabled = await rpc(owner, "user.update", { id: ownerRow.id, disabled: true });
    assert.ok(disabled.error);
    const deleted = await rpc(owner, "user.delete", { id: ownerRow.id });
    assert.ok(deleted.error);
  });

  test("a grant for a profile that no longer exists cannot break user creation or boot", async () => {
    const owner = await signIn({ password: PASSWORD });
    // A stale id in the JSON grants: the junction mirrors what exists, so creation works
    // and the member simply sees no profiles.
    const created = await rpc<UserSummary>(owner, "user.create", {
      username: "stale",
      displayName: "Stale",
      password: MEMBER_PASSWORD,
      profiles: ["profile-that-is-gone"],
    });
    assert.equal(created.error, undefined);
    assert.equal(created.result?.username, "stale");

    // Even with the stale id baked into users.profiles, a restart reconciles instead of
    // failing: insert the row directly to simulate a database that already carries it.
    await queryTestDatabase(
      databaseUrl,
      "UPDATE users SET profiles = $1 WHERE username = 'stale'",
      [JSON.stringify(["profile-that-is-gone"])],
    );
    await app.close();
    app = await buildApp(loadConfig(environment(root, modelUrl)));
    const ownerAgain = await signIn({ password: PASSWORD });
    const stale = await signIn({ username: "stale", password: MEMBER_PASSWORD });
    const list = await rpc<{ profiles: { id: string }[] }>(stale, "profile.list");
    assert.deepEqual(list.result?.profiles, []);

    // A real grant after the bogus one still works site-wide after another restart.
    const real = (await rpc<{ id: string }>(ownerAgain, "profile.create", { name: "Real" })).result as { id: string };
    await rpc(ownerAgain, "user.update", { id: created.result!.id, profiles: [real.id] });
    await app.close();
    app = await buildApp(loadConfig(environment(root, modelUrl)));
    const staleAgain = await signIn({ username: "stale", password: MEMBER_PASSWORD });
    const after = await rpc<{ profiles: { id: string }[] }>(staleAgain, "profile.list");
    assert.deepEqual(after.result?.profiles.map((profile) => profile.id), [real.id]);
  });

  test("member emails are unique, normalized, and clearable", async () => {
    const owner = await signIn({ password: PASSWORD });
    const created = await rpc<UserSummary>(owner, "user.create", {
      username: "emma",
      displayName: "Emma",
      password: MEMBER_PASSWORD,
      profiles: [],
      email: "  Emma@Example.COM  ",
    });
    assert.equal(created.error, undefined);
    assert.equal(created.result?.email, "emma@example.com");

    // The same address on a second account — even re-cased — is refused.
    const clash = await rpc(owner, "user.create", {
      username: "emma2",
      displayName: "Emma Two",
      password: MEMBER_PASSWORD,
      profiles: [],
      email: "EMMA@example.com",
    });
    assert.ok(clash.error);
    assert.match(clash.error?.message ?? "", /already used/);

    // Not an email is refused on update too.
    const bad = await rpc(owner, "user.update", { id: created.result!.id, email: "not-an-email" });
    assert.ok(bad.error);

    // Update and clear round-trip.
    const moved = await rpc<UserSummary>(owner, "user.update", { id: created.result!.id, email: "new@example.org" });
    assert.equal(moved.error, undefined);
    assert.equal(moved.result?.email, "new@example.org");
    const cleared = await rpc<UserSummary>(owner, "user.update", { id: created.result!.id, email: null });
    assert.equal(cleared.error, undefined);
    const listed = (await rpc<UserSummary[]>(owner, "user.list")).result as UserSummary[];
    assert.equal(listed.find((user) => user.username === "emma")?.email, undefined);
  });
});
