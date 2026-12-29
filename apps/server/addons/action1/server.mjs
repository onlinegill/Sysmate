// action1 MCP server for Sysmate (clean-room implementation, Apache-2.0).
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createTokenCache, fail, normalizeBaseUrl, ok, requireEnv, safeFetchJson, withQuery } from "./lib/http.mjs";

const TOOLS = [
  {
    "name": "action1_test_connection",
    "description": "Verify Action1 API credentials and return accessible organizations count.",
    "inputSchema": {
      "type": "object",
      "properties": {},
      "additionalProperties": false
    }
  },
  {
    "name": "action1_list_organizations",
    "description": "List Action1 organizations visible to this API client.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "limit": {
          "type": "number",
          "description": "Max items (default 100)."
        }
      },
      "additionalProperties": false
    }
  },
  {
    "name": "action1_list_endpoints",
    "description": "List managed endpoints in an Action1 organization.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "organizationId": {
          "type": "string"
        },
        "limit": {
          "type": "number"
        },
        "from": {
          "type": "number"
        }
      },
      "required": [
        "organizationId"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "action1_get_endpoint",
    "description": "Get details for a single Action1 endpoint.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "organizationId": {
          "type": "string"
        },
        "endpointId": {
          "type": "string"
        }
      },
      "required": [
        "organizationId",
        "endpointId"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "action1_list_alerts",
    "description": "List open alerts in an Action1 organization.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "organizationId": {
          "type": "string"
        },
        "limit": {
          "type": "number"
        }
      },
      "required": [
        "organizationId"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "action1_list_missing_updates",
    "description": "List missing OS/software updates for an Action1 organization.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "organizationId": {
          "type": "string"
        },
        "limit": {
          "type": "number"
        }
      },
      "required": [
        "organizationId"
      ],
      "additionalProperties": false
    }
  }
];

const getBaseUrl = (env = process.env) =>
  normalizeBaseUrl(env.ACTION1_BASE_URL || "https://app.action1.com/api/3.0");

const getToken = createTokenCache(async () => {
  const base = getBaseUrl();
  const clientId = requireEnv(process.env, "ACTION1_CLIENT_ID");
  const clientSecret = requireEnv(process.env, "ACTION1_CLIENT_SECRET");
  const body = new URLSearchParams({ client_id: clientId, client_secret: clientSecret });
  const data = await safeFetchJson(`${base}/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  return { token: data?.access_token, expiresInSeconds: Number(data?.expires_in || 300) };
});

async function apiGet(path, params) {
  const base = getBaseUrl();
  const token = await getToken();
  return safeFetchJson(`${base}${withQuery(path, params)}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
}

export async function handleTool(name, args) {
  switch (name) {
    case "action1_test_connection": {
      const res = await apiGet("/organizations", { limit: 10 });
      const items = Array.isArray(res?.items) ? res.items : Array.isArray(res) ? res : [];
      return ok({ ok: true, organizationCount: res?.total_items ?? items.length, sample: items.slice(0, 3) });
    }
    case "action1_list_organizations":
      return ok(await apiGet("/organizations", { limit: args.limit ?? 100 }));
    case "action1_list_endpoints":
      return ok(await apiGet(`/endpoints/managed/${encodeURIComponent(args.organizationId)}`, { limit: args.limit ?? 100, from: args.from }));
    case "action1_get_endpoint":
      return ok(await apiGet(`/endpoints/managed/${encodeURIComponent(args.organizationId)}/${encodeURIComponent(args.endpointId)}`));
    case "action1_list_alerts":
      return ok(await apiGet(`/alerts/${encodeURIComponent(args.organizationId)}`, { limit: args.limit ?? 100 }));
    case "action1_list_missing_updates":
      return ok(await apiGet(`/endpoints/managed/${encodeURIComponent(args.organizationId)}/missing-updates`, { limit: args.limit ?? 100 }));
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

const server = new Server({ name: "action1", version: "1.0.0" }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params;
  try {
    return await handleTool(name, args ?? {});
  } catch (err) {
    return fail(err);
  }
});

if (import.meta.url === `file://${process.argv[1]}`) {
  await server.connect(new StdioServerTransport());
}
