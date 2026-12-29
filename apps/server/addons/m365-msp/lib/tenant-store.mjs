import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const VALID_AUTH_METHODS = new Set(["app_client_credentials", "gdap_delegated"]);

export class PluginError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = "PluginError";
    this.code = code;
    this.details = details;
  }
}

export function normalizeAliases(input) {
  const rawList = Array.isArray(input)
    ? input
    : typeof input === "string"
      ? input.split(",")
      : [];
  const seen = new Set();
  const out = [];
  for (const item of rawList) {
    const clean = String(item || "").trim().slice(0, 60);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 20) break;
  }
  return out;
}

export function normalizeVerifiedDomains(input) {
  if (!Array.isArray(input)) return [];
  const seen = new Set();
  const out = [];
  for (const entry of input) {
    const name = (typeof entry === "string" ? entry : entry?.name || "").trim().toLowerCase();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push({
      name,
      isDefault: typeof entry === "object" && entry !== null ? Boolean(entry.isDefault) : false,
      isInitial: typeof entry === "object" && entry !== null ? Boolean(entry.isInitial) : false,
    });
  }
  return out;
}

export class TenantStore {
  constructor(dataDir, vault) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.filePath = join(dataDir, "tenants.json");
    this.vault = vault;
  }

  #load() {
    if (!existsSync(this.filePath)) return [];
    const parsed = JSON.parse(readFileSync(this.filePath, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  }

  #save(records) {
    const tmp = `${this.filePath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
    writeFileSync(tmp, JSON.stringify(records, null, 2), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.filePath);
  }

  #decorate(record) {
    const lastVerifiedResult =
      record.lastVerifiedResult ?? (record.lastVerifiedAt ? "verified" : null);
    return {
      ...record,
      aliases: normalizeAliases(record.aliases),
      verifiedDomains: normalizeVerifiedDomains(record.verifiedDomains),
      lastVerifiedResult,
      lastVerifiedError: record.lastVerifiedError ?? null,
      lastUserCount: typeof record.lastUserCount === "number" ? record.lastUserCount : null,
      lastUserCountAt: record.lastUserCountAt ?? null,
      hasGdapRefreshToken: this.vault.has(`gdap.refresh.${record.tenantId}`),
    };
  }

  list() {
    return this.#load()
      .map((t) => this.#decorate(t))
      .sort((a, b) => a.displayName.localeCompare(b.displayName));
  }

  add({ displayName, tenantId, primaryDomain, aliases = [], authMethod = "app_client_credentials", gdapRefreshToken }) {
    const cleanName = String(displayName || "").trim();
    const cleanTenantId = String(tenantId || "").trim().toLowerCase();
    const cleanDomain = String(primaryDomain || "").trim().toLowerCase();
    const cleanAliases = normalizeAliases(aliases);

    if (!cleanName || cleanName.length > 80) {
      throw new PluginError("INVALID_INPUT", "Provide a tenant display name between 1 and 80 characters.");
    }
    if (!GUID_RE.test(cleanTenantId)) {
      throw new PluginError("INVALID_INPUT", "Tenant ID must be a valid Microsoft Entra GUID (xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx).");
    }
    if (!DOMAIN_RE.test(cleanDomain)) {
      throw new PluginError("INVALID_INPUT", "Primary domain must be a valid domain name (for example, contoso.com).");
    }
    if (!VALID_AUTH_METHODS.has(authMethod)) {
      throw new PluginError("INVALID_INPUT", "Auth method must be 'app_client_credentials' or 'gdap_delegated'.");
    }

    const records = this.#load();
    if (records.some((r) => r.tenantId === cleanTenantId)) {
      throw new PluginError("CONFLICT", `A tenant with ID ${cleanTenantId} is already registered.`);
    }
    if (records.some((r) => r.displayName.toLowerCase() === cleanName.toLowerCase())) {
      throw new PluginError("CONFLICT", `A tenant named "${cleanName}" is already registered.`);
    }

    const now = new Date().toISOString();
    const record = {
      displayName: cleanName,
      aliases: cleanAliases,
      tenantId: cleanTenantId,
      primaryDomain: cleanDomain,
      verifiedDomains: [],
      authMethod,
      status: "active",
      lastVerifiedAt: null,
      lastVerifiedResult: null,
      lastVerifiedError: null,
      lastUserCount: null,
      lastUserCountAt: null,
      verifiedDomain: null,
      verifiedDisplayName: null,
      createdAt: now,
      updatedAt: now,
    };

    if (authMethod === "gdap_delegated" && typeof gdapRefreshToken === "string" && gdapRefreshToken.trim()) {
      this.vault.set(`gdap.refresh.${cleanTenantId}`, gdapRefreshToken.trim());
    }

    records.push(record);
    this.#save(records);
    return this.#decorate(record);
  }

  /**
   * Strict single-tenant resolver.
   * - No default tenant.
   * - Rejects empty, wildcard, comma/multi-tenant inputs.
   * - Matches display name, any alias, primary domain, or tenant ID (case-insensitive).
   * - Rejects ambiguous matches.
   */
  resolveSingle(selector, { allowDisabled = false } = {}) {
    if (Array.isArray(selector)) {
      throw new PluginError(
        "MULTI_TENANT_FORBIDDEN",
        "Only one tenant may be selected per command. Multi-tenant actions are not allowed.",
      );
    }
    const raw = typeof selector === "string" ? selector.trim() : "";
    if (!raw) {
      throw new PluginError(
        "TENANT_REQUIRED",
        "No tenant was selected. Specify exactly one tenant by display name, alias, primary domain, or tenant ID.",
      );
    }
    if (/[*,;|\n]/.test(raw) || /\b(all|every)\b/i.test(raw)) {
      throw new PluginError(
        "MULTI_TENANT_FORBIDDEN",
        "Wildcards or multiple tenants are not allowed. Select exactly one registered tenant.",
      );
    }

    const needle = raw.toLowerCase();
    const records = this.#load();
    const matches = records.filter((r) => {
      if (r.tenantId.toLowerCase() === needle) return true;
      if (r.primaryDomain.toLowerCase() === needle) return true;
      if (r.displayName.toLowerCase() === needle) return true;
      const aliases = normalizeAliases(r.aliases);
      return aliases.some((a) => a.toLowerCase() === needle);
    });

    if (matches.length === 0) {
      throw new PluginError(
        "TENANT_NOT_FOUND",
        `Tenant "${raw}" is not registered. Run m365_tenant_list to see available tenants.`,
      );
    }
    if (matches.length > 1) {
      throw new PluginError(
        "TENANT_AMBIGUOUS",
        `Multiple registered tenants matched "${raw}". Specify the exact tenant ID or display name.`,
      );
    }

    const tenant = matches[0];
    if (!allowDisabled && tenant.status !== "active") {
      throw new PluginError(
        "TENANT_DISABLED",
        `Tenant "${tenant.displayName}" (${tenant.primaryDomain}) is currently disabled. Enable it before running actions.`,
      );
    }
    return this.#decorate(tenant);
  }

  rename(selector, newDisplayName) {
    const cleanName = String(newDisplayName || "").trim();
    if (!cleanName || cleanName.length > 80) {
      throw new PluginError("INVALID_INPUT", "Provide a new display name between 1 and 80 characters.");
    }
    const target = this.resolveSingle(selector, { allowDisabled: true });
    const records = this.#load();
    if (
      records.some(
        (r) => r.tenantId !== target.tenantId && r.displayName.toLowerCase() === cleanName.toLowerCase(),
      )
    ) {
      throw new PluginError("CONFLICT", `Another tenant is already named "${cleanName}".`);
    }
    const idx = records.findIndex((r) => r.tenantId === target.tenantId);
    records[idx] = { ...records[idx], displayName: cleanName, updatedAt: new Date().toISOString() };
    this.#save(records);
    return this.#decorate(records[idx]);
  }

  setAliases(selector, aliases) {
    const cleanAliases = normalizeAliases(aliases);
    const target = this.resolveSingle(selector, { allowDisabled: true });
    const records = this.#load();
    const idx = records.findIndex((r) => r.tenantId === target.tenantId);
    records[idx] = { ...records[idx], aliases: cleanAliases, updatedAt: new Date().toISOString() };
    this.#save(records);
    return this.#decorate(records[idx]);
  }

  setPrimaryDomain(selector, domain) {
    const cleanDomain = String(domain || "").trim().toLowerCase();
    if (!DOMAIN_RE.test(cleanDomain)) {
      throw new PluginError("INVALID_INPUT", "Primary domain must be a valid domain name (for example, contoso.com).");
    }
    const target = this.resolveSingle(selector, { allowDisabled: true });
    const verifiedNames = (target.verifiedDomains || []).map((d) => d.name.toLowerCase());
    if (verifiedNames.length > 0 && !verifiedNames.includes(cleanDomain)) {
      throw new PluginError(
        "INVALID_INPUT",
        `"${cleanDomain}" is not in ${target.displayName}'s verified domains (${verifiedNames.join(", ")}). Run Verify tenant first.`,
      );
    }
    const records = this.#load();
    const idx = records.findIndex((r) => r.tenantId === target.tenantId);
    records[idx] = {
      ...records[idx],
      primaryDomain: cleanDomain,
      updatedAt: new Date().toISOString(),
    };
    this.#save(records);
    return this.#decorate(records[idx]);
  }

  setStatus(selector, status) {
    if (status !== "active" && status !== "disabled") {
      throw new PluginError("INVALID_INPUT", "Status must be 'active' or 'disabled'.");
    }
    const target = this.resolveSingle(selector, { allowDisabled: true });
    const records = this.#load();
    const idx = records.findIndex((r) => r.tenantId === target.tenantId);
    records[idx] = { ...records[idx], status, updatedAt: new Date().toISOString() };
    this.#save(records);
    return this.#decorate(records[idx]);
  }

  remove(selector) {
    const target = this.resolveSingle(selector, { allowDisabled: true });
    const records = this.#load().filter((r) => r.tenantId !== target.tenantId);
    this.#save(records);
    this.vault.delete(`gdap.refresh.${target.tenantId}`);
    return target;
  }

  markVerified(tenantId, { verifiedDomain, verifiedDisplayName, verifiedDomains = undefined }) {
    const records = this.#load();
    const idx = records.findIndex((r) => r.tenantId === tenantId);
    if (idx < 0) {
      throw new PluginError("TENANT_NOT_FOUND", `Tenant ${tenantId} is no longer registered.`);
    }
    const now = new Date().toISOString();
    records[idx] = {
      ...records[idx],
      lastVerifiedAt: now,
      lastVerifiedResult: "verified",
      lastVerifiedError: null,
      verifiedDomain: verifiedDomain.toLowerCase(),
      verifiedDisplayName,
      ...(verifiedDomains !== undefined
        ? { verifiedDomains: normalizeVerifiedDomains(verifiedDomains) }
        : {}),
      updatedAt: now,
    };
    this.#save(records);
    return this.#decorate(records[idx]);
  }

  markVerificationFailed(tenantId, reason) {
    const records = this.#load();
    const idx = records.findIndex((r) => r.tenantId === tenantId);
    if (idx < 0) return null;
    const now = new Date().toISOString();
    records[idx] = {
      ...records[idx],
      lastVerifiedAt: now,
      lastVerifiedResult: "failed",
      lastVerifiedError: String(reason || "Verification failed.").slice(0, 300),
      updatedAt: now,
    };
    this.#save(records);
    return this.#decorate(records[idx]);
  }

  recordUserCount(tenantId, count) {
    const records = this.#load();
    const idx = records.findIndex((r) => r.tenantId === tenantId);
    if (idx < 0) return null;
    const now = new Date().toISOString();
    records[idx] = {
      ...records[idx],
      lastUserCount: Math.max(0, Number(count) || 0),
      lastUserCountAt: now,
      updatedAt: now,
    };
    this.#save(records);
    return this.#decorate(records[idx]);
  }
}
