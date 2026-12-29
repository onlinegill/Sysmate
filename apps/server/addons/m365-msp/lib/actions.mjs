import { randomInt } from "node:crypto";
import { PluginError } from "./tenant-store.mjs";
import { redactValue } from "./redactor.mjs";

const USER_SELECT =
  "id,displayName,userPrincipalName,mail,accountEnabled,jobTitle,department,officeLocation,usageLocation,assignedLicenses,createdDateTime";

function generateTempPassword() {
  const upper = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const lower = "abcdefghijkmnopqrstuvwxyz";
  const digits = "23456789";
  const symbols = "!@#$%^&*";
  const all = upper + lower + digits + symbols;
  const pick = (pool) => pool[randomInt(pool.length)];
  const chars = [pick(upper), pick(lower), pick(digits), pick(symbols)];
  for (let i = 0; i < 12; i += 1) chars.push(pick(all));
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join("");
}

function escapeOData(str) {
  return String(str || "").replaceAll("'", "''");
}

function escapePowerShellSingleQuoted(str) {
  return String(str || "").replaceAll("'", "''");
}

function formatEnvelope({ ok, tenant, action, mode = "read", summary, data = null, error = null }) {
  return {
    ok,
    tenant: tenant
      ? {
          name: tenant.displayName,
          aliases: tenant.aliases || [],
          domain: tenant.primaryDomain,
          verifiedDomains: tenant.verifiedDomains || [],
          tenantId: tenant.tenantId,
        }
      : null,
    action,
    mode,
    summary,
    data: data ? redactValue(data) : null,
    error,
  };
}

export function buildConsentUrls({ tenantId, readClientId, writeClientId }) {
  const tid = encodeURIComponent(String(tenantId || "").trim());
  const host = "https://login.microsoftonline.com";
  const read = readClientId && String(readClientId).trim()
    ? `${host}/${tid}/adminconsent?client_id=${encodeURIComponent(String(readClientId).trim())}`
    : null;
  const write = writeClientId && String(writeClientId).trim()
    ? `${host}/${tid}/adminconsent?client_id=${encodeURIComponent(String(writeClientId).trim())}`
    : null;
  return { read, write };
}

export class M365Actions {
  constructor({ tenantStore, graphClient, approvalGate, auditLog, env = process.env, verificationMaxAgeMs = 60 * 60_000 }) {
    this.tenants = tenantStore;
    this.graph = graphClient;
    this.approvals = approvalGate;
    this.audit = auditLog;
    this.env = env;
    this.verificationMaxAgeMs = verificationMaxAgeMs;
  }

  /**
   * Page-only configuration status.
   * Returns non-secret client IDs (needed for admin consent URLs) and boolean flags
   * for secrets ONLY — secret values and tokens are never returned.
   */
  async getPageConfig() {
    const approvers = (this.env.M365_APPROVERS || "Admin,Approver")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    return formatEnvelope({
      ok: true,
      tenant: null,
      action: "page_config",
      mode: "read",
      summary: "Loaded non-secret global configuration status.",
      data: {
        readClientId: this.env.M365_READ_CLIENT_ID?.trim() || null,
        writeClientId: this.env.M365_WRITE_CLIENT_ID?.trim() || null,
        gdapClientId: this.env.M365_GDAP_CLIENT_ID?.trim() || null,
        hasReadSecret: Boolean(this.env.M365_READ_CLIENT_SECRET?.trim()),
        hasWriteSecret: Boolean(this.env.M365_WRITE_CLIENT_SECRET?.trim()),
        hasGdapSecret: Boolean(this.env.M365_GDAP_CLIENT_SECRET?.trim()),
        hasVaultMasterKey: Boolean(this.env.M365_VAULT_MASTER_KEY?.trim()),
        approvers,
      },
    });
  }

  async getConsentUrls(args) {
    const tenant = this.tenants.resolveSingle(args.tenant, { allowDisabled: true });
    const readClientId = this.env.M365_READ_CLIENT_ID?.trim() || null;
    const writeClientId = this.env.M365_WRITE_CLIENT_ID?.trim() || null;
    const urls = buildConsentUrls({ tenantId: tenant.tenantId, readClientId, writeClientId });
    return formatEnvelope({
      ok: true,
      tenant,
      action: "consent_urls",
      mode: "read",
      summary: `Generated admin consent URLs for ${tenant.displayName} (${tenant.primaryDomain}).`,
      data: {
        tenantId: tenant.tenantId,
        readClientId,
        writeClientId,
        readConsentUrl: urls.read,
        writeConsentUrl: urls.write,
      },
    });
  }

  // ---------------------------------------------------------------------------
  // Tenant Registry & Verification
  // ---------------------------------------------------------------------------

  async tenantList() {
    const list = this.tenants.list();
    return formatEnvelope({
      ok: true,
      tenant: null,
      action: "tenant_list",
      mode: "read",
      summary: `Found ${list.length} registered client tenant(s).`,
      data: { tenants: list },
    });
  }

  async tenantAdd(args) {
    const created = this.tenants.add(args);
    this.audit.record({
      requestedBy: args.requestedBy || "operator",
      approvedBy: args.approvedBy || null,
      tenantName: created.displayName,
      tenantId: created.tenantId,
      primaryDomain: created.primaryDomain,
      action: "tenant_add",
      mode: "write",
      target: created.tenantId,
      result: "success",
      summary: `Registered tenant ${created.displayName} (${created.primaryDomain}) using ${created.authMethod}.`,
    });
    return formatEnvelope({
      ok: true,
      tenant: created,
      action: "tenant_add",
      mode: "write",
      summary: `Registered tenant ${created.displayName} (${created.primaryDomain}). Run m365_verify_tenant before write actions.`,
      data: { tenant: created },
    });
  }

  async tenantRename(args) {
    const updated = this.tenants.rename(args.tenant, args.newDisplayName);
    this.audit.record({
      requestedBy: args.requestedBy || "operator",
      approvedBy: args.approvedBy || null,
      tenantName: updated.displayName,
      tenantId: updated.tenantId,
      primaryDomain: updated.primaryDomain,
      action: "tenant_rename",
      mode: "write",
      target: updated.tenantId,
      result: "success",
      summary: `Renamed tenant to ${updated.displayName} (${updated.primaryDomain}).`,
    });
    return formatEnvelope({
      ok: true,
      tenant: updated,
      action: "tenant_rename",
      mode: "write",
      summary: `Renamed tenant to ${updated.displayName} (${updated.primaryDomain}).`,
      data: { tenant: updated },
    });
  }

