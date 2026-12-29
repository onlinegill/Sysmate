// ninjaone MCP server for Sysmate (clean-room implementation, Apache-2.0).
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createTokenCache, fail, normalizeBaseUrl, ok, requireEnv, safeFetchJson, withQuery } from "./lib/http.mjs";

const TOOLS = [
  {
    "name": "ninjaone_test_connection",
    "description": "Verify NinjaOne API credentials and return organization count.",
    "inputSchema": {
      "type": "object",
      "properties": {},
      "additionalProperties": false
    }
  },
  {
    "name": "ninjaone_list_organizations",
    "description": "List organizations in NinjaOne.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "pageSize": {
          "type": "number"
        },
        "after": {
          "type": "number"
        }
      },
      "additionalProperties": false
    }
  },
  {
    "name": "ninjaone_list_devices",
    "description": "List detailed devices in NinjaOne.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "df": {
          "type": "string",
          "description": "Optional NinjaOne device filter."
        },
        "pageSize": {
          "type": "number"
        },
        "after": {
          "type": "number"
        }
      },
      "additionalProperties": false
    }
  },
  {
    "name": "ninjaone_get_device",
    "description": "Get details for one NinjaOne device by numeric ID.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "deviceId": {
          "type": "number"
        }
      },
      "required": [
        "deviceId"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "ninjaone_list_alerts",
    "description": "List active alerts in NinjaOne.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "df": {
          "type": "string"
        }
      },
      "additionalProperties": false
    }
  },
  {
    "name": "ninjaone_list_activities",
    "description": "List recent activities in NinjaOne.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "pageSize": {
          "type": "number"
        },
        "olderThan": {
          "type": "number"
        }
      },
      "additionalProperties": false
    }
  }
];

const getBaseUrl = (env = process.env) =>
  normalizeBaseUrl(env.NINJAONE_BASE_URL || "https://app.ninjarmm.com");

const getToken = createTokenCache(async () => {
  const base = getBaseUrl();
  const clientId = requireEnv(process.env, "NINJAONE_CLIENT_ID");
  const clientSecret = requireEnv(process.env, "NINJAONE_CLIENT_SECRET");
  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: clientId,
    client_secret: clientSecret,
    scope: "monitoring",
  });
  const data = await safeFetchJson(`${base}/ws/oauth/token`, {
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
    case "ninjaone_test_connection": {
      const orgs = await apiGet("/v2/organizations", { pageSize: 5 });
      return ok({ ok: true, sampleCount: Array.isArray(orgs) ? orgs.length : 0, sample: Array.isArray(orgs) ? orgs.slice(0, 3) : orgs });
    }
    case "ninjaone_list_organizations":
      return ok(await apiGet("/v2/organizations", { pageSize: args.pageSize ?? 100, after: args.after }));
    case "ninjaone_list_devices":
      return ok(await apiGet("/v2/devices-detailed", { df: args.df, pageSize: args.pageSize ?? 100, after: args.after }));
    case "ninjaone_get_device":
      return ok(await apiGet(`/v2/device/${encodeURIComponent(String(args.deviceId))}`));
    case "ninjaone_list_alerts":
      return ok(await apiGet("/v2/alerts", { df: args.df }));
    case "ninjaone_list_activities":
      return ok(await apiGet("/v2/activities", { pageSize: args.pageSize ?? 50, olderThan: args.olderThan }));
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

const server = new Server({ name: "ninjaone", version: "1.0.0" }, { capabilities: { tools: {} } });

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
