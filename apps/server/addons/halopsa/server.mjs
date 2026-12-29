// halopsa MCP server for Sysmate (clean-room implementation, Apache-2.0).
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createTokenCache, fail, normalizeBaseUrl, ok, requireEnv, safeFetchJson, withQuery } from "./lib/http.mjs";

const TOOLS = [
  {
    "name": "halopsa_test_connection",
    "description": "Verify HaloPSA OAuth2 credentials and list a sample of clients.",
    "inputSchema": {
      "type": "object",
      "properties": {},
      "additionalProperties": false
    }
  },
  {
    "name": "halopsa_list_clients",
    "description": "List clients/customers in HaloPSA.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "search": {
          "type": "string"
        },
        "count": {
          "type": "number"
        }
      },
      "additionalProperties": false
    }
  },
  {
    "name": "halopsa_list_sites",
    "description": "List sites in HaloPSA.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "client_id": {
          "type": "number"
        },
        "count": {
          "type": "number"
        }
      },
      "additionalProperties": false
    }
  },
  {
    "name": "halopsa_list_users",
    "description": "List users/contacts in HaloPSA.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "client_id": {
          "type": "number"
        },
        "search": {
          "type": "string"
        },
        "count": {
          "type": "number"
        }
      },
      "additionalProperties": false
    }
  },
  {
    "name": "halopsa_list_tickets",
    "description": "List tickets in HaloPSA.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "search": {
          "type": "string"
        },
        "open_only": {
          "type": "boolean"
        },
        "client_id": {
          "type": "number"
        },
        "count": {
          "type": "number"
        }
      },
      "additionalProperties": false
    }
  },
  {
    "name": "halopsa_get_ticket",
    "description": "Get one HaloPSA ticket by numeric ID.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "ticketId": {
          "type": "number"
        }
      },
      "required": [
        "ticketId"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "halopsa_list_assets",
    "description": "List assets in HaloPSA.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "client_id": {
          "type": "number"
        },
        "search": {
          "type": "string"
        },
        "count": {
          "type": "number"
        }
      },
      "additionalProperties": false
    }
  }
];

const getBaseUrl = (env = process.env) => normalizeBaseUrl(requireEnv(env, "HALOPSA_BASE_URL"));

const getToken = createTokenCache(async () => {
  const base = getBaseUrl();
  const clientId = requireEnv(process.env, "HALOPSA_CLIENT_ID");
  const clientSecret = requireEnv(process.env, "HALOPSA_CLIENT_SECRET");
  const tenant = (process.env.HALOPSA_TENANT ?? "").trim();
  const tokenUrl = withQuery(`${base}/auth/token`, tenant ? { tenant } : {});
  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: clientId,
    client_secret: clientSecret,
    scope: "all",
  });
  const data = await safeFetchJson(tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  return { token: data?.access_token, expiresInSeconds: Number(data?.expires_in || 300) };
});

async function apiGet(path, params) {
  const base = getBaseUrl();
  const token = await getToken();
  return safeFetchJson(`${base}/api${withQuery(path, params)}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
}

export async function handleTool(name, args) {
  switch (name) {
    case "halopsa_test_connection": {
      const res = await apiGet("/Client", { count: 5 });
      const clients = Array.isArray(res?.clients) ? res.clients : [];
      return ok({ ok: true, recordCount: res?.record_count ?? clients.length, sample: clients.slice(0, 3) });
    }
    case "halopsa_list_clients":
      return ok(await apiGet("/Client", { search: args.search, count: args.count ?? 50 }));
    case "halopsa_list_sites":
      return ok(await apiGet("/Site", { client_id: args.client_id, count: args.count ?? 50 }));
    case "halopsa_list_users":
      return ok(await apiGet("/Users", { client_id: args.client_id, search: args.search, count: args.count ?? 50 }));
    case "halopsa_list_tickets":
      return ok(await apiGet("/Tickets", { search: args.search, open_only: args.open_only, client_id: args.client_id, count: args.count ?? 50 }));
    case "halopsa_get_ticket":
      return ok(await apiGet(`/Tickets/${encodeURIComponent(String(args.ticketId))}`, { includedetails: true }));
    case "halopsa_list_assets":
      return ok(await apiGet("/Asset", { client_id: args.client_id, search: args.search, count: args.count ?? 50 }));
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

const server = new Server({ name: "halopsa", version: "1.0.0" }, { capabilities: { tools: {} } });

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
