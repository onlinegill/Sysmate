import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, beforeEach, describe, test } from "node:test";
import { CSRF_HEADER } from "@sysmate/contracts";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { authHeaders } from "./test-auth.js";
import { createTestDatabase, queryTestDatabase, resetTestDatabase } from "./test-database.js";
import { SecretStore } from "../src/secrets.js";

const ORIGIN = "https://sysmate.example.com:9898";
const HOST = "sysmate.example.com:9898";
const PASSWORD = "synthetic-test-password-0123456789";
const headers = { host: HOST, origin: ORIGIN };

type App = Awaited<ReturnType<typeof buildApp>>;

let databaseUrl = "";

function environment(root: string) {
  const configDir = join(root, "config");
  return {
    SYSMATE_PORT: "19897",
    SYSMATE_DATA_DIR: join(root, "data"),
    SYSMATE_CONFIG_DIR: configDir,
    SYSMATE_WEB_DIR: join(root, "web"),
    SYSMATE_PASSWORD_FILE: join(root, "password"),
        SYSMATE_DATABASE_URL: databaseUrl,
    SYSMATE_PUBLIC_ORIGIN: ORIGIN,
  };
}

describe("Sysmate server security", () => {
  let root: string;
  let app: App;

  const login = async (password = PASSWORD) =>
    app.inject({
      method: "POST",
      url: "/v1/auth/login",
      headers: await authHeaders(app, headers),
      payload: { password },
    });

  const signIn = async () => {
    const response = await login();
    assert.equal(response.statusCode, 200);
    const cookie = response.cookies[0];
    assert.ok(cookie);
    return {
      cookies: { [cookie.name]: cookie.value },
      csrf: response.json<{ csrfToken: string }>().csrfToken,
    };
  };

  before(async () => {
    databaseUrl = await createTestDatabase();
    root = mkdtempSync(join(tmpdir(), "sysmate-security-"));
    writeFileSync(join(root, "password"), PASSWORD, { mode: 0o600 });
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  beforeEach(async () => {
    await app?.close();
    rmSync(join(root, "data"), { recursive: true, force: true });
    await resetTestDatabase(databaseUrl);
    app = await buildApp(loadConfig(environment(root)));
  });
  after(async () => app.close());

  test("refuses to bind anywhere but loopback", () => {
    assert.throws(() => loadConfig({ SYSMATE_HOST: "0.0.0.0" }), /127\.0\.0\.1/);
  });

  test("refuses a password file other users can read", async () => {
    const other = mkdtempSync(join(tmpdir(), "sysmate-perms-"));
    writeFileSync(join(other, "password"), PASSWORD, { mode: 0o644 });
    await assert.rejects(
      buildApp(loadConfig({ ...environment(other) })),
      /must not be readable/,
    );
    rmSync(other, { recursive: true, force: true });
  });

  test("protected APIs reject anonymous requests", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/v1/rpc",
      headers,
      payload: { method: "settings.get" },
    });
    assert.equal(response.statusCode, 401);
  });

  test("a wrong password is rejected and sets no cookie", async () => {
    const response = await login("wrong-password");
    assert.equal(response.statusCode, 401);
    assert.equal(response.cookies.length, 0);
  });

  test("repeated failures lock sign-in, even for the right password", async () => {
    for (let attempt = 0; attempt < 5; attempt += 1) await login("wrong-password");
    const response = await login();
    assert.equal(response.statusCode, 429);
    assert.ok(Number(response.headers["retry-after"]) > 0);
  });

  test("session cookie is HttpOnly, Secure, SameSite=Strict and host-only", async () => {
    const cookie = (await login()).cookies[0];
    assert.equal(cookie?.name, "__Host-sysmate_session");
    assert.equal(cookie?.httpOnly, true);
    assert.equal(cookie?.secure, true);
    assert.equal(cookie?.sameSite, "Strict");
    assert.equal(cookie?.path, "/");
    assert.equal(cookie?.domain, undefined);
  });

  test("session token is stored only as a hash", async () => {
    const { cookies } = await signIn();
    const token = Object.values(cookies)[0] as string;
    const rows = await queryTestDatabase(databaseUrl, "SELECT token_hash FROM auth_sessions");
    assert.equal(rows.length, 1);
    assert.equal(JSON.stringify(rows).includes(token), false);
  });

  test("writes need the CSRF token", async () => {
    const { cookies, csrf } = await signIn();
    const payload = { method: "settings.get" };
    const rpc = (extra: Record<string, string>) =>
      app.inject({
        method: "POST",
        url: "/v1/rpc",
        headers: { ...headers, ...extra },
        cookies,
        payload,
      });
    assert.equal((await rpc({})).statusCode, 403);
    assert.equal((await rpc({ [CSRF_HEADER]: "forged" })).statusCode, 403);
    assert.equal((await rpc({ [CSRF_HEADER]: csrf })).statusCode, 200);
  });

  test("foreign and missing origins cannot write", async () => {
    const { cookies, csrf } = await signIn();
    for (const origin of ["https://evil.example", undefined]) {
      const response = await app.inject({
        method: "POST",
        url: "/v1/rpc",
        headers: { host: HOST, ...(origin ? { origin } : {}), [CSRF_HEADER]: csrf },
        cookies,
        payload: { method: "settings.get" },
      });
      assert.equal(response.statusCode, 403);
    }
  });

  test("login cannot be forged from another origin", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/v1/auth/login",
      headers: { host: HOST, origin: "https://evil.example" },
      payload: { password: PASSWORD },
    });
    assert.equal(response.statusCode, 403);
  });

  test("unknown Host headers are refused", async () => {
    const response = await app.inject({ url: "/health", headers: { host: "evil.example" } });
    assert.equal(response.statusCode, 403);
  });

  test("sign-in needs the token from bootstrap, so a foreign page cannot guess the password", async () => {
    // A cross-site page may POST JSON without a preflight, so the token is the only barrier.
    const forged = await app.inject({
      method: "POST",
      url: "/v1/auth/login",
      headers,
      payload: { password: PASSWORD },
    });
    assert.equal(forged.statusCode, 403);
    assert.equal((await login()).statusCode, 200);
  });

  test("a password change without a token is refused", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/v1/auth/password",
      headers,
      payload: { current: PASSWORD, next: "another-test-password-0000" },
    });
    assert.equal(response.statusCode, 403);
  });

  test("a correct login does not wipe a lockout that is still running", async () => {
    // Otherwise one right guess resets the timer and a brute-force run never stops.
    await queryTestDatabase(databaseUrl, "DELETE FROM login_throttles");
    for (let attempt = 0; attempt < 12; attempt += 1) await login("wrong-password-wrong-password");
    const before = (await queryTestDatabase(databaseUrl, "SELECT failures, locked_until FROM login_throttles"))[0] as {
      failures: number;
      locked_until: number;
    };
    assert.ok(before.failures >= 5, "the guesses should be counted");
    assert.ok(before.locked_until > Date.now(), "the guesses should have earned a lockout");

    // While the lock is running, even the right password is turned away.
    const refused = await login(PASSWORD);
    assert.equal(refused.statusCode, 429);
    const after = (await queryTestDatabase(databaseUrl, "SELECT failures, locked_until FROM login_throttles"))[0] as {
      failures: number;
      locked_until: number;
    };
    assert.equal(after.locked_until, before.locked_until, "a refused attempt must not move the lockout");
  });

  test("logout ends the session on the server", async () => {
    const { cookies, csrf } = await signIn();
    const logout = await app.inject({
      method: "POST",
      url: "/v1/auth/logout",
      headers: { ...headers, [CSRF_HEADER]: csrf },
      cookies,
    });
    assert.equal(logout.statusCode, 200);
    const session = await app.inject({ url: "/v1/auth/session", headers, cookies });
    assert.deepEqual(session.json(), { signedIn: false });
  });

  test("responses carry security headers", async () => {
    const response = await app.inject({ url: "/health", headers });
    assert.match(String(response.headers["content-security-policy"]), /default-src 'self'/);
    assert.equal(response.headers["x-frame-options"], "DENY");
    assert.equal(response.headers["x-content-type-options"], "nosniff");
    assert.match(String(response.headers["strict-transport-security"]), /max-age/);
  });

  test("static files cannot escape the web root", async () => {
    writeFileSync(join(root, "secret.txt"), "private");
    const response = await app.inject({ url: "/..%2f..%2fsecret.txt", headers });
    assert.notEqual(response.statusCode, 200);
    assert.equal(response.body.includes("private"), false);
  });

  test("settings validate, persist across restart, and reject unknown keys", async () => {
    const { cookies, csrf } = await signIn();
    const rpc = (target: App, method: string, params?: unknown) =>
      target.inject({
        method: "POST",
        url: "/v1/rpc",
        headers: { ...headers, [CSRF_HEADER]: csrf },
        cookies,
        payload: { id: 1, method, params },
      });

    const key = "sysmate.appearance.theme";
    assert.equal((await rpc(app, "settings.get")).json().result[key], "daylight");
    assert.equal(
      (await rpc(app, "settings.set", { key, value: "neon" })).json().error.code,
      "invalid_params",
    );
    assert.equal(
      (await rpc(app, "settings.set", { key: "__proto__", value: "x" })).json().error.code,
      "unknown_setting",
    );
    assert.equal(
      (await rpc(app, "toString")).json().error.code,
      "unknown_method",
    );
    assert.equal((await rpc(app, "settings.set", { key, value: "light" })).statusCode, 200);

    await app.close();
    app = await buildApp(loadConfig(environment(root)));
    assert.equal((await rpc(app, "settings.get")).json().result[key], "light");
  });

  test("private files are owner-only", () => {
    for (const path of ["config/password.verifier.json", "config/secrets.key"]) {
      assert.equal(statSync(join(root, path)).mode & 0o077, 0, path);
    }
  });
});

