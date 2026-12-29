// cloudflare MCP server for Sysmate (clean-room implementation, Apache-2.0).
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createTokenCache, fail, normalizeBaseUrl, ok, requireEnv, safeFetchJson, withQuery } from "./lib/http.mjs";

const TOOLS = [
  {
    "name": "cloudflare_test_connection",
    "description": "Verify Cloudflare API token validity.",
    "inputSchema": {
      "type": "object",
      "properties": {},
      "additionalProperties": false
    }
  },
  {
    "name": "cloudflare_list_accounts",
    "description": "List accessible Cloudflare accounts.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "page": {
          "type": "number"
        },
        "per_page": {
          "type": "number"
        }
      },
      "additionalProperties": false
    }
  },
  {
    "name": "cloudflare_list_zones",
    "description": "List DNS zones.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "name": {
          "type": "string"
        },
        "account_id": {
          "type": "string"
        },
        "page": {
          "type": "number"
        },
        "per_page": {
          "type": "number"
        }
      },
      "additionalProperties": false
    }
  },
  {
    "name": "cloudflare_list_dns_records",
    "description": "List DNS records in a Cloudflare zone.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "zoneId": {
          "type": "string"
        },
        "type": {
          "type": "string"
        },
        "name": {
          "type": "string"
        },
        "per_page": {
          "type": "number"
        }
      },
      "required": [
        "zoneId"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "cloudflare_list_registrar_domains",
    "description": "List Cloudflare Registrar domains for an account.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "accountId": {
          "type": "string"
        }
      },
      "additionalProperties": false
    }
  },
  {
    "name": "cloudflare_list_zero_trust_lists",
    "description": "List Cloudflare Zero Trust / Gateway lists for an account.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "accountId": {
          "type": "string"
        }
      },
      "additionalProperties": false
    }
  }
];

const BASE = "https://api.cloudflare.com/client/v4";

async function apiGet(path, params) {
  const token = requireEnv(process.env, "CLOUDFLARE_API_TOKEN");
  return safeFetchJson(`${BASE}${withQuery(path, params)}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
}

const resolveAccount = (args) => {
  const id = (args.accountId || process.env.CLOUDFLARE_ACCOUNT_ID || "").trim();
  if (!id) throw new Error("Provide accountId or set CLOUDFLARE_ACCOUNT_ID.");
  return id;
};

export async function handleTool(name, args) {
  switch (name) {
    case "cloudflare_test_connection":
      return ok(await apiGet("/user/tokens/verify"));
    case "cloudflare_list_accounts":
      return ok(await apiGet("/accounts", { page: args.page, per_page: args.per_page ?? 50 }));
    case "cloudflare_list_zones":
      return ok(await apiGet("/zones", { name: args.name, "account.id": args.account_id, page: args.page, per_page: args.per_page ?? 50 }));
    case "cloudflare_list_dns_records":
      return ok(await apiGet(`/zones/${encodeURIComponent(args.zoneId)}/dns_records`, { type: args.type, name: args.name, per_page: args.per_page ?? 100 }));
    case "cloudflare_list_registrar_domains":
      return ok(await apiGet(`/accounts/${encodeURIComponent(resolveAccount(args))}/registrar/domains`));
    case "cloudflare_list_zero_trust_lists":
      return ok(await apiGet(`/accounts/${encodeURIComponent(resolveAccount(args))}/gateway/lists`));
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

const server = new Server({ name: "cloudflare", version: "1.0.0" }, { capabilities: { tools: {} } });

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