  async tenantSetAliases(args) {
    const updated = this.tenants.setAliases(args.tenant, args.aliases);
    this.audit.record({
      requestedBy: args.requestedBy || "operator",
      approvedBy: args.approvedBy || null,
      tenantName: updated.displayName,
      tenantId: updated.tenantId,
      primaryDomain: updated.primaryDomain,
      action: "tenant_set_aliases",
      mode: "write",
      target: updated.tenantId,
      result: "success",
      summary: `Updated aliases for ${updated.displayName}: ${updated.aliases.length ? updated.aliases.join(", ") : "(none)"}.`,
    });
    return formatEnvelope({
      ok: true,
      tenant: updated,
      action: "tenant_set_aliases",
      mode: "write",
      summary: `Updated aliases for ${updated.displayName}: ${updated.aliases.length ? updated.aliases.join(", ") : "(none)"}.`,
      data: { tenant: updated },
    });
  }

  async tenantSetPrimaryDomain(args) {
    const updated = this.tenants.setPrimaryDomain(args.tenant, args.primaryDomain);
    this.audit.record({
      requestedBy: args.requestedBy || "operator",
      approvedBy: args.approvedBy || null,
      tenantName: updated.displayName,
      tenantId: updated.tenantId,
      primaryDomain: updated.primaryDomain,
      action: "tenant_set_primary_domain",
      mode: "write",
      target: updated.tenantId,
      result: "success",
      summary: `Set primary domain (for new user UPNs) on ${updated.displayName} to ${updated.primaryDomain}.`,
    });
    return formatEnvelope({
      ok: true,
      tenant: updated,
      action: "tenant_set_primary_domain",
      mode: "write",
      summary: `Set primary domain (for new user UPNs) on ${updated.displayName} to ${updated.primaryDomain}.`,
      data: { tenant: updated },
    });
  }

  async tenantSetStatus(args, status) {
    const updated = this.tenants.setStatus(args.tenant, status);
    const action = status === "disabled" ? "tenant_disable" : "tenant_enable";
    this.audit.record({
      requestedBy: args.requestedBy || "operator",
      approvedBy: args.approvedBy || null,
      tenantName: updated.displayName,
      tenantId: updated.tenantId,
      primaryDomain: updated.primaryDomain,
      action,
      mode: "write",
      target: updated.tenantId,
      result: "success",
      summary: `Set tenant ${updated.displayName} (${updated.primaryDomain}) status to ${status}.`,
    });
    return formatEnvelope({
      ok: true,
      tenant: updated,
      action,
      mode: "write",
      summary: `Tenant ${updated.displayName} (${updated.primaryDomain}) is now ${status}.`,
      data: { tenant: updated },
    });
  }

  async tenantRemove(args) {
    const removed = this.tenants.remove(args.tenant);
    this.audit.record({
      requestedBy: args.requestedBy || "operator",
      approvedBy: args.approvedBy || null,
      tenantName: removed.displayName,
      tenantId: removed.tenantId,
      primaryDomain: removed.primaryDomain,
      action: "tenant_remove",
      mode: "write",
      target: removed.tenantId,
      result: "success",
      summary: `Removed tenant ${removed.displayName} (${removed.primaryDomain}) from local registry (tenant data in Microsoft 365 was not touched).`,
    });
    return formatEnvelope({
      ok: true,
      tenant: removed,
      action: "tenant_remove",
      mode: "write",
      summary: `Removed ${removed.displayName} (${removed.primaryDomain}) from the Sysmate tenant registry.`,
      data: { removed },
    });
  }

  async verifyTenant(args) {
    const tenant = this.tenants.resolveSingle(args.tenant);
    const orgResp = await this.graph.request({
      tenant,
      accessLevel: "read",
      method: "GET",
      path: "/organization?$select=id,displayName,verifiedDomains",
    });
    const org = Array.isArray(orgResp?.value) ? orgResp.value[0] : null;
    if (!org) {
      throw new PluginError(
        "VERIFICATION_FAILED",
        `Could not read organization profile from Microsoft Graph for ${tenant.displayName}.`,
      );
    }

    const liveTenantId = String(org.id || "").toLowerCase();
    const verifiedDomainObjects = (org.verifiedDomains || [])
      .map((d) => ({
        name: String(d.name || "").trim().toLowerCase(),
        isDefault: Boolean(d.isDefault),
        isInitial: Boolean(d.isInitial),
      }))
      .filter((d) => d.name);
    const verifiedDomainNames = verifiedDomainObjects.map((d) => d.name);
    const defaultDomain =
      verifiedDomainObjects.find((d) => d.isDefault)?.name ||
      verifiedDomainNames[0] ||
      "";

    const idMatches = liveTenantId === tenant.tenantId.toLowerCase();
    const domainMatches = verifiedDomainNames.includes(tenant.primaryDomain.toLowerCase());

    if (!idMatches || !domainMatches) {
      const mismatchMsg = `Registered tenant ID/domain (${tenant.tenantId} / ${tenant.primaryDomain}) does not match live Microsoft 365 organization (${liveTenantId} / ${defaultDomain}). Write actions are blocked.`;
      this.tenants.markVerificationFailed(tenant.tenantId, mismatchMsg);
      this.audit.record({
        requestedBy: args.requestedBy || "assistant",
        tenantName: tenant.displayName,
        tenantId: tenant.tenantId,
        primaryDomain: tenant.primaryDomain,
        action: "verify_tenant",
        mode: "read",
        target: tenant.tenantId,
        result: "failed",
        summary: `Tenant verification mismatch: expected ${tenant.tenantId}/${tenant.primaryDomain}, live returned ${liveTenantId}/${defaultDomain}.`,
      });
      throw new PluginError(
        "TENANT_MISMATCH",
        `Verification failed for ${tenant.displayName}: ${mismatchMsg}`,
      );
    }

    const updated = this.tenants.markVerified(tenant.tenantId, {
      verifiedDomain: defaultDomain || tenant.primaryDomain,
      verifiedDisplayName: org.displayName || tenant.displayName,
      verifiedDomains: verifiedDomainObjects,
    });

    const domainsSummary =
      verifiedDomainObjects.length === 1
        ? `Microsoft 365 shows one verified domain: ${verifiedDomainObjects[0].name}.`
        : `Microsoft 365 verified domains (${verifiedDomainObjects.length}): ${verifiedDomainObjects.map((d) => (d.isDefault ? `${d.name} (default)` : d.name)).join(", ")}.`;

    this.audit.record({
      requestedBy: args.requestedBy || "assistant",
      tenantName: updated.displayName,
      tenantId: updated.tenantId,
      primaryDomain: updated.primaryDomain,
      action: "verify_tenant",
      mode: "read",
      target: updated.tenantId,
      result: "success",
      summary: `Verified ${updated.displayName} matches live Entra ID ${liveTenantId}. ${domainsSummary}`,
    });

    return formatEnvelope({
      ok: true,
      tenant: updated,
      action: "verify_tenant",
      mode: "read",
      summary: `Verified ${updated.displayName}. Tenant ID matches Microsoft 365. ${domainsSummary}`,
      data: {
        verified: true,
        lastVerifiedAt: updated.lastVerifiedAt,
        liveDisplayName: org.displayName,
        defaultDomain,
        verifiedDomains: verifiedDomainObjects,
      },
    });
  }

