// custom-api MCP server for Sysmate (clean-room implementation, Apache-2.0).
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createTokenCache, fail, normalizeBaseUrl, ok, requireEnv, safeFetchJson, withQuery } from "./lib/http.mjs";

const TOOLS = [
  {
    "name": "custom_api_status",
    "description": "Show configured Custom API base URL and allowed path prefixes (never returns credentials).",
    "inputSchema": {
      "type": "object",
      "properties": {},
      "additionalProperties": false
    }
  },
  {
    "name": "custom_api_get",
    "description": "Perform a read-only GET request against the configured Custom API base URL.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "path": {
          "type": "string",
          "description": "Relative path starting with /."
        },
        "query": {
          "type": "object",
          "description": "Optional query parameters."
        }
      },
      "required": [
        "path"
      ],
      "additionalProperties": false
    }
  }
];

const getBaseUrl = (env = process.env) => normalizeBaseUrl(requireEnv(env, "CUSTOM_API_BASE_URL"));

function checkPathAllowed(path) {
  if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//")) {
    throw new Error("Path must be a single-leading-slash relative path.");
  }
  const raw = (process.env.CUSTOM_API_ALLOWED_PREFIXES ?? "").trim();
  if (!raw) return;
  const prefixes = raw.split(",").map((p) => p.trim()).filter(Boolean);
  if (!prefixes.some((p) => path === p || path.startsWith(p.endsWith("/") ? p : `${p}/`) || path.startsWith(`${p}?`))) {
    throw new Error(`Path "${path}" is not allowed by CUSTOM_API_ALLOWED_PREFIXES.`);
  }
}

export async function handleTool(name, args) {
  switch (name) {
    case "custom_api_status": {
      const baseUrl = getBaseUrl();
      const allowedPrefixes = (process.env.CUSTOM_API_ALLOWED_PREFIXES ?? "").split(",").map((p) => p.trim()).filter(Boolean);
      const authHeader = (process.env.CUSTOM_API_AUTH_HEADER || "Authorization").trim();
      const authConfigured = Boolean((process.env.CUSTOM_API_AUTH_VALUE ?? "").trim());
      return ok({ ok: true, baseUrl, authHeader, authConfigured, allowedPrefixes });
    }
    case "custom_api_get": {
      const base = getBaseUrl();
      checkPathAllowed(args.path);
      const headers = {};
      const authValue = (process.env.CUSTOM_API_AUTH_VALUE ?? "").trim();
      if (authValue) headers[(process.env.CUSTOM_API_AUTH_HEADER || "Authorization").trim()] = authValue;
      const url = `${base}${withQuery(args.path, args.query ?? {})}`;
      return ok(await safeFetchJson(url, { headers }));
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

const server = new Server({ name: "custom-api", version: "1.0.0" }, { capabilities: { tools: {} } });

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
