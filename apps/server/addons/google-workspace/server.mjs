// Multi-tenant Google Workspace MCP server for Sysmate (clean-room, Apache-2.0).
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { fail, ok, safeFetchJson, withQuery } from "./lib/http.mjs";
import { GwsTenantStore } from "./lib/registry.mjs";

const BASE = "https://admin.googleapis.com/admin/directory/v1";

const TENANT_PROP = {
  type: "string",
  description: "Customer tenant name, primary domain, alias, or ID (required when multiple tenants are registered).",
};

const TOOLS = [
  {
    name: "gws_tenant_list",
    description: "List registered Google Workspace customer tenants (never returns credentials).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "gws_tenant_add",
    description: "Register a Google Workspace customer tenant with encrypted per-tenant credentials.",
    inputSchema: {
      type: "object",
      properties: {
        displayName: { type: "string" },
        primaryDomain: { type: "string" },
        customerId: { type: "string", description: "Defaults to my_customer." },
        aliases: { type: "array", items: { type: "string" } },
        accessToken: { type: "string" },
        clientId: { type: "string" },
        clientSecret: { type: "string" },
        refreshToken: { type: "string" },
      },
      required: ["displayName", "primaryDomain"],
      additionalProperties: false,
    },
  },
  {
    name: "gws_tenant_remove",
    description: "Remove a registered Google Workspace customer tenant and its encrypted credentials.",
    inputSchema: {
      type: "object",
      properties: { tenant: TENANT_PROP },
      required: ["tenant"],
      additionalProperties: false,
    },
  },
  {
    name: "gws_test_connection",
    description: "Verify Google Workspace Admin Directory credentials for one tenant.",
    inputSchema: { type: "object", properties: { tenant: TENANT_PROP }, additionalProperties: false },
  },
  {
    name: "gws_list_users",
    description: "List users in one Google Workspace tenant.",
    inputSchema: {
      type: "object",
      properties: { tenant: TENANT_PROP, query: { type: "string" }, maxResults: { type: "number" }, pageToken: { type: "string" } },
      additionalProperties: false,
    },
  },
  {
    name: "gws_get_user",
    description: "Get one Google Workspace user by email or ID.",
    inputSchema: {
      type: "object",
      properties: { tenant: TENANT_PROP, userKey: { type: "string" } },
      required: ["userKey"],
      additionalProperties: false,
    },
  },
  {
    name: "gws_list_groups",
    description: "List groups in one Google Workspace tenant.",
    inputSchema: {
      type: "object",
      properties: { tenant: TENANT_PROP, maxResults: { type: "number" }, pageToken: { type: "string" } },
      additionalProperties: false,
    },
  },
  {
    name: "gws_list_domains",
    description: "List verified domains in one Google Workspace tenant.",
    inputSchema: { type: "object", properties: { tenant: TENANT_PROP }, additionalProperties: false },
  },
  {
    name: "gws_list_chromeos_devices",
    description: "List ChromeOS devices in one Google Workspace tenant.",
    inputSchema: {
      type: "object",
      properties: { tenant: TENANT_PROP, maxResults: { type: "number" }, pageToken: { type: "string" } },
      additionalProperties: false,
    },
  },
  {
    name: "gws_list_mobile_devices",
    description: "List mobile devices in one Google Workspace tenant.",
    inputSchema: {
      type: "object",
      properties: { tenant: TENANT_PROP, maxResults: { type: "number" }, pageToken: { type: "string" } },
      additionalProperties: false,
    },
  },
];

const tokenCache = new Map();

async function getBearerFor(cacheKey, creds, fetchImpl) {
  if (creds.accessToken) return creds.accessToken;
  const hit = tokenCache.get(cacheKey);
  if (hit && Date.now() < hit.expiresAt - 30_000) return hit.token;
  if (!creds.clientId || !creds.clientSecret || !creds.refreshToken) {
    throw new Error("Missing Google Workspace OAuth credentials (need accessToken or clientId+clientSecret+refreshToken).");
  }
  const body = new URLSearchParams({
    client_id: creds.clientId,
    client_secret: creds.clientSecret,
    refresh_token: creds.refreshToken,
    grant_type: "refresh_token",
  });
  const data = await safeFetchJson("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
    fetchImpl,
  });
  if (!data?.access_token) throw new Error("Google OAuth token endpoint returned no access_token.");
  tokenCache.set(cacheKey, { token: data.access_token, expiresAt: Date.now() + Number(data.expires_in || 300) * 1000 });
  return data.access_token;
}