describe("Secret store", () => {
  test("encrypts at rest, survives reopening and rejects tampering", () => {
    const dir = mkdtempSync(join(tmpdir(), "sysmate-secrets-"));
    const store = new SecretStore(dir);
    store.set("provider.test", "synthetic-secret-value");
    assert.equal(readFileSync(join(dir, "secrets.enc"), "utf8").includes("synthetic"), false);
    assert.equal(new SecretStore(dir).get("provider.test"), "synthetic-secret-value");
    assert.deepEqual(store.names(), ["provider.test"]);

    const sealed = JSON.parse(readFileSync(join(dir, "secrets.enc"), "utf8"));
    sealed.data = Buffer.from("tampered").toString("base64");
    writeFileSync(join(dir, "secrets.enc"), JSON.stringify(sealed), { mode: 0o600 });
    assert.throws(() => store.get("provider.test"));
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("Default password and forced change", () => {
  let root: string;
  let dbUrl = "";
  let app: App;

  const boot = async (force: boolean) => {
    await app?.close();
    rmSync(join(root, "data"), { recursive: true, force: true });
    // Start from a fresh first run: no verifier, and the seed password file back in place.
    rmSync(join(root, "config", "password.verifier.json"), { force: true });
    rmSync(join(root, "password"), { force: true });
    writeFileSync(join(root, "password"), PASSWORD, { mode: 0o600 });
    await resetTestDatabase(dbUrl);
    app = await buildApp(
      loadConfig({ ...environment(root), SYSMATE_DATABASE_URL: dbUrl, SYSMATE_FORCE_PASSWORD_CHANGE: force ? "1" : "0" }),
    );
  };

  const login = async (password = PASSWORD) =>
    app.inject({
      method: "POST",
      url: "/v1/auth/login",
      headers: await authHeaders(app, headers),
      payload: { password },
    });

  const signIn = async (password = PASSWORD) => {
    const response = await login(password);
    assert.equal(response.statusCode, 200);
    const cookie = response.cookies[0];
    assert.ok(cookie);
    return {
      headers: {
        ...headers,
        cookie: `${cookie.name}=${cookie.value}`,
        [CSRF_HEADER]: response.json<{ csrfToken: string }>().csrfToken,
      },
    };
  };

  before(async () => {
    dbUrl = await createTestDatabase();
    root = mkdtempSync(join(tmpdir(), "sysmate-passwd-"));
    writeFileSync(join(root, "password"), PASSWORD, { mode: 0o600 });
    await boot(false);
  });
  after(() => rmSync(root, { recursive: true, force: true }));
  after(async () => app?.close());

  test("keeps the default password to itself, verifies current, and retires the old password", async () => {
    const boot0 = await app.inject({ method: "GET", url: "/v1/auth/bootstrap", headers });
    // This deployment is reached through a public origin (SYSMATE_PUBLIC_ORIGIN), so the live
    // first-run password must never be sent to an unauthenticated caller who could read it
    // and sign straight in.
    assert.equal(boot0.json().needsSetup, true);
    assert.equal(boot0.json().forceChange, false);
    assert.equal(boot0.json().defaultPassword, undefined);

    const auth = await signIn();
    const wrong = await app.inject({
      method: "POST",
      url: "/v1/auth/password",
      headers: auth.headers,
      payload: { current: "wrong-wrong-wrong-wrong", next: "new-password-12345" },
    });
    assert.equal(wrong.statusCode, 401);

    const changed = await app.inject({
      method: "POST",
      url: "/v1/auth/password",
      headers: auth.headers,
      payload: { current: PASSWORD, next: "new-password-12345" },
    });
    assert.equal(changed.statusCode, 200);

    const boot1 = await app.inject({ method: "GET", url: "/v1/auth/bootstrap", headers });
    assert.equal(boot1.json().needsSetup, false);
    assert.equal(boot1.json().defaultPassword, undefined);

    assert.equal((await login(PASSWORD)).statusCode, 401);
    assert.equal((await login("new-password-12345")).statusCode, 200);
  });

  test("the first-run password is never sent out, wherever the server is reached from", async () => {
    const { SYSMATE_PUBLIC_ORIGIN: _publicOrigin, ...localEnv } = { ...environment(root), SYSMATE_DATABASE_URL: dbUrl };
    const localHeaders = { host: "127.0.0.1:19897", origin: "http://127.0.0.1:19897" };
    const setups = [
      { env: localEnv, from: localHeaders },
      // A reverse proxy or port mapping makes any caller look local, so the pack is no exception.
      { env: { ...localEnv, SYSMATE_HOST: "0.0.0.0", SYSMATE_IN_CONTAINER: "1" }, from: localHeaders },
      { env: { ...localEnv, SYSMATE_HOST: "0.0.0.0", SYSMATE_IN_CONTAINER: "1", SYSMATE_PUBLIC_ORIGIN: ORIGIN }, from: headers },
    ];
    for (const { env, from } of setups) {
      await app?.close();
      rmSync(join(root, "data"), { recursive: true, force: true });
      rmSync(join(root, "config", "password.verifier.json"), { force: true });
      writeFileSync(join(root, "password"), PASSWORD, { mode: 0o600 });
      await resetTestDatabase(dbUrl);
      app = await buildApp(loadConfig(env));
      const boot0 = await app.inject({ method: "GET", url: "/v1/auth/bootstrap", headers: from });
      assert.equal(boot0.json().needsSetup, true);
      assert.equal(boot0.body.includes(PASSWORD), false);
      // The owner reads it from this owner-only file instead, as install.sh does.
      assert.equal(readFileSync(join(root, "password"), "utf8"), PASSWORD);
    }
  });

  test("with no password file, the generated password lands in an owner-only file and works", async () => {
    await app?.close();
    rmSync(join(root, "config", "password.verifier.json"), { force: true });
    rmSync(join(root, "password"), { force: true });
    await resetTestDatabase(dbUrl);
    app = await buildApp(loadConfig({ ...environment(root), SYSMATE_DATABASE_URL: dbUrl }));
    assert.equal(statSync(join(root, "password")).mode & 0o077, 0);
    assert.equal((await login(readFileSync(join(root, "password"), "utf8"))).statusCode, 200);
    writeFileSync(join(root, "password"), PASSWORD, { mode: 0o600 });
  });

  test("sysmate-passwd resets the owner's password after setup, once, and signs old sessions out", async () => {
    const env = { ...environment(root), SYSMATE_DATABASE_URL: dbUrl };
    const restart = async () => {
      await app?.close();
      app = await buildApp(loadConfig(env));
    };
    await app?.close();
    rmSync(join(root, "config", "password.verifier.json"), { force: true });
    writeFileSync(join(root, "password"), PASSWORD, { mode: 0o600 });
    await resetTestDatabase(dbUrl);
    await restart();
    const old = await signIn();
    const change = async (session: Awaited<ReturnType<typeof signIn>>, current: string, next: string) =>
      app.inject({ method: "POST", url: "/v1/auth/password", headers: session.headers, payload: { current, next } });
    assert.equal((await change(old, PASSWORD, "chosen-by-the-owner-1")).statusCode, 200);

    // The container start script seeds a new file when it finds none. It must not linger.
    writeFileSync(join(root, "password"), "a-seed-that-opens-nothing", { mode: 0o600 });
    await restart();
    assert.equal(existsSync(join(root, "password")), false);
    assert.equal((await login("a-seed-that-opens-nothing")).statusCode, 401);

    execFileSync(process.execPath, [fileURLToPath(new URL("../../../deploy/sysmate-passwd.mjs", import.meta.url)), "reset-from-the-host-1"], {
      env: { ...process.env, SYSMATE_CONFIG_DIR: join(root, "config") },
    });
    await restart();
    const info = await app.inject({ method: "GET", url: "/v1/auth/session", headers: old.headers });
    assert.equal(info.json().signedIn, false, "the reset signs old sessions out");
    assert.equal((await login("chosen-by-the-owner-1")).statusCode, 401);
    const fresh = await signIn("reset-from-the-host-1");
    assert.equal(existsSync(join(root, "config", "password.verifier.json")), false);

    // A later change must survive restarts: the reset is not applied twice.
    assert.equal((await change(fresh, "reset-from-the-host-1", "chosen-by-the-owner-2")).statusCode, 200);
    await restart();
    assert.equal((await login("chosen-by-the-owner-2")).statusCode, 200);
  });

  test("forced change gates the workspace until the password is set", async () => {
    await boot(true);
    const boot0 = await app.inject({ method: "GET", url: "/v1/auth/bootstrap", headers });
    assert.equal(boot0.json().forceChange, true);

    const auth = await signIn();
    const blocked = await app.inject({
      method: "POST",
      url: "/v1/rpc",
      headers: auth.headers,
      payload: { method: "settings.get" },
    });
    assert.equal(blocked.statusCode, 403);
    assert.match(blocked.json().error, /set your own password/i);

    const changed = await app.inject({
      method: "POST",
      url: "/v1/auth/password",
      headers: auth.headers,
      payload: { current: PASSWORD, next: "new-password-12345" },
    });
    assert.equal(changed.statusCode, 200);

    const allowed = await app.inject({
      method: "POST",
      url: "/v1/rpc",
      headers: auth.headers,
      payload: { method: "settings.get" },
    });
    assert.equal(allowed.statusCode, 200);
  });
});
