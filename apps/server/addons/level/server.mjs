// level MCP server for Sysmate (clean-room implementation, Apache-2.0).
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createTokenCache, fail, normalizeBaseUrl, ok, requireEnv, safeFetchJson, withQuery } from "./lib/http.mjs";

const TOOLS = [
  {
    "name": "level_test_connection",
    "description": "Verify Level RMM API key.",
    "inputSchema": {
      "type": "object",
      "properties": {},
      "additionalProperties": false
    }
  },
  {
    "name": "level_list_groups",
    "description": "List device groups in Level.",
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
    "name": "level_list_devices",
    "description": "List devices in Level.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "group_id": {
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
    "name": "level_get_device",
    "description": "Get details for a single Level device.",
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
    "name": "level_list_alerts",
    "description": "List alerts in Level.",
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
  }
];

const getBaseUrl = (env = process.env) => normalizeBaseUrl(env.LEVEL_BASE_URL || "https://api.level.io/v2");

async function apiGet(path, params) {
  const base = getBaseUrl();
  const key = requireEnv(process.env, "LEVEL_API_KEY");
  return safeFetchJson(`${base}${withQuery(path, params)}`, {
    headers: { Authorization: key },
  });
}

export async function handleTool(name, args) {
  switch (name) {
    case "level_test_connection": {
      const res = await apiGet("/groups", { per_page: 5 });
      const items = Array.isArray(res?.data) ? res.data : Array.isArray(res) ? res : [];
      return ok({ ok: true, sampleCount: items.length, sample: items.slice(0, 3) });
    }
    case "level_list_groups":
      return ok(await apiGet("/groups", { page: args.page, per_page: args.per_page ?? 50 }));
    case "level_list_devices":
      return ok(await apiGet("/devices", { group_id: args.group_id, page: args.page, per_page: args.per_page ?? 50 }));
    case "level_get_device":
      return ok(await apiGet(`/devices/${encodeURIComponent(args.deviceId)}`));
    case "level_list_alerts":
      return ok(await apiGet("/alerts", { page: args.page, per_page: args.per_page ?? 50 }));
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

const server = new Server({ name: "level", version: "1.0.0" }, { capabilities: { tools: {} } });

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