function getContext(store, tenantRef, env) {
  const registered = store.list();
  if (registered.length > 0 || (tenantRef && String(tenantRef).trim().toLowerCase() !== "default")) {
    const tenant = store.resolve(tenantRef);
    return {
      cacheKey: `tenant:${tenant.id}`,
      label: `${tenant.displayName} (${tenant.primaryDomain})`,
      customerId: tenant.customerId || "my_customer",
      creds: store.credentials(tenant.id),
    };
  }
  // Legacy single-tenant env fallback
  const creds = {
    accessToken: (env.GWS_ACCESS_TOKEN ?? "").trim(),
    clientId: (env.GWS_CLIENT_ID ?? "").trim(),
    clientSecret: (env.GWS_CLIENT_SECRET ?? "").trim(),
    refreshToken: (env.GWS_REFRESH_TOKEN ?? "").trim(),
  };
  if (!creds.accessToken && !(creds.clientId && creds.clientSecret && creds.refreshToken)) {
    throw new Error("No Google Workspace tenants registered. Use gws_tenant_add or set GWS_* credentials in Settings → Add-ons → Google Workspace.");
  }
  return {
    cacheKey: "env:default",
    label: "default",
    customerId: (env.GWS_CUSTOMER_ID || "my_customer").trim(),
    creds,
  };
}

export async function handleTool(name, args = {}, { env = process.env, fetchImpl = fetch } = {}) {
  const store = new GwsTenantStore({ dataDir: env.GWS_DATA_DIR || undefined, masterKeyHex: env.GWS_VAULT_MASTER_KEY || undefined });
  switch (name) {
    case "gws_tenant_list":
      return ok({ count: store.list().length, tenants: store.list() });
    case "gws_tenant_add":
      return ok(store.add(args));
    case "gws_tenant_remove":
      return ok(store.remove(args.tenant));
    default:
      break;
  }

  const ctx = getContext(store, args.tenant, env);
  const apiGet = async (path, params) => {
    const token = await getBearerFor(ctx.cacheKey, ctx.creds, fetchImpl);
    return safeFetchJson(`${BASE}${withQuery(path, params)}`, {
      headers: { Authorization: `Bearer ${token}` },
      fetchImpl,
    });
  };
  const cid = ctx.customerId;

  switch (name) {
    case "gws_test_connection": {
      const res = await apiGet(`/customer/${encodeURIComponent(cid)}/domains`);
      const domains = Array.isArray(res?.domains) ? res.domains : [];
      return ok({ ok: true, tenant: ctx.label, domainCount: domains.length, domains });
    }
    case "gws_list_users":
      return ok({ tenant: ctx.label, ...(await apiGet("/users", { customer: cid, query: args.query, maxResults: args.maxResults ?? 50, pageToken: args.pageToken })) });
    case "gws_get_user":
      return ok({ tenant: ctx.label, user: await apiGet(`/users/${encodeURIComponent(args.userKey)}`) });
    case "gws_list_groups":
      return ok({ tenant: ctx.label, ...(await apiGet("/groups", { customer: cid, maxResults: args.maxResults ?? 50, pageToken: args.pageToken })) });
    case "gws_list_domains":
      return ok({ tenant: ctx.label, ...(await apiGet(`/customer/${encodeURIComponent(cid)}/domains`)) });
    case "gws_list_chromeos_devices":
      return ok({ tenant: ctx.label, ...(await apiGet(`/customer/${encodeURIComponent(cid)}/devices/chromeos`, { maxResults: args.maxResults ?? 50, pageToken: args.pageToken })) });
    case "gws_list_mobile_devices":
      return ok({ tenant: ctx.label, ...(await apiGet(`/customer/${encodeURIComponent(cid)}/devices/mobile`, { maxResults: args.maxResults ?? 50, pageToken: args.pageToken })) });
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

const server = new Server({ name: "google-workspace", version: "2.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  try {
    return await handleTool(request.params.name, request.params.arguments ?? {});
  } catch (err) {
    return fail(err);
  }
});

if (import.meta.url === `file://${process.argv[1]}`) {
  await server.connect(new StdioServerTransport());
}
