import { createHmac, randomUUID } from "node:crypto";
import { PERSONAL_PROFILE, type SavedLogin } from "@sysmate/contracts";
import { UserError } from "./errors.js";
import type { SecretStore } from "./secrets.js";

const LOGINS = "logins";
/** Home keeps the original key so existing logins survive; every other profile gets its own. */
export const loginsKey = (profileId: string): string =>
  profileId === PERSONAL_PROFILE ? LOGINS : `${LOGINS}:${profileId}`;

type TotpAlgorithm = "sha1" | "sha256" | "sha512";
export type TotpConfig = { secret: string; digits: number; period: number; algorithm: TotpAlgorithm };
type Stored = SavedLogin & { password: string; totp?: TotpConfig };

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

const decodeBase32 = (input: string): Buffer => {
  const clean = input.toUpperCase().replace(/[\s=-]/g, "");
  if (!clean || /[^A-Z2-7]/.test(clean)) {
    throw new UserError("invalid_params", "Enter a valid Base32 2FA secret or otpauth:// URI.");
  }
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >>> bits) & 0xff);
    }
  }
  if (out.length === 0) {
    throw new UserError("invalid_params", "Enter a valid Base32 2FA secret or otpauth:// URI.");
  }
  return Buffer.from(out);
};

export const parseTotpInput = (raw: string): TotpConfig => {
  const trimmed = raw.trim();
  if (trimmed.toLowerCase().startsWith("otpauth://")) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      throw new UserError("invalid_params", "Invalid otpauth:// URI.");
    }
    if (url.hostname.toLowerCase() !== "totp") {
      throw new UserError("invalid_params", "Only TOTP (otpauth://totp/...) 2FA URIs are supported.");
    }
    const secretParam = url.searchParams.get("secret") ?? "";
    decodeBase32(secretParam);
    const digitsRaw = Number(url.searchParams.get("digits") ?? "6");
    const periodRaw = Number(url.searchParams.get("period") ?? "30");
    const algRaw = (url.searchParams.get("algorithm") ?? "SHA1").toLowerCase();
    const algorithm: TotpAlgorithm = algRaw === "sha256" || algRaw === "sha512" ? algRaw : "sha1";
    const digits = digitsRaw === 8 ? 8 : 6;
    const period = Number.isFinite(periodRaw) && periodRaw >= 10 && periodRaw <= 120 ? Math.floor(periodRaw) : 30;
    return { secret: secretParam.toUpperCase().replace(/[\s=-]/g, ""), digits, period, algorithm };
  }
  decodeBase32(trimmed);
  return { secret: trimmed.toUpperCase().replace(/[\s=-]/g, ""), digits: 6, period: 30, algorithm: "sha1" };
};

export const generateTotp = (totp: TotpConfig, nowMs = Date.now()): { code: string; remainingSeconds: number } => {
  const epochSec = Math.floor(nowMs / 1000);
  const counter = Math.floor(epochSec / totp.period);
  const remainingSeconds = totp.period - (epochSec % totp.period);
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const hmac = createHmac(totp.algorithm, decodeBase32(totp.secret)).update(buf).digest();
  const offset = hmac[hmac.length - 1]! & 0x0f;
  const binary =
    ((hmac[offset]! & 0x7f) << 24) |
    ((hmac[offset + 1]! & 0xff) << 16) |
    ((hmac[offset + 2]! & 0xff) << 8) |
    (hmac[offset + 3]! & 0xff);
  const code = String(binary % 10 ** totp.digits).padStart(totp.digits, "0");
  return { code, remainingSeconds };
};

/**
 * Canonicalizes URL spelling without changing the site. In particular, `www.example.com`
 * and `example.com` are different origins: a saved login is filled only on the exact
 * scheme, host and port it was saved for.
 */
const normalizeOrigin = (origin: string): string => {
  try {
    return new URL(origin).origin;
  } catch {
    return origin;
  }
};

/** Saved website logins, kept apart per profile. A password is written here and read only to fill its exact site. */
export class Vault {
  constructor(private readonly secrets: SecretStore) {}

  private all(profileId: string): Stored[] {
    return JSON.parse(this.secrets.get(loginsKey(profileId)) ?? "[]") as Stored[];
  }

  list(profileId: string): SavedLogin[] {
    return this.all(profileId).map(({ id, origin, username, totp }) => ({
      id,
      origin,
      username,
      ...(totp ? { hasTotp: true } : {}),
    }));
  }

  save(profileId: string, input: Record<string, unknown>): SavedLogin[] {
    const { id, site, username, password, totp, clearTotp } = input;
    let origin: string;
    try {
      const url = new URL(typeof site === "string" && !/^https?:/i.test(site) ? `https://${site}` : String(site));
      if (url.protocol !== "https:") throw new Error("plain");
      origin = url.origin;
    } catch {
      throw new UserError("invalid_params", "Enter the site's https address.");
    }
    if (typeof username !== "string" || !username || username.length > 254) throw new UserError("invalid_params", "Enter a username.");
    const logins = this.all(profileId);
    const current = logins.find((login) => login.id === id);
    const secret = typeof password === "string" && password ? password : current?.password;
    if (!secret || secret.length > 1024) throw new UserError("invalid_params", "Enter a password.");
    let nextTotp: TotpConfig | undefined = current?.totp;
    if (clearTotp === true) {
      nextTotp = undefined;
    } else if (typeof totp === "string" && totp.trim()) {
      nextTotp = parseTotpInput(totp);
    }
    const saved: Stored = {
      id: current?.id ?? randomUUID(),
      origin,
      username,
      password: secret,
      ...(nextTotp ? { totp: nextTotp } : {}),
    };
    this.secrets.set(loginsKey(profileId), JSON.stringify([...logins.filter((login) => login.id !== saved.id), saved]));
    return this.list(profileId);
  }

  delete(profileId: string, id: unknown): SavedLogin[] {
    this.secrets.set(loginsKey(profileId), JSON.stringify(this.all(profileId).filter((login) => login.id !== id)));
    return this.list(profileId);
  }

  /** The same site only: a look-alike or a subdomain gets nothing. */
  forOrigin(profileId: string, origin: string): Stored | undefined {
    const wanted = normalizeOrigin(origin);
    return this.all(profileId).find((login) => normalizeOrigin(login.origin) === wanted);
  }

  /** Generates the current 2FA TOTP code for a saved site without exposing the underlying secret. */
  totpForOrigin(profileId: string, origin: string): { username: string; code: string; remainingSeconds: number } | undefined {
    const login = this.forOrigin(profileId, origin);
    if (!login?.totp) return undefined;
    return { username: login.username, ...generateTotp(login.totp) };
  }
}
