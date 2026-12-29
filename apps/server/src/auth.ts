import {
  createHash,
  randomBytes,
  randomUUID,
  scrypt as scryptCallback,
  timingSafeEqual,
  type ScryptOptions,
} from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { SessionUser, UserSummary } from "@sysmate/contracts";
import type { Config } from "./config.js";
import type { Db } from "./db.js";
import { UserError } from "./errors.js";
import { assertOwnerOnly, writePrivateFile } from "./files.js";

const SCRYPT = { N: 2 ** 16, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };
const KEY_LENGTH = 32;
const SESSION_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
const FREE_FAILURES = 4;
const MAX_LOCK_MS = 15 * 60 * 1000;
const MIN_PASSWORD_LENGTH = 16;
/** How long a tab may hold the pre-sign-in CSRF token before it has to load the page again. */
const PENDING_CSRF_LIFETIME_MS = 60 * 60 * 1000;

/** The first account, created from the initial workspace password. */
export const OWNER_USERNAME = (process.env.SYSMATE_OWNER_USERNAME?.trim().toLowerCase() || "admin");
const OWNER_DISPLAY_NAME = process.env.SYSMATE_OWNER_NAME?.trim() || "Owner";
/** No account name is near this long, so longer ones never reach the database. */
const MAX_USERNAME_INPUT = 64;
const THROTTLE_KEPT_MS = 24 * 60 * 60 * 1000;
const USERNAME_PATTERN = /^[a-z0-9_.-]{2,32}$/;

export type AuthSession = { csrfToken: string; user: SessionUser; selectedProfile?: string };
export type LoginResult =
  | { ok: true; token: string; expiresAt: number }
  | { ok: false; retryAfterSeconds?: number };

/** `reset` marks one written by sysmate-passwd: the next start applies it to the owner, once. */
type Verifier = { salt: string; hash: string; defaultPassword?: string; reset?: boolean };
type PendingCsrf = { token: string; expiresAt: number };
type UserRow = {
  id: string;
  username: string;
  display_name: string;
  role: "owner" | "member";
  salt: string;
  hash: string;
  profiles: string;
  disabled: number;
  default_password: string | null;
  created_at: number;
  email?: string | null;
  allowed_servers?: string | null;
};

/** Each hash takes 64 MB, so a flood of sign-ins must queue instead of exhausting the host. */
const MAX_HASHES = 4;
const MAX_WAITING_HASHES = 64;
let hashing = 0;
const waitingHashes: (() => void)[] = [];

const scrypt = async (password: string, salt: Buffer, options: ScryptOptions): Promise<Buffer> => {
  if (hashing >= MAX_HASHES) {
    if (waitingHashes.length >= MAX_WAITING_HASHES) throw new UserError("busy", "Too many sign-ins at once. Try again in a moment.");
    // The finishing hash hands its slot over, so the count stays right.
    await new Promise<void>((resolve) => waitingHashes.push(resolve));
  } else {
    hashing += 1;
  }
  try {
    return await derive(password, salt, options);
  } finally {
    const next = waitingHashes.shift();
    if (next) next();
    else hashing -= 1;
  }
};

const derive = (password: string, salt: Buffer, options: ScryptOptions) =>
  new Promise<Buffer>((resolve, reject) => {
    scryptCallback(password, salt, KEY_LENGTH, options, (error, key) =>
      error ? reject(error) : resolve(key),
    );
  });

async function createVerifier(password: string): Promise<{ salt: string; hash: string }> {
  const salt = randomBytes(16);
  const hash = await scrypt(password, salt, SCRYPT);
  return { salt: salt.toString("base64"), hash: hash.toString("base64") };
}

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

const toSessionUser = (row: UserRow): SessionUser => ({
  username: row.username,
  displayName: row.display_name,
  role: row.role,
  profiles: row.role === "owner" ? [] : (JSON.parse(row.profiles) as string[]),
});

