// breeze MCP server for Sysmate (clean-room implementation, Apache-2.0).
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createTokenCache, fail, normalizeBaseUrl, ok, requireEnv, safeFetchJson, withQuery } from "./lib/http.mjs";

const TOOLS = [
  {
    "name": "breeze_test_connection",
    "description": "Verify Breeze Partner API URL and key.",
    "inputSchema": {
      "type": "object",
      "properties": {},
      "additionalProperties": false
    }
  },
  {
    "name": "breeze_list_organizations",
    "description": "List organizations in Breeze RMM.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "limit": {
          "type": "number"
        },
        "cursor": {
          "type": "string"
        }
      },
      "additionalProperties": false
    }
  },
  {
    "name": "breeze_list_devices",
    "description": "List devices in Breeze RMM.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "organizationId": {
          "type": "string"
        },
        "limit": {
          "type": "number"
        },
        "cursor": {
          "type": "string"
        }
      },
      "additionalProperties": false
    }
  },
  {
    "name": "breeze_get_device",
    "description": "Get details for a single Breeze device.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "deviceId": {
          "type": "string"
        }
      },
      "required": [
        "deviceId"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "breeze_list_alerts",
    "description": "List alerts in Breeze RMM.",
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
      "additionalProperties": false
    }
  }
];

const getBaseUrl = (env = process.env) => normalizeBaseUrl(requireEnv(env, "BREEZE_BASE_URL"));

async function apiGet(path, params) {
  const base = getBaseUrl();
  const key = requireEnv(process.env, "BREEZE_PARTNER_API_KEY");
  return safeFetchJson(`${base}/api/v1/partner-api${withQuery(path, params)}`, {
    headers: { "X-API-Key": key },
  });
}

export async function handleTool(name, args) {
  switch (name) {
    case "breeze_test_connection": {
      const res = await apiGet("/organizations", { limit: 5 });
      return ok({ ok: true, sample: res });
    }
    case "breeze_list_organizations":
      return ok(await apiGet("/organizations", { limit: args.limit ?? 50, cursor: args.cursor }));
    case "breeze_list_devices":
      return ok(await apiGet("/devices", { organizationId: args.organizationId, limit: args.limit ?? 50, cursor: args.cursor }));
    case "breeze_get_device":
      return ok(await apiGet(`/devices/${encodeURIComponent(args.deviceId)}`));
    case "breeze_list_alerts":
      return ok(await apiGet("/alerts", { organizationId: args.organizationId, limit: args.limit ?? 50 }));
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

const server = new Server({ name: "breeze", version: "1.0.0" }, { capabilities: { tools: {} } });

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
