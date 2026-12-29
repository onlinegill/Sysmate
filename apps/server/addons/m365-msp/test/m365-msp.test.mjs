import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EncryptedVault } from "../lib/vault.mjs";
import { AuditLog } from "../lib/audit-log.mjs";
import { TenantStore } from "../lib/tenant-store.mjs";
import { TokenProvider } from "../lib/auth.mjs";
import { GraphClient } from "../lib/graph-client.mjs";
import { ApprovalGate } from "../lib/approval-gate.mjs";
import { M365Actions, buildConsentUrls } from "../lib/actions.mjs";

const CONTOSO_ID = "11111111-1111-1111-1111-111111111111";
const FABRIKAM_ID = "22222222-2222-2222-2222-222222222222";

function makeHarness(mockRoutes) {
  const dir = mkdtempSync(join(tmpdir(), "m365-msp-test-"));
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || "GET", headers: init.headers || {}, body: init.body });
    const res = await mockRoutes(String(url), init, calls.length);
    return {
      ok: res.status >= 200 && res.status < 300,
      status: res.status,
      headers: {
        get: (k) => (res.headers ? res.headers[k.toLowerCase()] ?? null : null),
      },
      json: async () => res.body,
      text: async () => (res.body === undefined ? "" : JSON.stringify(res.body)),
    };
  };

  const env = {
    M365_READ_CLIENT_ID: "read-app-id",
    M365_READ_CLIENT_SECRET: "super-secret-read-value",
    M365_WRITE_CLIENT_ID: "write-app-id",
    M365_WRITE_CLIENT_SECRET: "super-secret-write-value",
    M365_GDAP_CLIENT_ID: "gdap-app-id",
    M365_GDAP_CLIENT_SECRET: "super-secret-gdap-value",
  };

  const vault = new EncryptedVault(dir);
  const auditLog = new AuditLog(dir);
  const tenantStore = new TenantStore(dir, vault);
  const tokenProvider = new TokenProvider({ env, vault, fetchImpl });
  const graphClient = new GraphClient({
    tokenProvider,
    fetchImpl,
    maxRetries: 2,
    baseDelayMs: 1,
    sleepImpl: async () => {},
  });
  const approvalGate = new ApprovalGate({ approvers: ["Admin", "Approver"] });
  const actions = new M365Actions({ tenantStore, graphClient, approvalGate, auditLog, env });

  return { dir, calls, vault, auditLog, tenantStore, actions, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("Tenant registry CRUD, encrypted vault, and strict single-tenant selection", async () => {
  const h = makeHarness(async () => ({ status: 200, body: {} }));
  try {
    await h.actions.tenantAdd({
      displayName: "Contoso Ltd",
      tenantId: CONTOSO_ID,
      primaryDomain: "contoso.com",
      authMethod: "app_client_credentials",
    });
    await h.actions.tenantAdd({
      displayName: "Fabrikam Inc",
      tenantId: FABRIKAM_ID,
      primaryDomain: "fabrikam.com",
      authMethod: "gdap_delegated",
      gdapRefreshToken: "refresh-secret-token-xyz",
    });

    // Verify encrypted vault does not store plaintext refresh token
    const rawVault = readFileSync(join(h.dir, "secrets.enc"), "utf8");
    assert.equal(rawVault.includes("refresh-secret-token-xyz"), false);
    assert.equal(h.vault.get(`gdap.refresh.${FABRIKAM_ID}`), "refresh-secret-token-xyz");

    // No default tenant / no multi-tenant allowed
    assert.throws(() => h.tenantStore.resolveSingle(""), /No tenant was selected/);
    assert.throws(() => h.tenantStore.resolveSingle(["Contoso Ltd", "Fabrikam Inc"]), /Only one tenant/);
    assert.throws(() => h.tenantStore.resolveSingle("Contoso Ltd, Fabrikam Inc"), /Wildcards or multiple/);
    assert.throws(() => h.tenantStore.resolveSingle("all"), /Wildcards or multiple/);

    // Rename & disable
    await h.actions.tenantRename({ tenant: "Contoso Ltd", newDisplayName: "Contoso Holdings" });
    await h.actions.tenantSetStatus({ tenant: "Contoso Holdings" }, "disabled");
    assert.throws(() => h.tenantStore.resolveSingle("Contoso Holdings"), /currently disabled/);

    // Re-enable & remove
    await h.actions.tenantSetStatus({ tenant: "Contoso Holdings" }, "active");
    const removed = await h.actions.tenantRemove({ tenant: "Fabrikam Inc" });
    assert.equal(removed.ok, true);
    assert.equal(h.vault.has(`gdap.refresh.${FABRIKAM_ID}`), false);
  } finally {
    h.cleanup();
  }
});

test("Verify tenant blocks writes on mismatch and allows dry_run/propose/execute on match", async () => {
  let orgDomain = "wrongdomain.com";
  const h = makeHarness(async (url, init) => {
    if (url.includes("/oauth2/v2.0/token")) {
      const isWrite = String(init.body || "").includes("write-app-id");
      return { status: 200, body: { access_token: isWrite ? "tok-write" : "tok-read", expires_in: 3600 } };
    }
    if (url.includes("/organization")) {
      return {
        status: 200,
        body: { value: [{ id: CONTOSO_ID, displayName: "Contoso Ltd", verifiedDomains: [{ name: orgDomain, isDefault: true }] }] },
      };
    }
    if (url.includes("/revokeSignInSessions")) {
      return { status: 200, body: { value: true } };
    }
    if (init.method === "PATCH" && url.includes("/users/")) {
      return { status: 204 };
    }
    return { status: 200, body: { value: [] } };
  });

  try {
    await h.actions.tenantAdd({
      displayName: "Contoso Ltd",
      tenantId: CONTOSO_ID,
      primaryDomain: "contoso.com",
    });

    // Mismatch must stop verify and writes
    await assert.rejects(() => h.actions.verifyTenant({ tenant: "Contoso Ltd" }), /Verification failed/);
    await assert.rejects(
      () => h.actions.disableUser({ tenant: "Contoso Ltd", user: "alex@contoso.com", mode: "dry_run" }),
      /Verification failed/,
    );

    // Fix live domain -> verify succeeds
    orgDomain = "contoso.com";
    const verified = await h.actions.verifyTenant({ tenant: "Contoso Ltd" });
    assert.equal(verified.ok, true);
    assert.equal(verified.data.verified, true);

    // Dry run shows exact Graph calls without executing writes
    const dry = await h.actions.disableUser({ tenant: "Contoso Ltd", user: "alex@contoso.com", mode: "dry_run" });
    assert.equal(dry.ok, true);
    assert.equal(dry.mode, "dry_run");
    assert.equal(dry.data.graphCalls.length, 2);

    // Propose creates single-use approvalId
    const proposal = await h.actions.disableUser({ tenant: "Contoso Ltd", user: "alex@contoso.com", mode: "propose" });
    assert.equal(proposal.ok, true);
    assert.equal(proposal.data.confirmationSummary.tenant, "Contoso Ltd (contoso.com)");
    const { approvalId } = proposal.data;

    // Relayed approval rejected
    await assert.rejects(
      () => h.actions.disableUser({
        tenant: "Contoso Ltd",
        user: "alex@contoso.com",
        mode: "execute",
        approvalId,
        approvedBy: "Admin",
        approvalDirect: false,
      }),
      /direct Yes/,
    );

    // Unauthorized approver rejected
    await assert.rejects(
      () => h.actions.disableUser({
        tenant: "Contoso Ltd",
        user: "alex@contoso.com",
        mode: "execute",
        approvalId,
        approvedBy: "RandomUser",
        approvalDirect: true,
      }),
      /not an authorized approver/,
    );

    // Valid direct Yes from Admin succeeds and uses WRITE token
    const exec = await h.actions.disableUser({
      tenant: "Contoso Ltd",
      user: "alex@contoso.com",
      mode: "execute",
      approvalId,
      approvedBy: "Admin",
      approvalDirect: true,
      requestedBy: "assistant",
    });
    assert.equal(exec.ok, true);
    assert.equal(exec.data.accountEnabled, false);
    const patchCall = h.calls.find((c) => c.method === "PATCH");
    assert.equal(patchCall.headers.Authorization, "Bearer tok-write");

    // Replaying the same approvalId fails
    await assert.rejects(
      () => h.actions.disableUser({
        tenant: "Contoso Ltd",
        user: "alex@contoso.com",
        mode: "execute",
        approvalId,
        approvedBy: "Admin",
        approvalDirect: true,
      }),
      /invalid, already used, or expired/,
    );
  } finally {
    h.cleanup();
  }
});

test("Graph 429 retry/backoff, pagination, plain-language errors, and password redaction in audit log", async () => {
  let userCalls = 0;
  const h = makeHarness(async (url, init) => {
    if (url.includes("/oauth2/v2.0/token")) {
      return { status: 200, body: { access_token: "tok-secret-bearer", expires_in: 3600 } };
    }
    if (url.includes("/organization")) {
      return {
        status: 200,
        body: { value: [{ id: CONTOSO_ID, displayName: "Contoso Ltd", verifiedDomains: [{ name: "contoso.com", isDefault: true }] }] },
      };
    }
    if (url.includes("/users?$select=") && !url.includes("page=2")) {
      userCalls += 1;
      if (userCalls === 1) {
        return { status: 429, headers: { "retry-after": "0" }, body: { error: { code: "TooManyRequests" } } };
      }
      return {
        status: 200,
        body: {
          value: [{ id: "u1", displayName: "Alice", userPrincipalName: "alice@contoso.com" }],
          "@odata.nextLink": "/users?$select=id&page=2",
        },
      };
    }
    if (url.includes("page=2")) {
      return {
        status: 200,
        body: { value: [{ id: "u2", displayName: "Bob", userPrincipalName: "bob@contoso.com" }] },
      };
    }
    if (init.method === "PATCH" && url.includes("/users/alice")) {
      return { status: 204 };
    }
    if (url.includes("/users/missing")) {
      return { status: 404, body: { error: { code: "Request_ResourceNotFound", message: "Raw Graph 404" } } };
    }
    return { status: 200, body: { value: [] } };
  });

  try {
    await h.actions.tenantAdd({ displayName: "Contoso Ltd", tenantId: CONTOSO_ID, primaryDomain: "contoso.com" });
    await h.actions.verifyTenant({ tenant: "Contoso Ltd" });

    // Pagination + 429 retry
    const list = await h.actions.listUsers({ tenant: "Contoso Ltd" });
    assert.equal(list.ok, true);
    assert.equal(list.data.count, 2);
    assert.equal(userCalls, 2);

    // Plain-language error mapping (no raw Graph message leaked)
    await assert.rejects(
      () => h.actions.getUser({ tenant: "Contoso Ltd", user: "missing@contoso.com" }),
      (err) => err.code === "NOT_FOUND" && !err.message.includes("Raw Graph 404"),
    );

    // Password reset never leaks password or bearer token into response or audit log
    const prop = await h.actions.resetPassword({ tenant: "Contoso Ltd", user: "alice@contoso.com", mode: "propose" });
    const exec = await h.actions.resetPassword({
      tenant: "Contoso Ltd",
      user: "alice@contoso.com",
      mode: "execute",
      approvalId: prop.data.approvalId,
      approvedBy: "Approver",
      approvalDirect: true,
    });
    assert.equal(exec.ok, true);
    const auditRaw = readFileSync(join(h.dir, "audit.jsonl"), "utf8");
    assert.equal(auditRaw.includes("tok-secret-bearer"), false);
    assert.equal(auditRaw.includes("super-secret"), false);
    const recent = await h.actions.auditRecent({ tenant: "Contoso Ltd", limit: 10 });
    assert.equal(recent.ok, true);
    assert.ok(recent.data.count >= 2);
  } finally {
    h.cleanup();
  }
});

test("Multi-tenant UI flows: add two, isolate rename/disable/remove, consent URLs, and no secret leaks", async () => {
  let orgDomain = "mismatch-domain";
  const h = makeHarness(async (url) => {
    if (url.includes("/oauth2/v2.0/token")) {
      return { status: 200, body: { access_token: "tok-ui-secret", expires_in: 3600 } };
    }
    if (url.includes("/organization")) {
      return {
        status: 200,
        body: { value: [{ id: CONTOSO_ID, displayName: "Contoso Ltd", verifiedDomains: [{ name: orgDomain, isDefault: true }] }] },
      };
    }
    if (url.includes("/users?$select=")) {
      return {
        status: 200,
        body: {
          value: [
            { id: "u1", displayName: "Alice", userPrincipalName: "alice@contoso.com" },
            { id: "u2", displayName: "Bob", userPrincipalName: "bob@contoso.com" },
          ],
        },
      };
    }
    return { status: 200, body: { value: [] } };
  });

  try {
    await h.actions.tenantAdd({
      displayName: "Contoso Ltd",
      tenantId: CONTOSO_ID,
      primaryDomain: "contoso.com",
      authMethod: "app_client_credentials",
    });
    await h.actions.tenantAdd({
      displayName: "Fabrikam Inc",
      tenantId: FABRIKAM_ID,
      primaryDomain: "fabrikam.com",
      authMethod: "gdap_delegated",
      gdapRefreshToken: "gdap-ui-secret-token-999",
    });

    const listBoth = await h.actions.tenantList();
    assert.equal(listBoth.ok, true);
    assert.equal(listBoth.data.tenants.length, 2);
    assert.deepEqual(
      listBoth.data.tenants.map((t) => t.displayName).sort(),
      ["Contoso Ltd", "Fabrikam Inc"],
    );

    const pageCfg = await h.actions.getPageConfig();
    assert.equal(pageCfg.ok, true);
    assert.equal(pageCfg.data.readClientId, "read-app-id");
    assert.equal(pageCfg.data.writeClientId, "write-app-id");
    assert.equal(pageCfg.data.hasReadSecret, true);
    assert.equal(pageCfg.data.hasWriteSecret, true);
    assert.equal(pageCfg.data.hasGdapSecret, true);
    const pageCfgJson = JSON.stringify(pageCfg);
    assert.equal(pageCfgJson.includes("super-secret-read-value"), false);
    assert.equal(pageCfgJson.includes("super-secret-write-value"), false);
    assert.equal(pageCfgJson.includes("super-secret-gdap-value"), false);

    const listJson = JSON.stringify(listBoth);
    assert.equal(listJson.includes("gdap-ui-secret-token-999"), false);
    assert.equal(listJson.includes("super-secret"), false);
    const fabrikamRow = listBoth.data.tenants.find((t) => t.tenantId === FABRIKAM_ID);
    assert.equal(fabrikamRow.hasGdapRefreshToken, true);

    const consent = await h.actions.getConsentUrls({ tenant: CONTOSO_ID });
    assert.equal(consent.ok, true);
    assert.ok(consent.data.readConsentUrl.endsWith(`/${CONTOSO_ID}/adminconsent?client_id=read-app-id`));
    assert.ok(consent.data.writeConsentUrl.endsWith(`/${CONTOSO_ID}/adminconsent?client_id=write-app-id`));
    assert.equal(JSON.stringify(consent).includes("super-secret"), false);
    const missingIds = buildConsentUrls({ tenantId: CONTOSO_ID, readClientId: "", writeClientId: "" });
    assert.equal(missingIds.read, null);
    assert.equal(missingIds.write, null);

    await h.actions.tenantRename({ tenant: CONTOSO_ID, newDisplayName: "Contoso Global" });
    await h.actions.tenantSetStatus({ tenant: CONTOSO_ID }, "disabled");
    const afterEdit = await h.actions.tenantList();
    const contosoAfter = afterEdit.data.tenants.find((t) => t.tenantId === CONTOSO_ID);
    const fabrikamAfter = afterEdit.data.tenants.find((t) => t.tenantId === FABRIKAM_ID);
    assert.equal(contosoAfter.displayName, "Contoso Global");
    assert.equal(contosoAfter.status, "disabled");
    assert.equal(fabrikamAfter.displayName, "Fabrikam Inc");
    assert.equal(fabrikamAfter.status, "active");

    await h.actions.tenantSetStatus({ tenant: CONTOSO_ID }, "active");
    await assert.rejects(() => h.actions.verifyTenant({ tenant: CONTOSO_ID }), /Verification failed/);
    const failedRow = (await h.actions.tenantList()).data.tenants.find((t) => t.tenantId === CONTOSO_ID);
    assert.equal(failedRow.lastVerifiedResult, "failed");
    assert.ok(failedRow.lastVerifiedError);

    orgDomain = "contoso.com";
    await h.actions.verifyTenant({ tenant: CONTOSO_ID });
    await h.actions.listUsers({ tenant: CONTOSO_ID });
    const okRow = (await h.actions.tenantList()).data.tenants.find((t) => t.tenantId === CONTOSO_ID);
    assert.equal(okRow.lastVerifiedResult, "verified");
    assert.equal(okRow.lastUserCount, 2);
    assert.ok(okRow.lastUserCountAt);

    await h.actions.tenantRemove({ tenant: CONTOSO_ID });
    const afterRemove = await h.actions.tenantList();
    assert.equal(afterRemove.data.tenants.length, 1);
    assert.equal(afterRemove.data.tenants[0].tenantId, FABRIKAM_ID);
  } finally {
    h.cleanup();
  }
});

test("Tenant identity: aliases lookup, legacy migration, multi-domain verify, and non-tenant domain search", async () => {
  const seenFilters = [];
  const h = makeHarness(async (url) => {
    if (url.includes("/oauth2/v2.0/token")) {
      return { status: 200, body: { access_token: "tok-id-test", expires_in: 3600 } };
    }
    if (url.includes("/organization")) {
      return {
        status: 200,
        body: {
          value: [
            {
              id: CONTOSO_ID,
              displayName: "Contoso Ltd",
              verifiedDomains: [
                { name: "contoso.com", isDefault: true, isInitial: false },
                { name: "contoso.onmicrosoft.com", isDefault: false, isInitial: true },
              ],
            },
          ],
        },
      };
    }
    if (url.includes("/users?$select=")) {
      const m = url.match(/\$filter=([^&]+)/);
      if (m) seenFilters.push(decodeURIComponent(m[1]));
      return {
        status: 200,
        body: {
          value: [
            { id: "u-alex", displayName: "Alex Rivera", userPrincipalName: "alex@contoso.com", mail: "alex@contoso.com" },
          ],
        },
      };
    }
    return { status: 200, body: { value: [] } };
  });

  try {
    // Migration safety: legacy record without aliases or verifiedDomains loads cleanly
    const legacy = [
      {
        displayName: "Contoso Ltd",
        tenantId: CONTOSO_ID,
        primaryDomain: "contoso.com",
        authMethod: "app_client_credentials",
        status: "active",
        lastVerifiedAt: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(h.dir, "tenants.json"), JSON.stringify(legacy, null, 2));

    const loaded = (await h.actions.tenantList()).data.tenants[0];
    assert.deepEqual(loaded.aliases, []);
    assert.deepEqual(loaded.verifiedDomains, []);

    // Set aliases and resolve case-insensitively by alias
    await h.actions.tenantSetAliases({ tenant: "Contoso Ltd", aliases: ["Contoso", "CTL", "ctl"] });
    const byAlias = h.tenantStore.resolveSingle("cTl");
    assert.equal(byAlias.tenantId, CONTOSO_ID);
    assert.deepEqual(byAlias.aliases, ["Contoso", "CTL"]);

    // Verify stores ALL verified domains with isDefault / isInitial
    const verified = await h.actions.verifyTenant({ tenant: "CONTOSO" });
    assert.equal(verified.ok, true);
    assert.equal(verified.tenant.name, "Contoso Ltd");
    assert.equal(verified.data.verifiedDomains.length, 2);
    assert.ok(verified.summary.includes("Contoso Ltd"));
    assert.ok(verified.summary.includes("contoso.com (default)"));
    assert.ok(verified.summary.includes("contoso.onmicrosoft.com"));

    // Primary domain selectable from verified list; rejects unverified domain
    await assert.rejects(
      () => h.actions.tenantSetPrimaryDomain({ tenant: "CTL", primaryDomain: "fabrikam.example" }),
      /not in Contoso Ltd's verified domains/,
    );
    const updatedPrimary = await h.actions.tenantSetPrimaryDomain({
      tenant: "CTL",
      primaryDomain: "contoso.onmicrosoft.com",
    });
    assert.equal(updatedPrimary.tenant.domain, "contoso.onmicrosoft.com");

    // Search for an address at a non-tenant domain returns not-in-tenant shape AND still searches local part
    const search = await h.actions.searchUsers({ tenant: "ctl", query: "alex@fabrikam.example" });
    assert.equal(search.ok, true);
    assert.equal(search.tenant.name, "Contoso Ltd");
    assert.equal(search.data.domainCheck.inTenant, false);
    assert.equal(search.data.domainCheck.queriedDomain, "fabrikam.example");
    assert.deepEqual(search.data.domainCheck.verifiedDomains, ["contoso.com", "contoso.onmicrosoft.com"]);
    assert.ok(search.data.domainCheck.note.includes("not in this Microsoft 365 tenant"));
    assert.ok(search.data.domainCheck.note.includes("Google Workspace"));
    assert.equal(search.data.domainCheck.note.includes("not real"), false);
    assert.equal(search.data.count, 1);
    assert.ok(seenFilters[0].includes("startswith(userPrincipalName,'alex')"));
  } finally {
    h.cleanup();
  }
});
