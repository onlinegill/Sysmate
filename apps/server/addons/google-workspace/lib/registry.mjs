// Clean-room multi-tenant registry + AES-256-GCM vault for Sysmate's Google Workspace add-on (Apache-2.0).
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const norm = (s) => String(s ?? "").trim().toLowerCase();

export class GwsTenantStore {
  constructor({ dataDir, masterKeyHex } = {}) {
    this.dataDir = dataDir || join(homedir(), ".sysmate-gws-msp");
    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    this.tenantsPath = join(this.dataDir, "tenants.json");
    this.vaultPath = join(this.dataDir, "vault.enc.json");
    this.keyPath = join(this.dataDir, "master.key");
    this.key = this._loadKey(masterKeyHex);
  }

  _loadKey(masterKeyHex) {
    if (masterKeyHex && /^[0-9a-fA-F]{64}$/.test(masterKeyHex.trim())) {
      return Buffer.from(masterKeyHex.trim(), "hex");
    }
    if (existsSync(this.keyPath)) {
      return Buffer.from(readFileSync(this.keyPath, "utf8").trim(), "hex");
    }
    const key = randomBytes(32);
    writeFileSync(this.keyPath, key.toString("hex"), { mode: 0o600 });
    try { chmodSync(this.keyPath, 0o600); } catch {}
    return key;
  }

  _readTenants() {
    if (!existsSync(this.tenantsPath)) return [];
    try {
      const parsed = JSON.parse(readFileSync(this.tenantsPath, "utf8"));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  _writeTenants(rows) {
    writeFileSync(this.tenantsPath, JSON.stringify(rows, null, 2), { mode: 0o600 });
    try { chmodSync(this.tenantsPath, 0o600); } catch {}
  }

  _encrypt(obj) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const plaintext = Buffer.from(JSON.stringify(obj), "utf8");
    const enc = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return { iv: iv.toString("base64"), tag: tag.toString("base64"), data: enc.toString("base64") };
  }

  _decrypt(blob) {
    const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(blob.iv, "base64"));
    decipher.setAuthTag(Buffer.from(blob.tag, "base64"));
    return JSON.parse(Buffer.concat([decipher.update(Buffer.from(blob.data, "base64")), decipher.final()]).toString("utf8"));
  }

  _readVault() {
    if (!existsSync(this.vaultPath)) return {};
    try {
      return JSON.parse(readFileSync(this.vaultPath, "utf8")) || {};
    } catch {
      return {};
    }
  }

  _writeVault(map) {
    writeFileSync(this.vaultPath, JSON.stringify(map, null, 2), { mode: 0o600 });
    try { chmodSync(this.vaultPath, 0o600); } catch {}
  }

  list() {
    const vault = this._readVault();
    return this._readTenants().map((t) => ({
      ...t,
      hasCredentials: Boolean(vault[t.id]),
    }));
  }

  add({ displayName, primaryDomain, customerId = "my_customer", aliases = [], accessToken, clientId, clientSecret, refreshToken }) {
    const name = String(displayName ?? "").trim();
    const domain = norm(primaryDomain);
    if (!name) throw new Error("displayName is required.");
    if (!domain) throw new Error("primaryDomain is required.");
    if (!accessToken && !(clientId && clientSecret && refreshToken)) {
      throw new Error("Provide either accessToken OR clientId + clientSecret + refreshToken.");
    }
    const rows = this._readTenants();
    if (rows.some((r) => norm(r.primaryDomain) === domain)) {
      throw new Error(`A Google Workspace tenant with primary domain "${domain}" already exists.`);
    }
    const cleanAliases = [...new Set((Array.isArray(aliases) ? aliases : []).map((a) => String(a).trim()).filter(Boolean))];
    const tenant = {
      id: randomUUID(),
      displayName: name,
      primaryDomain: domain,
      customerId: String(customerId || "my_customer").trim(),
      aliases: cleanAliases,
      enabled: true,
      createdAt: new Date().toISOString(),
    };
    rows.push(tenant);
    this._writeTenants(rows);

    const vault = this._readVault();
    vault[tenant.id] = this._encrypt({
      accessToken: accessToken ? String(accessToken).trim() : "",
      clientId: clientId ? String(clientId).trim() : "",
      clientSecret: clientSecret ? String(clientSecret).trim() : "",
      refreshToken: refreshToken ? String(refreshToken).trim() : "",
    });
    this._writeVault(vault);
    return { ...tenant, hasCredentials: true };
  }

  remove(tenantRef) {
    const tenant = this.resolve(tenantRef);
    const rows = this._readTenants().filter((r) => r.id !== tenant.id);
    this._writeTenants(rows);
    const vault = this._readVault();
    delete vault[tenant.id];
    this._writeVault(vault);
    return { removed: true, id: tenant.id, displayName: tenant.displayName, primaryDomain: tenant.primaryDomain };
  }

  resolve(tenantRef) {
    const q = norm(tenantRef);
    const rows = this._readTenants().filter((r) => r.enabled !== false);
    if (!q) {
      throw new Error(
        rows.length
          ? `Specify which Google Workspace tenant to use (${rows.map((r) => r.displayName).join(", ")}).`
          : "No Google Workspace tenants registered yet. Use gws_tenant_add or configure legacy GWS_* credentials.",
      );
    }
    const exact = rows.filter(
      (r) =>
        norm(r.id) === q ||
        norm(r.primaryDomain) === q ||
        norm(r.displayName) === q ||
        (Array.isArray(r.aliases) && r.aliases.some((a) => norm(a) === q)),
    );
    if (exact.length === 1) return exact[0];
    const partial = rows.filter(
      (r) =>
        norm(r.displayName).includes(q) ||
        norm(r.primaryDomain).includes(q) ||
        (Array.isArray(r.aliases) && r.aliases.some((a) => norm(a).includes(q))),
    );
    if (partial.length === 1) return partial[0];
    if (partial.length > 1) {
      throw new Error(`Ambiguous tenant "${tenantRef}". Matches: ${partial.map((r) => `${r.displayName} (${r.primaryDomain})`).join(", ")}.`);
    }
    throw new Error(`Unknown Google Workspace tenant "${tenantRef}". Known: ${rows.map((r) => r.displayName).join(", ") || "none"}.`);
  }

  credentials(tenantId) {
    const vault = this._readVault();
    const blob = vault[tenantId];
    if (!blob) throw new Error(`No credentials stored for Google Workspace tenant ${tenantId}.`);
    return this._decrypt(blob);
  }
}
