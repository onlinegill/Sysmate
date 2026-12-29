import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * AES-256-GCM encrypted key-value store for per-tenant secrets (e.g., GDAP refresh tokens
 * or tenant-specific overrides). Files are written owner-only (0600) and values are never logged.
 */
export class EncryptedVault {
  constructor(dataDir, masterKeyHex) {
    this.dataDir = dataDir;
    this.vaultPath = join(dataDir, "secrets.enc");
    this.keyPath = join(dataDir, "vault.key");
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.key = this.#loadOrCreateKey(masterKeyHex);
  }

  #loadOrCreateKey(masterKeyHex) {
    if (typeof masterKeyHex === "string" && masterKeyHex.trim()) {
      const trimmed = masterKeyHex.trim();
      if (!/^[0-9a-fA-F]{64}$/.test(trimmed)) {
        throw new Error("M365_VAULT_MASTER_KEY must be a 64-character hex string (32 bytes).");
      }
      return Buffer.from(trimmed, "hex");
    }
    if (!existsSync(this.keyPath)) {
      const generated = randomBytes(32);
      const tmp = `${this.keyPath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
      writeFileSync(tmp, generated, { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, this.keyPath);
      return generated;
    }
    const existing = readFileSync(this.keyPath);
    if (existing.length !== 32) {
      throw new Error("Vault key file has invalid length; expected 32 bytes.");
    }
    return existing;
  }

  #readAll() {
    if (!existsSync(this.vaultPath)) return {};
    const raw = JSON.parse(readFileSync(this.vaultPath, "utf8"));
    const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(raw.iv, "base64"));
    decipher.setAuthTag(Buffer.from(raw.tag, "base64"));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(raw.data, "base64")),
      decipher.final(),
    ]);
    return JSON.parse(plain.toString("utf8"));
  }

  #writeAll(map) {
    mkdirSync(dirname(this.vaultPath), { recursive: true, mode: 0o700 });
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const data = Buffer.concat([cipher.update(JSON.stringify(map), "utf8"), cipher.final()]);
    const sealed = {
      v: 1,
      alg: "aes-256-gcm",
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: data.toString("base64"),
    };
    const tmp = `${this.vaultPath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
    writeFileSync(tmp, JSON.stringify(sealed), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.vaultPath);
  }

  set(name, secretValue) {
    if (!name || typeof secretValue !== "string") {
      throw new Error("Vault set requires a non-empty key name and string value.");
    }
    const all = this.#readAll();
    all[name] = secretValue;
    this.#writeAll(all);
  }

  get(name) {
    return this.#readAll()[name];
  }

  has(name) {
    return Object.prototype.hasOwnProperty.call(this.#readAll(), name);
  }

  delete(name) {
    const all = this.#readAll();
    if (Object.prototype.hasOwnProperty.call(all, name)) {
      delete all[name];
      this.#writeAll(all);
    }
  }

  listKeys() {
    return Object.keys(this.#readAll()).sort();
  }
}
