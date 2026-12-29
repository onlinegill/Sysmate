// unifi MCP server for Sysmate (clean-room implementation, Apache-2.0).
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createTokenCache, fail, normalizeBaseUrl, ok, requireEnv, safeFetchJson, withQuery } from "./lib/http.mjs";

const TOOLS = [
  {
    "name": "unifi_test_connection",
    "description": "Verify UniFi Site Manager API key.",
    "inputSchema": {
      "type": "object",
      "properties": {},
      "additionalProperties": false
    }
  },
  {
    "name": "unifi_list_hosts",
    "description": "List UniFi consoles/hosts.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "pageSize": {
          "type": "number"
        },
        "nextToken": {
          "type": "string"
        }
      },
      "additionalProperties": false
    }
  },
  {
    "name": "unifi_list_sites",
    "description": "List UniFi sites.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "pageSize": {
          "type": "number"
        },
        "nextToken": {
          "type": "string"
        }
      },
      "additionalProperties": false
    }
  },
  {
    "name": "unifi_list_devices",
    "description": "List UniFi devices across sites.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "hostIds": {
          "type": "string",
          "description": "Optional comma-separated host IDs."
        },
        "pageSize": {
          "type": "number"
        },
        "nextToken": {
          "type": "string"
        }
      },
      "additionalProperties": false
    }
  },
  {
    "name": "unifi_get_isp_metrics",
    "description": "List ISP metrics across UniFi sites.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "type": {
          "type": "string",
          "description": "5m or 1h (default 1h)."
        }
      },
      "additionalProperties": false
    }
  }
];

const getBaseUrl = (env = process.env) => normalizeBaseUrl(env.UNIFI_BASE_URL || "https://api.ui.com");

async function apiGet(path, params) {
  const base = getBaseUrl();
  const key = requireEnv(process.env, "UNIFI_API_KEY");
  return safeFetchJson(`${base}${withQuery(path, params)}`, {
    headers: { "X-API-KEY": key },
  });
}

export async function handleTool(name, args) {
  switch (name) {
    case "unifi_test_connection": {
      const res = await apiGet("/v1/hosts", { pageSize: 5 });
      const items = Array.isArray(res?.data) ? res.data : [];
      return ok({ ok: true, sampleCount: items.length, sample: items.slice(0, 3) });
    }
    case "unifi_list_hosts":
      return ok(await apiGet("/v1/hosts", { pageSize: args.pageSize ?? 50, nextToken: args.nextToken }));
    case "unifi_list_sites":
      return ok(await apiGet("/v1/sites", { pageSize: args.pageSize ?? 50, nextToken: args.nextToken }));
    case "unifi_list_devices":
      return ok(await apiGet("/v1/devices", { hostIds: args.hostIds, pageSize: args.pageSize ?? 50, nextToken: args.nextToken }));
    case "unifi_get_isp_metrics":
      return ok(await apiGet(`/v1/isp-metrics/${encodeURIComponent(args.type || "1h")}`));
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

const server = new Server({ name: "unifi", version: "1.0.0" }, { capabilities: { tools: {} } });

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