const parseServers = (raw: string | null | undefined): string[] => {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((s): s is string => typeof s === "string" && s.trim().length > 0) : [];
  } catch {
    return [];
  }
};

const cleanServers = (input: unknown): string[] => {
  if (!Array.isArray(input)) throw new Error("Choose valid server names.");
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of input) {
    if (typeof item !== "string") continue;
    const clean = item.trim().toLowerCase();
    if (!clean || clean.length > 64 || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
};

const toSummary = (row: UserRow): UserSummary => ({
  id: row.id,
  username: row.username,
  displayName: row.display_name,
  role: row.role,
  profiles: JSON.parse(row.profiles) as string[],
  servers: parseServers(row.allowed_servers),
  disabled: row.disabled !== 0,
  createdAt: Number(row.created_at),
  ...(row.email ? { email: row.email } : {}),
});

/** Trims and lowercases an optional email; rejects anything that is not one. */
const normalizeEmail = (email: unknown): string | null => {
  if (email === undefined || email === null) return null;
  if (typeof email !== "string") throw new Error("That does not look like an email address.");
  const value = email.trim().toLowerCase();
  if (!value) return null;
  if (value.length > 254 || !/^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(value)) {
    throw new Error("That does not look like an email address.");
  }
  return value;
};

const normalizeUsername = (username: unknown): string =>
  typeof username === "string" ? username.trim().toLowerCase() : "";

export class Auth {
  private constructor(
    private readonly db: Db,
    private readonly verifierPath: string,
    private readonly seedPasswordPath: string,
    private ownerDefaultPassword: string | undefined,
  ) {}

  /** The token this tab may use to sign in, until it expires or is used. */
  private pendingCsrf?: PendingCsrf;

  /**
   * Opens the user store. The first run seeds the owner account from the saved verifier,
   * or creates one from the owner-only password file / a random default, exactly as the
   * old single-password sign-in did — so the password the owner already uses keeps
   * working, now as the owner account's password. The default stays in the owner-only
   * password file until it is changed; it is never sent over HTTP.
   */
  static async open(db: Db, config: Config): Promise<Auth> {
    const verifierPath = join(config.configDir, "password.verifier.json");
    // The credential files must never be readable by other users of the host, whether
    // or not this start still needs them to seed the owner account.
    if (existsSync(verifierPath)) assertOwnerOnly(verifierPath);
    if (existsSync(config.passwordFile)) assertOwnerOnly(config.passwordFile);
    const existing = (await db.prepare("SELECT COUNT(*) AS n FROM users").get()) as { n: number };
    let ownerDefaultPassword: string | undefined;
    if (Number(existing.n) === 0) {
      let verifier: Verifier;
      if (existsSync(verifierPath)) {
        assertOwnerOnly(verifierPath);
        verifier = JSON.parse(readFileSync(verifierPath, "utf8")) as Verifier;
      } else {
        let initialPassword: string;
        if (existsSync(config.passwordFile)) {
          assertOwnerOnly(config.passwordFile);
          initialPassword = readFileSync(config.passwordFile, "utf8").trim();
        } else {
          initialPassword = randomBytes(18).toString("base64url");
          // The only place the owner can read it: no route ever returns it.
          writePrivateFile(config.passwordFile, initialPassword);
        }
        if (initialPassword.length < MIN_PASSWORD_LENGTH) {
          throw new Error(`The sign-in password must have at least ${MIN_PASSWORD_LENGTH} characters`);
        }
        verifier = { ...(await createVerifier(initialPassword)), defaultPassword: initialPassword };
        writePrivateFile(verifierPath, JSON.stringify(verifier));
      }
      ownerDefaultPassword = verifier.defaultPassword;
      await db
        .prepare(
          `INSERT INTO users (id, username, display_name, role, salt, hash, profiles, disabled, default_password, created_at)
           VALUES (?, ?, ?, 'owner', ?, ?, '[]', 0, ?, ?)`,
        )
        .run(randomUUID(), OWNER_USERNAME, OWNER_DISPLAY_NAME, verifier.salt, verifier.hash, verifier.defaultPassword ?? null, Date.now());
      if (verifier.reset === true) rmSync(verifierPath, { force: true });
    } else {
      await Auth.applyReset(db, verifierPath);
      const owner = (await db
        .prepare("SELECT default_password FROM users WHERE role = 'owner' ORDER BY created_at LIMIT 1")
        .get()) as { default_password: string | null } | undefined;
      ownerDefaultPassword = owner?.default_password ?? undefined;
      // The container start script writes a new seed file when it finds none. Once the owner has
      // their own password that seed opens nothing, so it must not sit there looking real.
      if (ownerDefaultPassword === undefined) {
        try {
          rmSync(config.passwordFile, { force: true });
        } catch {
          // A read-only file is harmless here: nothing reads it any more.
        }
      }
    }
    return new Auth(db, verifierPath, config.passwordFile, ownerDefaultPassword);
  }

  /** Applies a password set with sysmate-passwd to the owner, and signs every device of theirs out. */
  private static async applyReset(db: Db, verifierPath: string): Promise<void> {
    if (!existsSync(verifierPath)) return;
    const saved = JSON.parse(readFileSync(verifierPath, "utf8")) as Verifier;
    if (saved.reset !== true) return;
    await db.transaction(async () => {
      const owner = (await db
        .prepare("SELECT id, username FROM users WHERE role = 'owner' ORDER BY created_at LIMIT 1")
        .get()) as { id: string; username: string } | undefined;
      if (!owner) throw new Error("There is no owner account.");
      await db.prepare("UPDATE users SET salt = ?, hash = ?, default_password = NULL WHERE id = ?").run(saved.salt, saved.hash, owner.id);
      await db.prepare("DELETE FROM auth_sessions WHERE user_id = ? OR user_id IS NULL").run(owner.id);
      await db.prepare("DELETE FROM login_throttles WHERE username = ?").run(owner.username);
    });
    rmSync(verifierPath, { force: true });
  }

  /** Whether the owner has not yet set their own password (the default is still in place). */
  needsSetup(): boolean {
    return this.ownerDefaultPassword !== undefined;
  }

  private async userByUsername(username: string): Promise<UserRow | undefined> {
    return (await this.db.prepare("SELECT * FROM users WHERE username = ?").get(username)) as UserRow | undefined;
  }

  private async ownerRow(): Promise<UserRow> {
    const row = (await this.db
      .prepare("SELECT * FROM users WHERE role = 'owner' ORDER BY created_at LIMIT 1")
      .get()) as UserRow | undefined;
    if (!row) throw new Error("There is no owner account.");
    return row;
  }

  /** Changes a user's password after verifying their current one. */
  async changePasswordFor(userId: string, current: string, next: string, now = Date.now()): Promise<void> {
    const row = (await this.db.prepare("SELECT * FROM users WHERE id = ?").get(userId)) as UserRow | undefined;
    if (!row) throw new Error("That account no longer exists.");
    // The signed-out first-run route checks the owner's password too, so it shares the
    // sign-in lockout. Otherwise it would be an unthrottled way to guess that password.
    const throttle = await this.throttle(row.username);
    if (throttle.locked_until > now) throw new Error("Too many attempts. Wait a moment and try again.");
    const actual = await scrypt(current, Buffer.from(row.salt, "base64"), SCRYPT);
    if (!timingSafeEqual(actual, Buffer.from(row.hash, "base64"))) {
      await this.recordFailure(row.username, now);
      throw new Error("The current password is incorrect.");
    }
    await this.setUserPassword(row, next);
    // A password change is the user's answer to someone else trying to guess it, so their
    // lockout goes with the old password. Sessions are the caller's job: see
    // changePasswordForSession, which keeps only the one the change was made in.
    await this.db.prepare("DELETE FROM login_throttles WHERE username = ?").run(row.username);
    if (row.role === "owner") await this.db.prepare("DELETE FROM login_throttles").run();
  }

  /** The old route's behaviour: change the owner's password (first run, no session yet). */
  async changePassword(current: string, next: string): Promise<void> {
    const owner = await this.ownerRow();
    await this.changePasswordFor(owner.id, current, next);
    await this.db.prepare("DELETE FROM auth_sessions WHERE user_id = ? OR user_id IS NULL").run(owner.id);
  }

  /** Changes the password of whoever owns this session (a member changes their own). */
  async changePasswordForSession(token: string, current: string, next: string): Promise<void> {
    const row = (await this.db
      .prepare("SELECT user_id FROM auth_sessions WHERE token_hash = ?")
      .get(hashToken(token))) as { user_id: string | null } | undefined;
    if (!row) throw new Error("That session no longer exists.");
    const userId = row.user_id ?? (await this.ownerRow()).id;
    await this.changePasswordFor(userId, current, next);
    // Whoever may have signed in with the old password is out; this tab stays signed in.
    await this.db
      .prepare("DELETE FROM auth_sessions WHERE token_hash <> ? AND (user_id = ? OR (user_id IS NULL AND ? = (SELECT id FROM users WHERE role = 'owner' ORDER BY created_at LIMIT 1)))")
      .run(hashToken(token), userId, userId);
  }

  private async setUserPassword(row: UserRow, next: string): Promise<void> {
    if (next.length < MIN_PASSWORD_LENGTH) {
      throw new Error(`The new password must have at least ${MIN_PASSWORD_LENGTH} characters`);
    }
    const verifier = await createVerifier(next);
    await this.db
      .prepare("UPDATE users SET salt = ?, hash = ?, default_password = NULL WHERE id = ?")
      .run(verifier.salt, verifier.hash, row.id);
    if (row.role === "owner") {
      this.ownerDefaultPassword = undefined;
      // The seed files only held the original default; drop them so they can never revive it.
      rmSync(this.seedPasswordPath, { force: true });
      rmSync(this.verifierPath, { force: true });
    }
  }

  /**
   * Signs a user in. A missing username means the owner account, so clients written for
   * the old password-only sign-in keep working.
   */
  async login(username: string | undefined, password: string, now = Date.now()): Promise<LoginResult> {
    const name = normalizeUsername(username) || OWNER_USERNAME;
    if (name.length > MAX_USERNAME_INPUT) return { ok: false };
    const throttle = await this.throttle(name);
    if (throttle.locked_until > now) {
      return { ok: false, retryAfterSeconds: Math.ceil((throttle.locked_until - now) / 1000) };
    }

    const row = await this.userByUsername(name);
    // An unknown or disabled account still pays the scrypt cost, so the timing does not
    // say whether the username exists.
    const salt = row ? Buffer.from(row.salt, "base64") : Buffer.alloc(16, 7);
    const actual = await scrypt(password, salt, SCRYPT);
    const matches =
      row !== undefined && row.disabled === 0 && timingSafeEqual(actual, Buffer.from(row.hash, "base64"));
    if (!matches) {
      await this.recordFailure(name, now);
      return { ok: false };
    }

    // Only a lock that has actually passed is forgiven. Clearing it on every success lets a
    // guesser who gets one right reset the lockout and carry on brute-forcing.
    if (throttle.locked_until > 0 && throttle.locked_until <= now) {
      await this.db.prepare("DELETE FROM login_throttles WHERE username = ?").run(name);
    }
    await this.db.prepare("DELETE FROM auth_sessions WHERE expires_at <= ?").run(now);
    const token = randomBytes(32).toString("base64url");
    const expiresAt = now + SESSION_LIFETIME_MS;
    await this.db
      .prepare(
        "INSERT INTO auth_sessions (token_hash, csrf_token, created_at, expires_at, user_id) VALUES (?, ?, ?, ?, ?)",
      )
      .run(hashToken(token), randomBytes(32).toString("base64url"), now, expiresAt, row.id);
    return { ok: true, token, expiresAt };
  }

  async session(token: string | undefined, now = Date.now()): Promise<AuthSession | undefined> {
    if (!token) return undefined;
    const row = (await this.db
      .prepare(
        `SELECT s.csrf_token, s.selected_profile, s.user_id AS session_user_id, u.* FROM auth_sessions s
         LEFT JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = ? AND s.expires_at > ?`,
      )
      .get(hashToken(token), now)) as
      | (UserRow & { csrf_token: string; selected_profile: string | null; session_user_id: string | null })
      | undefined;
    if (!row) return undefined;
    // A session whose account is gone or disabled is no session. It must never fall through
    // to the owner below.
    if (row.session_user_id !== null && (!row.id || row.disabled !== 0)) return undefined;
    // Sessions from before user accounts existed carry no user and belong to the owner.
    const userRow = row.id ? row : ((await this.ownerRow()) as UserRow);
    return {
      csrfToken: row.csrf_token,
      user: toSessionUser(userRow),
      ...(row.selected_profile ? { selectedProfile: row.selected_profile } : {}),
    };
  }

  /** Remembers which profile this session last selected, so each user stays in their own. */
  async setSessionProfile(token: string, profileId: string): Promise<void> {
    await this.db
      .prepare("UPDATE auth_sessions SET selected_profile = ? WHERE token_hash = ?")
      .run(profileId, hashToken(token));
  }

  async logout(token: string): Promise<void> {
    await this.db.prepare("DELETE FROM auth_sessions WHERE token_hash = ?").run(hashToken(token));
  }

  // --- Owner-only user administration ---

  async listUsers(): Promise<UserSummary[]> {
    const rows = (await this.db.prepare("SELECT * FROM users ORDER BY created_at").all()) as UserRow[];
    return rows.map(toSummary);
  }

  async createUser(input: {
    username?: unknown;
    displayName?: unknown;
    password?: unknown;
    profiles?: unknown;
    email?: unknown;
  }): Promise<UserSummary> {
    const username = normalizeUsername(input.username);
    if (!USERNAME_PATTERN.test(username)) {
      throw new Error("Usernames are 2–32 letters, numbers, dots, dashes or underscores.");
    }
    if (await this.userByUsername(username)) throw new Error("That username is already taken.");
    const email = normalizeEmail(input.email);
    if (email && (await this.userByEmail(email))) throw new Error("That email is already used by another account.");
    const displayName =
      typeof input.displayName === "string" && input.displayName.trim() ? input.displayName.trim().slice(0, 60) : username;
    if (typeof input.password !== "string" || input.password.length < MIN_PASSWORD_LENGTH) {
      throw new Error(`The password must have at least ${MIN_PASSWORD_LENGTH} characters`);
    }
    const profiles = cleanProfiles(input.profiles);
    const verifier = await createVerifier(input.password);
    const row: UserRow = {
      id: randomUUID(),
      username,
      display_name: displayName,
      role: "member",
      salt: verifier.salt,
      hash: verifier.hash,
      profiles: JSON.stringify(profiles),
      disabled: 0,
      default_password: null,
      created_at: Date.now(),
      email,
    };
    await this.db.transaction(async () => {
      await this.db
        .prepare(
          `INSERT INTO users (id, username, display_name, role, salt, hash, profiles, disabled, default_password, created_at, email)
           VALUES (?, ?, ?, 'member', ?, ?, ?, 0, NULL, ?, ?)`,
        )
        .run(row.id, row.username, row.display_name, row.salt, row.hash, row.profiles, row.created_at, email);
      await this.syncUserProfiles(row.id, profiles, row.created_at);
    });
    return toSummary(row);
  }

  async updateUser(
    id: string,
    input: { displayName?: unknown; profiles?: unknown; servers?: unknown; disabled?: unknown; email?: unknown },
  ): Promise<UserSummary> {
    const row = (await this.db.prepare("SELECT * FROM users WHERE id = ?").get(id)) as UserRow | undefined;
    if (!row) throw new Error("That account no longer exists.");
    if (row.role === "owner" && input.disabled === true) {
      throw new Error("The owner account cannot be disabled.");
    }
    const displayName =
      typeof input.displayName === "string" && input.displayName.trim()
        ? input.displayName.trim().slice(0, 60)
        : row.display_name;
    const profiles = input.profiles === undefined ? (JSON.parse(row.profiles) as string[]) : cleanProfiles(input.profiles);
    const servers = input.servers === undefined ? parseServers(row.allowed_servers) : cleanServers(input.servers);
    const disabled = typeof input.disabled === "boolean" ? (input.disabled ? 1 : 0) : row.disabled;
    // An omitted email leaves the stored one alone; an empty one clears it.
    const email = input.email === undefined ? (row.email ?? null) : normalizeEmail(input.email);
    if (email && email !== (row.email ?? null) && (await this.userByEmail(email))) {
      throw new Error("That email is already used by another account.");
    }
    await this.db.transaction(async () => {
      await this.db
        .prepare("UPDATE users SET display_name = ?, profiles = ?, allowed_servers = ?, disabled = ?, email = ? WHERE id = ?")
        .run(displayName, JSON.stringify(profiles), JSON.stringify(servers), disabled, email, id);
      if (input.profiles !== undefined) await this.syncUserProfiles(id, profiles, Date.now());
      if (disabled) {
        // A disabled account's live sessions end with the change.
        await this.db.prepare("DELETE FROM auth_sessions WHERE user_id = ?").run(id);
      }
    });
    return toSummary({ ...row, display_name: displayName, profiles: JSON.stringify(profiles), allowed_servers: JSON.stringify(servers), disabled, email });
  }

  async allowedServersForUser(username: string): Promise<string[]> {
    const row = (await this.db.prepare("SELECT allowed_servers FROM users WHERE username = ?").get(username)) as { allowed_servers?: string | null } | undefined;
    return parseServers(row?.allowed_servers);
  }

  async resetUserPassword(id: string, next: unknown): Promise<void> {
    const row = (await this.db.prepare("SELECT * FROM users WHERE id = ?").get(id)) as UserRow | undefined;
    if (!row) throw new Error("That account no longer exists.");
    if (typeof next !== "string") throw new Error("Enter a new password.");
    await this.db.transaction(async () => {
      await this.setUserPassword(row, next);
      // An administrative reset revokes every existing session for the account. Legacy
      // owner sessions have no user_id, but session() still resolves them to the owner.
      await this.db.prepare(
        row.role === "owner"
          ? "DELETE FROM auth_sessions WHERE user_id = ? OR user_id IS NULL"
          : "DELETE FROM auth_sessions WHERE user_id = ?",
      ).run(row.id);
      await this.db.prepare("DELETE FROM login_throttles WHERE username = ?").run(row.username);
    });
  }

  async deleteUser(id: string): Promise<void> {
    const row = (await this.db.prepare("SELECT * FROM users WHERE id = ?").get(id)) as UserRow | undefined;
    if (!row) throw new Error("That account no longer exists.");
    if (row.role === "owner") throw new Error("The owner account cannot be deleted.");
    await this.db.transaction(async () => {
      await this.db.prepare("DELETE FROM users WHERE id = ?").run(id);
      await this.db.prepare("DELETE FROM auth_sessions WHERE user_id = ?").run(id);
    });
  }

  /**
   * A token for a tab that is not signed in yet, so sign-in itself can be CSRF-checked.
   * One at a time: an old page simply picks up the current one on its next load.
   */
  issuePendingCsrf(now = Date.now()): string {
    this.pendingCsrf ??= { token: randomBytes(32).toString("base64url"), expiresAt: 0 };
    this.pendingCsrf.expiresAt = now + PENDING_CSRF_LIFETIME_MS;
    return this.pendingCsrf.token;
  }

  checkPendingCsrf(token: string | undefined, now = Date.now()): boolean {
    if (!this.pendingCsrf || this.pendingCsrf.expiresAt <= now) return false;
    return token !== undefined && safeEqual(token, this.pendingCsrf.token);
  }

  /** A pre-sign-in token is good for one attempt, so guesses need a fresh page load. */
  consumePendingCsrf(): void {
    this.pendingCsrf = undefined;
  }

  private async throttle(username: string) {
    return ((await this.db
      .prepare("SELECT failures, locked_until FROM login_throttles WHERE username = ?")
      .get(username)) ?? { failures: 0, locked_until: 0 }) as { failures: number; locked_until: number };
  }

  private async userByEmail(email: string): Promise<UserRow | undefined> {
    return (await this.db.prepare("SELECT * FROM users WHERE lower(email) = ?").get(email)) as UserRow | undefined;
  }

  /**
   * Mirrors the allowed-profiles list into the normalized user_profiles table so the
   * foreign-keyed relation always matches users.profiles. The JSON column stays the
   * read source, which keeps older builds working against the same database.
   */
  private async syncUserProfiles(userId: string, profiles: string[], now: number): Promise<void> {
    await this.db.prepare("DELETE FROM user_profiles WHERE user_id = ?").run(userId);
    for (const profileId of profiles) {
      // A grant for a profile that is no longer in the profiles table is dropped, not
      // inserted: the junction mirrors what exists, so one stale id can neither break
      // user creation nor stop the server from booting on reconcile.
      await this.db
        .prepare("INSERT INTO user_profiles (user_id, profile_id, created_at) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM profiles WHERE id = ?)")
        .run(userId, profileId, now, profileId);
    }
  }

  /**
   * Re-pairs the junction table with users.profiles after startup. The migration
   * backfills once; this catches drift from any write path that predates it.
   */
  async reconcileUserProfiles(): Promise<void> {
    const rows = (await this.db.prepare("SELECT id, profiles, created_at FROM users").all()) as {
      id: string;
      profiles: string;
      created_at: number;
    }[];
    for (const row of rows) {
      let profiles: string[];
      try {
        profiles = cleanProfiles(JSON.parse(row.profiles));
      } catch {
        continue;
      }
      await this.syncUserProfiles(row.id, profiles, Number(row.created_at));
    }
  }

  /** Increments in SQL so simultaneous guesses cannot overwrite one another's count. */
  private async recordFailure(username: string, now: number): Promise<void> {
    // Guesses at made-up names must not grow this table forever.
    await this.db.prepare("DELETE FROM login_throttles WHERE locked_until < ?").run(now - THROTTLE_KEPT_MS);
    await this.db
      .prepare(
        `INSERT INTO login_throttles (username, failures, locked_until) VALUES (@username, 1, @now)
         ON CONFLICT (username) DO UPDATE SET
           failures = login_throttles.failures + 1,
           locked_until = @now + CASE
             WHEN login_throttles.failures < ${FREE_FAILURES} THEN 0
             ELSE LEAST(1000 * power(2, LEAST(login_throttles.failures + 1 - ${FREE_FAILURES}, 60)), ${MAX_LOCK_MS})::BIGINT
           END`,
      )
      .run({ username, now });
  }
}

function cleanProfiles(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((item): item is string => typeof item === "string" && item.length <= 64))];
}

export function safeEqual(a: string, b: string): boolean {
  const left = createHash("sha256").update(a).digest();
  const right = createHash("sha256").update(b).digest();
  return timingSafeEqual(left, right);
}