  async #requireVerifiedTenantForWrite(selector, requestedBy) {
    const tenant = this.tenants.resolveSingle(selector);
    const lastMs = tenant.lastVerifiedAt ? Date.parse(tenant.lastVerifiedAt) : 0;
    const primaryLower = String(tenant.primaryDomain || "").toLowerCase();
    const verifiedDomainList = Array.isArray(tenant.verifiedDomains)
      ? tenant.verifiedDomains.map((d) => String(d?.name || "").toLowerCase())
      : [];
    const domainStillVerified =
      verifiedDomainList.includes(primaryLower) ||
      Boolean(tenant.verifiedDomain && tenant.verifiedDomain.toLowerCase() === primaryLower);
    const isFresh =
      lastMs > 0 &&
      Date.now() - lastMs <= this.verificationMaxAgeMs &&
      tenant.lastVerifiedResult === "verified" &&
      domainStillVerified;

    if (isFresh) return tenant;
    // Automatically run live verification before any write if stale or never verified.
    await this.verifyTenant({ tenant: tenant.tenantId, requestedBy });
    return this.tenants.resolveSingle(tenant.tenantId);
  }

  // ---------------------------------------------------------------------------
  // Phase 1 Read Actions (No Approval Required)
  // ---------------------------------------------------------------------------

  async listUsers(args) {
    const tenant = this.tenants.resolveSingle(args.tenant);
    const limit = Math.max(1, Math.min(200, Number(args.limit) || 50));
    const pageSize = Math.min(limit, 100);
    const res = await this.graph.paginate({
      tenant,
      accessLevel: "read",
      path: `/users?$select=${USER_SELECT}&$top=${pageSize}`,
      maxItems: limit,
    });
    this.tenants.recordUserCount(tenant.tenantId, res.items.length);
    this.audit.record({
      requestedBy: args.requestedBy || "assistant",
      tenantName: tenant.displayName,
      tenantId: tenant.tenantId,
      primaryDomain: tenant.primaryDomain,
      action: "list_users",
      mode: "read",
      target: "*",
      result: "success",
      summary: `Listed ${res.items.length} user(s) in ${tenant.displayName} (${tenant.primaryDomain}).`,
    });
    return formatEnvelope({
      ok: true,
      tenant,
      action: "list_users",
      summary: `Found ${res.items.length} user(s) in ${tenant.displayName} (${tenant.primaryDomain})${res.truncated ? " (more available)" : ""}.`,
      data: { count: res.items.length, truncated: res.truncated, users: res.items },
    });
  }

  async #resolveVerifiedDomains(tenant) {
    if (Array.isArray(tenant.verifiedDomains) && tenant.verifiedDomains.length > 0) {
      return tenant.verifiedDomains;
    }
    try {
      const orgResp = await this.graph.request({
        tenant,
        accessLevel: "read",
        method: "GET",
        path: "/organization?$select=id,displayName,verifiedDomains",
      });
      const org = Array.isArray(orgResp?.value) ? orgResp.value[0] : null;
      if (org && String(org.id || "").toLowerCase() === tenant.tenantId.toLowerCase()) {
        const objs = (org.verifiedDomains || [])
          .map((d) => ({
            name: String(d.name || "").trim().toLowerCase(),
            isDefault: Boolean(d.isDefault),
            isInitial: Boolean(d.isInitial),
          }))
          .filter((d) => d.name);
        if (objs.length > 0) {
          const def = objs.find((d) => d.isDefault)?.name || objs[0].name;
          this.tenants.markVerified(tenant.tenantId, {
            verifiedDomain: def,
            verifiedDisplayName: org.displayName || tenant.displayName,
            verifiedDomains: objs,
          });
          return objs;
        }
      }
    } catch {
      // Fall through: do not invent or claim a domain list when Graph is unreachable.
    }
    return [];
  }

  async searchUsers(args) {
    const tenant = this.tenants.resolveSingle(args.tenant);
    const q = String(args.query || "").trim();
    if (!q) {
      throw new PluginError("INVALID_INPUT", "Provide a search query (name, email, or UPN).");
    }

    const isEmail = q.includes("@");
    const localPart = isEmail ? q.split("@")[0].trim() : "";
    const queriedDomain = isEmail ? q.split("@").slice(1).join("@").trim().toLowerCase() : "";

    let domainCheck = null;
    if (isEmail && queriedDomain) {
      const verifiedObjs = await this.#resolveVerifiedDomains(tenant);
      const verifiedNames = verifiedObjs.map((d) => d.name.toLowerCase());
      const domainChecked = verifiedNames.length > 0;
      const inTenant = domainChecked ? verifiedNames.includes(queriedDomain) : null;
      if (domainChecked && !inTenant) {
        const domainsText =
          verifiedNames.length === 1
            ? `Microsoft 365 shows one verified domain: ${verifiedNames[0]}.`
            : `Microsoft 365 verified domains: ${verifiedNames.join(", ")}.`;
        domainCheck = {
          queriedAddress: q,
          queriedDomain,
          inTenant: false,
          verifiedDomains: verifiedNames,
          note: `${queriedDomain} is not in this Microsoft 365 tenant (${tenant.displayName}) yet. It may exist in Google Workspace or another system. ${domainsText}`,
        };
      } else if (domainChecked && inTenant) {
        domainCheck = {
          queriedAddress: q,
          queriedDomain,
          inTenant: true,
          verifiedDomains: verifiedNames,
        };
      } else {
        domainCheck = {
          queriedAddress: q,
          queriedDomain,
          inTenant: null,
          verifiedDomains: [],
          note: `Verified domains for ${tenant.displayName} could not be confirmed from Microsoft Graph. Run m365_verify_tenant before claiming which domains belong to this tenant.`,
        };
      }
    }

    const safe = escapeOData(q);
    const filterClauses = [
      `startswith(displayName,'${safe}')`,
      `startswith(userPrincipalName,'${safe}')`,
      `startswith(mail,'${safe}')`,
    ];
    if (domainCheck && domainCheck.inTenant === false && localPart) {
      const safeLocal = escapeOData(localPart);
      filterClauses.push(`startswith(displayName,'${safeLocal}')`);
      filterClauses.push(`startswith(userPrincipalName,'${safeLocal}')`);
      filterClauses.push(`startswith(mail,'${safeLocal}')`);
    }
    const filter = filterClauses.join(" or ");
    const res = await this.graph.paginate({
      tenant,
      accessLevel: "read",
      path: `/users?$select=${USER_SELECT}&$filter=${encodeURIComponent(filter)}&$top=50`,
      maxItems: 50,
    });

    const summary =
      domainCheck && domainCheck.inTenant === false
        ? `${tenant.displayName}: ${queriedDomain} is not in this Microsoft 365 tenant yet (it may exist in Google Workspace or elsewhere). ${
            domainCheck.verifiedDomains.length === 1
              ? `Microsoft 365 shows one verified domain: ${domainCheck.verifiedDomains[0]}.`
              : `Verified domains: ${domainCheck.verifiedDomains.join(", ")}.`
          } Searched "${localPart || q}" inside ${tenant.displayName} and found ${res.items.length} matching user(s).`
        : `${tenant.displayName}: found ${res.items.length} user(s) matching "${q}".`;

    this.audit.record({
      requestedBy: args.requestedBy || "assistant",
      tenantName: tenant.displayName,
      tenantId: tenant.tenantId,
      primaryDomain: tenant.primaryDomain,
      action: "search_users",
      mode: "read",
      target: q,
      result: "success",
      summary,
    });
    return formatEnvelope({
      ok: true,
      tenant,
      action: "search_users",
      summary,
      data: {
        query: q,
        count: res.items.length,
        users: res.items,
        ...(domainCheck ? { domainCheck } : {}),
      },
    });
  }

  async getUser(args) {
    const tenant = this.tenants.resolveSingle(args.tenant);
    const userKey = String(args.user || "").trim();
    if (!userKey) throw new PluginError("INVALID_INPUT", "Provide a user UPN or user ID.");
    const user = await this.graph.request({
      tenant,
      accessLevel: "read",
      method: "GET",
      path: `/users/${encodeURIComponent(userKey)}?$select=${USER_SELECT}`,
    });
    this.audit.record({
      requestedBy: args.requestedBy || "assistant",
      tenantName: tenant.displayName,
      tenantId: tenant.tenantId,
      primaryDomain: tenant.primaryDomain,
      action: "get_user",
      mode: "read",
      target: user.userPrincipalName || userKey,
      result: "success",
      summary: `Retrieved profile for ${user.userPrincipalName || userKey}.`,
    });
    return formatEnvelope({
      ok: true,
      tenant,
      action: "get_user",
      summary: `${user.displayName} (${user.userPrincipalName}) in ${tenant.displayName} (${tenant.primaryDomain}) — ${user.accountEnabled ? "Enabled" : "Disabled"}.`,
      data: { user },
    });
  }

  async listLicenses(args) {
    const tenant = this.tenants.resolveSingle(args.tenant);
    const res = await this.graph.request({
      tenant,
      accessLevel: "read",
      method: "GET",
      path: "/subscribedSkus",
    });
    const skus = (res?.value || []).map((sku) => {
      const enabled = Number(sku.prepaidUnits?.enabled || 0);
      const consumed = Number(sku.consumedUnits || 0);
      return {
        skuId: sku.skuId,
        skuPartNumber: sku.skuPartNumber,
        capabilityStatus: sku.capabilityStatus,
        totalSeats: enabled,
        assignedSeats: consumed,
        availableSeats: Math.max(0, enabled - consumed),
      };
    });
    this.audit.record({
      requestedBy: args.requestedBy || "assistant",
      tenantName: tenant.displayName,
      tenantId: tenant.tenantId,
      primaryDomain: tenant.primaryDomain,
      action: "list_licenses",
      mode: "read",
      target: "*",
      result: "success",
      summary: `Listed ${skus.length} license SKU(s) in ${tenant.displayName} (${tenant.primaryDomain}).`,
    });
    return formatEnvelope({
      ok: true,
      tenant,
      action: "list_licenses",
      summary: `Found ${skus.length} license SKU(s) in ${tenant.displayName} (${tenant.primaryDomain}).`,
      data: { licenses: skus },
    });
  }

  async getUserLicenses(args) {
    const tenant = this.tenants.resolveSingle(args.tenant);
    const userKey = String(args.user || "").trim();
    if (!userKey) throw new PluginError("INVALID_INPUT", "Provide a user UPN or user ID.");
    const res = await this.graph.request({
      tenant,
      accessLevel: "read",
      method: "GET",
      path: `/users/${encodeURIComponent(userKey)}/licenseDetails`,
    });
    const licenses = (res?.value || []).map((l) => ({
      skuId: l.skuId,
      skuPartNumber: l.skuPartNumber,
      servicePlansCount: Array.isArray(l.servicePlans) ? l.servicePlans.length : 0,
    }));
    this.audit.record({
      requestedBy: args.requestedBy || "assistant",
      tenantName: tenant.displayName,
      tenantId: tenant.tenantId,
      primaryDomain: tenant.primaryDomain,
      action: "get_user_licenses",
      mode: "read",
      target: userKey,
      result: "success",
      summary: `Retrieved ${licenses.length} assigned license(s) for ${userKey}.`,
    });
    return formatEnvelope({
      ok: true,
      tenant,
      action: "get_user_licenses",
      summary: `${userKey} has ${licenses.length} assigned license(s) in ${tenant.displayName} (${tenant.primaryDomain}).`,
      data: { user: userKey, licenses },
    });
  }

  async listGroups(args) {
    const tenant = this.tenants.resolveSingle(args.tenant);
    const limit = Math.max(1, Math.min(200, Number(args.limit) || 50));
    const res = await this.graph.paginate({
      tenant,
      accessLevel: "read",
      path: `/groups?$select=id,displayName,mail,mailEnabled,securityEnabled,groupTypes&$top=${Math.min(limit, 100)}`,
      maxItems: limit,
    });
    this.audit.record({
      requestedBy: args.requestedBy || "assistant",
      tenantName: tenant.displayName,
      tenantId: tenant.tenantId,
      primaryDomain: tenant.primaryDomain,
      action: "list_groups",
      mode: "read",
      target: "*",
      result: "success",
      summary: `Listed ${res.items.length} group(s) in ${tenant.displayName} (${tenant.primaryDomain}).`,
    });
    return formatEnvelope({
      ok: true,
      tenant,
      action: "list_groups",
      summary: `Found ${res.items.length} group(s) in ${tenant.displayName} (${tenant.primaryDomain}).`,
      data: { count: res.items.length, truncated: res.truncated, groups: res.items },
    });
  }

  async listSharedMailboxes(args) {
    const tenant = this.tenants.resolveSingle(args.tenant);
    // Graph does not have a single /sharedMailboxes endpoint; shared mailboxes appear as
    // disabled user objects with mail set and mailboxSettings.userPurpose === "shared".
    const limit = Math.max(1, Math.min(100, Number(args.limit) || 50));
    const candidates = await this.graph.paginate({
      tenant,
      accessLevel: "read",
      path: `/users?$select=id,displayName,userPrincipalName,mail,accountEnabled,assignedLicenses&$filter=${encodeURIComponent("accountEnabled eq false")}&$top=${Math.min(limit, 100)}`,
      maxItems: limit,
    });

    const shared = [];
    for (const user of candidates.items) {
      if (!user.mail) continue;
      let userPurpose = "unknown";
      try {
        const settings = await this.graph.request({
          tenant,
          accessLevel: "read",
          method: "GET",
          path: `/users/${encodeURIComponent(user.id)}/mailboxSettings?$select=userPurpose`,
        });
        userPurpose = settings?.userPurpose || "unknown";
      } catch {
        // Fallback when MailboxSettings.Read is not consented or user has no mailbox.
      }
      if (userPurpose === "shared") {
        shared.push({
          id: user.id,
          displayName: user.displayName,
          mail: user.mail,
          userPrincipalName: user.userPrincipalName,
          userPurpose,
        });
      }
    }

    this.audit.record({
      requestedBy: args.requestedBy || "assistant",
      tenantName: tenant.displayName,
      tenantId: tenant.tenantId,
      primaryDomain: tenant.primaryDomain,
      action: "list_shared_mailboxes",
      mode: "read",
      target: "*",
      result: "success",
      summary: `Identified ${shared.length} shared mailbox(es) in ${tenant.displayName} (${tenant.primaryDomain}).`,
    });
    return formatEnvelope({
      ok: true,
      tenant,
      action: "list_shared_mailboxes",
      summary: `Found ${shared.length} shared mailbox(es) in ${tenant.displayName} (${tenant.primaryDomain}).`,
      data: { count: shared.length, sharedMailboxes: shared },
    });
  }

  async getGroupMembers(args) {
    const tenant = this.tenants.resolveSingle(args.tenant);
    const groupId = String(args.groupId || "").trim();
    if (!groupId) throw new PluginError("INVALID_INPUT", "Provide a groupId.");
    const res = await this.graph.paginate({
      tenant,
      accessLevel: "read",
      path: `/groups/${encodeURIComponent(groupId)}/members?$select=id,displayName,userPrincipalName,mail`,
      maxItems: 200,
    });
    this.audit.record({
      requestedBy: args.requestedBy || "assistant",
      tenantName: tenant.displayName,
      tenantId: tenant.tenantId,
      primaryDomain: tenant.primaryDomain,
      action: "get_group_members",
      mode: "read",
      target: groupId,
      result: "success",
      summary: `Listed ${res.items.length} member(s) for group ${groupId}.`,
    });
    return formatEnvelope({
      ok: true,
      tenant,
      action: "get_group_members",
      summary: `Group ${groupId} has ${res.items.length} member(s) in ${tenant.displayName} (${tenant.primaryDomain}).`,
      data: { groupId, count: res.items.length, members: res.items },
    });
  }

  async getUserMfa(args) {
    const tenant = this.tenants.resolveSingle(args.tenant);
    const userKey = String(args.user || "").trim();
    if (!userKey) throw new PluginError("INVALID_INPUT", "Provide a user UPN or user ID.");
    const res = await this.graph.request({
      tenant,
      accessLevel: "read",
      method: "GET",
      path: `/users/${encodeURIComponent(userKey)}/authentication/methods`,
    });
    const methods = (res?.value || []).map((m) => ({
      id: m.id,
      type: String(m["@odata.type"] || "unknown").replace("#microsoft.graph.", ""),
      displayName: m.displayName || m.phoneNumber || m.emailAddress || null,
    }));
    const strongTypes = new Set([
      "microsoftAuthenticatorAuthenticationMethod",
      "fido2AuthenticationMethod",
      "phoneAuthenticationMethod",
      "softwareOathAuthenticationMethod",
      "windowsHelloForBusinessAuthenticationMethod",
      "temporaryAccessPassAuthenticationMethod",
    ]);
    const mfaRegistered = methods.some((m) => strongTypes.has(m.type));
    this.audit.record({
      requestedBy: args.requestedBy || "assistant",
      tenantName: tenant.displayName,
      tenantId: tenant.tenantId,
      primaryDomain: tenant.primaryDomain,
      action: "get_user_mfa",
      mode: "read",
      target: userKey,
      result: "success",
      summary: `Checked MFA status for ${userKey}: ${mfaRegistered ? "MFA registered" : "No strong MFA method found"}.`,
    });
    return formatEnvelope({
      ok: true,
      tenant,
      action: "get_user_mfa",
      summary: `${userKey} in ${tenant.displayName} (${tenant.primaryDomain}): ${mfaRegistered ? "MFA registered" : "No strong MFA method registered"} (${methods.length} method(s)).`,
      data: { user: userKey, mfaRegistered, methods },
    });
  }

  async auditRecent(args) {
    const tenant = this.tenants.resolveSingle(args.tenant, { allowDisabled: true });
    const entries = this.audit.recentForTenant(tenant.tenantId, args.limit || 25);
    return formatEnvelope({
      ok: true,
      tenant,
      action: "audit_recent",
      mode: "read",
      summary: `Returned ${entries.length} recent audit log entry(ies) for ${tenant.displayName} (${tenant.primaryDomain}).`,
      data: { count: entries.length, entries },
    });
  }

  // ---------------------------------------------------------------------------
  // Phase 1 Write Actions (Tenant Verification + Dry Run + Explicit Approval Rule)
  // ---------------------------------------------------------------------------

  async #runWrite({ args, action, target, params, whatWillChange, whatWillNotChange, graphCalls, executeFn }) {
    const mode = args.mode === "dry_run" || args.mode === "execute" ? args.mode : "propose";
    const requestedBy = args.requestedBy || "assistant";
    const tenant = await this.#requireVerifiedTenantForWrite(args.tenant, requestedBy);

    if (mode === "dry_run") {
      this.audit.record({
        requestedBy,
        tenantName: tenant.displayName,
        tenantId: tenant.tenantId,
        primaryDomain: tenant.primaryDomain,
        action,
        mode: "dry_run",
        target,
        result: "dry_run",
        summary: `Dry run for ${action} on ${target} in ${tenant.displayName} (${tenant.primaryDomain}).`,
      });
      return formatEnvelope({
        ok: true,
        tenant,
        action,
        mode: "dry_run",
        summary: `Dry run (${tenant.displayName} / ${tenant.primaryDomain}): no changes were made. Showing ${graphCalls.length} Graph API call(s) that would run.`,
        data: {
          tenant: `${tenant.displayName} (${tenant.primaryDomain})`,
          target,
          whatWillChange,
          whatWillNotChange,
          graphCalls: redactValue(graphCalls),
        },
      });
    }

    if (mode === "propose") {
      const proposal = this.approvals.createProposal({
        tenant,
        action,
        target,
        params,
        whatWillChange,
        whatWillNotChange,
        graphCalls: redactValue(graphCalls),
      });
      this.audit.record({
        requestedBy,
        tenantName: tenant.displayName,
        tenantId: tenant.tenantId,
        primaryDomain: tenant.primaryDomain,
        action,
        mode: "propose",
        target,
        result: "awaiting_approval",
        summary: `Created approval proposal ${proposal.approvalId} for ${action} on ${target}.`,
      });
      return formatEnvelope({
        ok: true,
        tenant,
        action,
        mode: "propose",
        summary: `Approval required from an authorized approver before running ${action} on ${target} in ${tenant.displayName} (${tenant.primaryDomain}).`,
        data: proposal,
      });
    }

    // mode === "execute"
    let approvedBy;
    try {
      approvedBy = this.approvals.verifyAndConsume({
        approvalId: args.approvalId,
        approvedBy: args.approvedBy,
        approvalDirect: args.approvalDirect,
        tenant,
        action,
        target,
        params,
      });
    } catch (err) {
      this.audit.record({
        requestedBy,
        approvedBy: args.approvedBy || null,
        tenantName: tenant.displayName,
        tenantId: tenant.tenantId,
        primaryDomain: tenant.primaryDomain,
        action,
        mode: "execute",
        target,
        result: "denied",
        summary: err.message,
      });
      throw err;
    }

    try {
      const resultData = await executeFn(tenant);
      this.audit.record({
        requestedBy,
        approvedBy,
        tenantName: tenant.displayName,
        tenantId: tenant.tenantId,
        primaryDomain: tenant.primaryDomain,
        action,
        mode: "execute",
        target,
        result: "success",
        summary: `Executed ${action} on ${target} in ${tenant.displayName} (${tenant.primaryDomain}) (approved by ${approvedBy}).`,
      });
      return formatEnvelope({
        ok: true,
        tenant,
        action,
        mode: "execute",
        summary: `Completed ${action} on ${target} in ${tenant.displayName} (${tenant.primaryDomain}) (approved by ${approvedBy}).`,
        data: resultData,
      });
    } catch (err) {
      this.audit.record({
        requestedBy,
        approvedBy,
        tenantName: tenant.displayName,
        tenantId: tenant.tenantId,
        primaryDomain: tenant.primaryDomain,
        action,
        mode: "execute",
        target,
        result: "failed",
        summary: `Failed ${action} on ${target}: ${err.message}`,
      });
      throw err;
    }
  }

  async createUser(args) {
    const displayName = String(args.displayName || "").trim();
    const userPrincipalName = String(args.userPrincipalName || "").trim().toLowerCase();
    const mailNickname = String(args.mailNickname || userPrincipalName.split("@")[0] || "").trim();
    const usageLocation = String(args.usageLocation || "US").trim().toUpperCase();
    if (!displayName || !userPrincipalName.includes("@") || !mailNickname) {
      throw new PluginError("INVALID_INPUT", "Provide displayName and a valid userPrincipalName (user@domain.com).");
    }

    const bodyForGraph = {
      accountEnabled: true,
      displayName,
      mailNickname,
      userPrincipalName,
      usageLocation,
      ...(args.jobTitle ? { jobTitle: String(args.jobTitle).trim() } : {}),
      ...(args.department ? { department: String(args.department).trim() } : {}),
      passwordProfile: {
        forceChangePasswordNextSignIn: true,
        password: "[GENERATED_AT_EXECUTION_REDACTED]",
      },
    };

    return this.#runWrite({
      args,
      action: "create_user",
      target: userPrincipalName,
      params: { displayName, userPrincipalName, mailNickname, usageLocation, jobTitle: args.jobTitle || null, department: args.department || null },
      whatWillChange: [
        `Create enabled Entra ID user ${displayName} (${userPrincipalName}) with usage location ${usageLocation}.`,
        "Generate a strong one-time temporary password and require a password change at first sign-in.",
      ],
      whatWillNotChange: [
        "No licenses or admin roles will be assigned by this action.",
        "No existing users, groups, or tenant security policies will be modified.",
      ],
      graphCalls: [{ method: "POST", url: "https://graph.microsoft.com/v1.0/users", body: bodyForGraph }],
      executeFn: async (tenant) => {
        const tempPassword = generateTempPassword();
        const created = await this.graph.request({
          tenant,
          accessLevel: "write",
          method: "POST",
          path: "/users",
          body: {
            ...bodyForGraph,
            passwordProfile: {
              forceChangePasswordNextSignIn: true,
              password: tempPassword,
            },
          },
        });
        return {
          id: created?.id,
          displayName: created?.displayName || displayName,
          userPrincipalName: created?.userPrincipalName || userPrincipalName,
          forceChangePasswordNextSignIn: true,
          passwordNote: "Temporary password was set directly in Entra ID and intentionally omitted from chat and audit logs. Deliver via secure out-of-band onboarding or SSPR.",
        };
      },
    });
  }

  async disableUser(args) {
    const user = String(args.user || "").trim();
    if (!user) throw new PluginError("INVALID_INPUT", "Provide a user UPN or user ID.");

    return this.#runWrite({
      args,
      action: "disable_user",
      target: user,
      params: { user },
      whatWillChange: [
        `Block sign-in for ${user} (accountEnabled = false).`,
        `Revoke active sign-in sessions for ${user}.`,
      ],
      whatWillNotChange: [
        "The user account will NOT be deleted (permanent deletion is disabled in Phase 1).",
        "Mailbox data, OneDrive files, and licenses remain intact.",
      ],
      graphCalls: [
        { method: "PATCH", url: `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(user)}`, body: { accountEnabled: false } },
        { method: "POST", url: `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(user)}/revokeSignInSessions`, body: {} },
      ],
      executeFn: async (tenant) => {
        await this.graph.request({
          tenant,
          accessLevel: "write",
          method: "PATCH",
          path: `/users/${encodeURIComponent(user)}`,
          body: { accountEnabled: false },
        });
        await this.graph.request({
          tenant,
          accessLevel: "write",
          method: "POST",
          path: `/users/${encodeURIComponent(user)}/revokeSignInSessions`,
          body: {},
        });
        return { user, accountEnabled: false, sessionsRevoked: true };
      },
    });
  }

  async archiveOffboardUser(args) {
    const user = String(args.user || "").trim();
    const removeLicenses = args.removeLicenses === true;
    const removeGroups = args.removeGroups !== false;
    const outOfOfficeMessage = typeof args.outOfOfficeMessage === "string" ? args.outOfOfficeMessage.trim() : "";
    if (!user) throw new PluginError("INVALID_INPUT", "Provide a user UPN or user ID.");

    const graphCalls = [
      { method: "PATCH", url: `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(user)}`, body: { accountEnabled: false } },
      { method: "POST", url: `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(user)}/revokeSignInSessions`, body: {} },
    ];
    if (outOfOfficeMessage) {
      graphCalls.push({
        method: "PATCH",
        url: `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(user)}/mailboxSettings`,
        body: {
          automaticRepliesSetting: {
            status: "alwaysEnabled",
            internalReplyMessage: outOfOfficeMessage,
            externalReplyMessage: outOfOfficeMessage,
          },
        },
      });
    }
    if (removeGroups) {
      graphCalls.push({
        method: "GET",
        url: `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(user)}/memberOf?$select=id,displayName`,
        note: "Then DELETE /groups/{groupId}/members/{userId}/$ref for each removable group",
      });
    }
    if (removeLicenses) {
      graphCalls.push({
        method: "POST",
        url: `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(user)}/assignLicense`,
        body: { addLicenses: [], removeLicenses: ["<assigned-sku-ids>"] },
      });
    }

    return this.#runWrite({
      args,
      action: "archive_offboard_user",
      target: user,
      params: { user, removeLicenses, removeGroups, outOfOfficeMessage: outOfOfficeMessage || null },
      whatWillChange: [
        `Disable sign-in and revoke all active sessions for ${user}.`,
        ...(outOfOfficeMessage ? ["Set automatic Out-of-Office reply on the mailbox."] : []),
        ...(removeGroups ? ["Remove user from direct Microsoft 365 and security groups."] : []),
        ...(removeLicenses ? ["Remove assigned licenses from the user."] : []),
      ],
      whatWillNotChange: [
        "The user account will NOT be permanently deleted.",
        ...(removeLicenses ? [] : ["Existing licenses will remain assigned until explicitly removed."]),
        "Converting the mailbox to Shared requires an Exchange Online step (returned as a handoff command).",
        "Tenant-wide security policies and admin roles will not be modified.",
      ],
      graphCalls,
      executeFn: async (tenant) => {
        const profile = await this.graph.request({
          tenant,
          accessLevel: "read",
          method: "GET",
          path: `/users/${encodeURIComponent(user)}?$select=id,userPrincipalName,assignedLicenses`,
        });
        const userId = profile.id;

        await this.graph.request({
          tenant,
          accessLevel: "write",
          method: "PATCH",
          path: `/users/${encodeURIComponent(userId)}`,
          body: { accountEnabled: false },
        });
        await this.graph.request({
          tenant,
          accessLevel: "write",
          method: "POST",
          path: `/users/${encodeURIComponent(userId)}/revokeSignInSessions`,
          body: {},
        });

        let oofSet = false;
        if (outOfOfficeMessage) {
          await this.graph.request({
            tenant,
            accessLevel: "write",
            method: "PATCH",
            path: `/users/${encodeURIComponent(userId)}/mailboxSettings`,
            body: {
              automaticRepliesSetting: {
                status: "alwaysEnabled",
                internalReplyMessage: outOfOfficeMessage,
                externalReplyMessage: outOfOfficeMessage,
              },
            },
          });
          oofSet = true;
        }

        const removedGroups = [];
        const skippedGroups = [];
        if (removeGroups) {
          const memberships = await this.graph.paginate({
            tenant,
            accessLevel: "read",
            path: `/users/${encodeURIComponent(userId)}/memberOf?$select=id,displayName`,
            maxItems: 200,
          });
          for (const entry of memberships.items) {
            if (entry["@odata.type"] !== "#microsoft.graph.group") continue;
            try {
              await this.graph.request({
                tenant,
                accessLevel: "write",
                method: "DELETE",
                path: `/groups/${encodeURIComponent(entry.id)}/members/${encodeURIComponent(userId)}/$ref`,
              });
              removedGroups.push({ id: entry.id, displayName: entry.displayName });
            } catch {
              skippedGroups.push({ id: entry.id, displayName: entry.displayName });
            }
          }
        }

        let removedLicenseIds = [];
        if (removeLicenses && Array.isArray(profile.assignedLicenses) && profile.assignedLicenses.length > 0) {
          removedLicenseIds = profile.assignedLicenses.map((l) => l.skuId);
          await this.graph.request({
            tenant,
            accessLevel: "write",
            method: "POST",
            path: `/users/${encodeURIComponent(userId)}/assignLicense`,
            body: { addLicenses: [], removeLicenses: removedLicenseIds },
          });
        }

        return {
          user: profile.userPrincipalName || user,
          accountEnabled: false,
          sessionsRevoked: true,
          oofSet,
          removedGroupsCount: removedGroups.length,
          skippedGroupsCount: skippedGroups.length,
          removedLicenseIds,
          exchangeHandoff: `Set-Mailbox -Identity '${escapePowerShellSingleQuoted(profile.userPrincipalName || user)}' -Type Shared`,
        };
      },
    });
  }

  async convertMailboxToShared(args) {
    const user = String(args.user || "").trim();
    if (!user) throw new PluginError("INVALID_INPUT", "Provide a user UPN or user ID.");

    return this.#runWrite({
      args,
      action: "convert_mailbox_to_shared",
      target: user,
      params: { user },
      whatWillChange: [
        `Verify current mailbox type (userPurpose) for ${user} via Microsoft Graph.`,
        "Because Microsoft Graph API does not expose mailbox-type conversion, return the exact verified Exchange Online command for an authorized approver to complete conversion.",
      ],
      whatWillNotChange: [
        "No user account will be deleted and no mailbox contents will be altered by Graph.",
        "No licenses will be removed automatically (remove licenses only after shared conversion completes).",
      ],
      graphCalls: [
        {
          method: "GET",
          url: `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(user)}/mailboxSettings?$select=userPurpose`,
          note: "Graph-only verification; Exchange Online Set-Mailbox -Type Shared is required for conversion",
        },
      ],
      executeFn: async (tenant) => {
        const settings = await this.graph.request({
          tenant,
          accessLevel: "read",
          method: "GET",
          path: `/users/${encodeURIComponent(user)}/mailboxSettings?$select=userPurpose`,
        });
        const currentPurpose = settings?.userPurpose || "unknown";
        if (currentPurpose === "shared") {
          return {
            user,
            currentPurpose,
            alreadyShared: true,
            manualExchangeStepRequired: false,
          };
        }
        return {
          user,
          currentPurpose,
          alreadyShared: false,
          manualExchangeStepRequired: true,
          reason: "Microsoft Graph API does not provide an endpoint to convert a user mailbox to a shared mailbox.",
          exchangeOnlineCommand: `Set-Mailbox -Identity '${escapePowerShellSingleQuoted(user)}' -Type Shared`,
        };
      },
    });
  }

  async assignLicense(args) {
    const user = String(args.user || "").trim();
    const skuId = String(args.skuId || "").trim();
    if (!user || !skuId) throw new PluginError("INVALID_INPUT", "Provide both user and skuId.");

    const body = { addLicenses: [{ skuId, disabledPlans: [] }], removeLicenses: [] };
    return this.#runWrite({
      args,
      action: "assign_license",
      target: user,
      params: { user, skuId },
      whatWillChange: [`Assign license SKU ${skuId} to ${user}.`],
      whatWillNotChange: ["Existing licenses, groups, password, and sign-in status will not change."],
      graphCalls: [
        { method: "POST", url: `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(user)}/assignLicense`, body },
      ],
      executeFn: async (tenant) => {
        await this.graph.request({
          tenant,
          accessLevel: "write",
          method: "POST",
          path: `/users/${encodeURIComponent(user)}/assignLicense`,
          body,
        });
        return { user, assignedSkuId: skuId };
      },
    });
  }

  async removeLicense(args) {
    const user = String(args.user || "").trim();
    const skuId = String(args.skuId || "").trim();
    if (!user || !skuId) throw new PluginError("INVALID_INPUT", "Provide both user and skuId.");

    const body = { addLicenses: [], removeLicenses: [skuId] };
    return this.#runWrite({
      args,
      action: "remove_license",
      target: user,
      params: { user, skuId },
      whatWillChange: [`Remove license SKU ${skuId} from ${user} and return the seat to the tenant pool.`],
      whatWillNotChange: ["The user account will not be deleted; other assigned licenses remain untouched."],
      graphCalls: [
        { method: "POST", url: `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(user)}/assignLicense`, body },
      ],
      executeFn: async (tenant) => {
        await this.graph.request({
          tenant,
          accessLevel: "write",
          method: "POST",
          path: `/users/${encodeURIComponent(user)}/assignLicense`,
          body,
        });
        return { user, removedSkuId: skuId };
      },
    });
  }

  async addGroupMember(args) {
    const groupId = String(args.groupId || "").trim();
    const userId = String(args.userId || "").trim();
    if (!groupId || !userId) throw new PluginError("INVALID_INPUT", "Provide both groupId and userId (Entra user object ID).");

    const body = { "@odata.id": `https://graph.microsoft.com/v1.0/directoryObjects/${encodeURIComponent(userId)}` };
    return this.#runWrite({
      args,
      action: "add_group_member",
      target: `${userId} -> group:${groupId}`,
      params: { groupId, userId },
      whatWillChange: [`Add user ${userId} as a member of group ${groupId}.`],
      whatWillNotChange: ["Group settings, other members, and user licenses will not change."],
      graphCalls: [
        { method: "POST", url: `https://graph.microsoft.com/v1.0/groups/${encodeURIComponent(groupId)}/members/$ref`, body },
      ],
      executeFn: async (tenant) => {
        await this.graph.request({
          tenant,
          accessLevel: "write",
          method: "POST",
          path: `/groups/${encodeURIComponent(groupId)}/members/$ref`,
          body,
        });
        return { groupId, userId, added: true };
      },
    });
  }

  async removeGroupMember(args) {
    const groupId = String(args.groupId || "").trim();
    const userId = String(args.userId || "").trim();
    if (!groupId || !userId) throw new PluginError("INVALID_INPUT", "Provide both groupId and userId (Entra user object ID).");

    return this.#runWrite({
      args,
      action: "remove_group_member",
      target: `${userId} <- group:${groupId}`,
      params: { groupId, userId },
      whatWillChange: [`Remove user ${userId} from group ${groupId}.`],
      whatWillNotChange: ["The user account and the group itself will not be deleted."],
      graphCalls: [
        {
          method: "DELETE",
          url: `https://graph.microsoft.com/v1.0/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(userId)}/$ref`,
        },
      ],
      executeFn: async (tenant) => {
        await this.graph.request({
          tenant,
          accessLevel: "write",
          method: "DELETE",
          path: `/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(userId)}/$ref`,
        });
        return { groupId, userId, removed: true };
      },
    });
  }

  async resetPassword(args) {
    const user = String(args.user || "").trim();
    const forceChange = args.forceChangePasswordNextSignIn !== false;
    if (!user) throw new PluginError("INVALID_INPUT", "Provide a user UPN or user ID.");

    return this.#runWrite({
      args,
      action: "reset_password",
      target: user,
      params: { user, forceChangePasswordNextSignIn: forceChange },
      whatWillChange: [
        `Set a new generated temporary password for ${user}.`,
        forceChange
          ? "Force password change at next sign-in."
          : "Do not force password change at next sign-in.",
      ],
      whatWillNotChange: [
        "MFA registrations, licenses, and group memberships will not change.",
        "The temporary password will never be printed in chat or audit logs.",
      ],
      graphCalls: [
        {
          method: "PATCH",
          url: `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(user)}`,
          body: {
            passwordProfile: {
              forceChangePasswordNextSignIn: forceChange,
              password: "[GENERATED_AT_EXECUTION_REDACTED]",
            },
          },
        },
      ],
      executeFn: async (tenant) => {
        const tempPassword = generateTempPassword();
        await this.graph.request({
          tenant,
          accessLevel: "write",
          method: "PATCH",
          path: `/users/${encodeURIComponent(user)}`,
          body: {
            passwordProfile: {
              forceChangePasswordNextSignIn: forceChange,
              password: tempPassword,
            },
          },
        });
        return {
          user,
          passwordReset: true,
          forceChangePasswordNextSignIn: forceChange,
          passwordNote: "Password was updated in Entra ID and redacted from chat and audit logs per security policy.",
        };
      },
    });
  }

  async revokeSessions(args) {
    const user = String(args.user || "").trim();
    if (!user) throw new PluginError("INVALID_INPUT", "Provide a user UPN or user ID.");

    return this.#runWrite({
      args,
      action: "revoke_sessions",
      target: user,
      params: { user },
      whatWillChange: [
        `Invalidate all refresh tokens and active Microsoft 365 sign-in sessions for ${user}.`,
      ],
      whatWillNotChange: [
        "The user account stays enabled and password/MFA settings are unchanged.",
      ],
      graphCalls: [
        { method: "POST", url: `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(user)}/revokeSignInSessions`, body: {} },
      ],
      executeFn: async (tenant) => {
        await this.graph.request({
          tenant,
          accessLevel: "write",
          method: "POST",
          path: `/users/${encodeURIComponent(user)}/revokeSignInSessions`,
          body: {},
        });
        return { user, sessionsRevoked: true };
      },
    });
  }
}
