// Universal Tickets MCP server for Sysmate (clean-room, Apache-2.0).
// Works with HaloPSA, Autotask, ConnectWise Manage, Syncro, SuperOps,
// Zendesk, Freshdesk, Jira Service Management, or any custom REST ticket API.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { PROVIDERS, getActiveProvider, loadTicketsConfig } from "./lib/registry.mjs";

const TOOLS = [
  {
    name: "tickets_status",
    description: "Show which ticket system provider is configured (never returns credentials).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "tickets_providers",
    description: "List all supported ticket system providers and their required settings.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "tickets_list",
    description: "List tickets from the configured ticket system.",
    inputSchema: {
      type: "object",
      properties: {
        open_only: { type: "boolean", description: "Only return open tickets (default true)." },
        search: { type: "string", description: "Optional search text." },
        limit: { type: "number", description: "Max tickets to return (default 50)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "tickets_search",
    description: "Search tickets by keyword, number, or customer.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        open_only: { type: "boolean" },
        limit: { type: "number" },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "tickets_get",
    description: "Get full details and conversation history for one ticket.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "ticket_reply",
    description: "Send a public reply to the customer on a ticket.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        body: { type: "string" },
        as_name: { type: "string", description: "Optional bot name to attach its owner-controlled signature." },
        signature: { type: "string", description: "Injected by Sysmate only for authorized public replies." },
      },
      required: ["id", "body"],
      additionalProperties: false,
    },
  },
  {
    name: "ticket_note",
    description: "Add an internal/private note to a ticket.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        body: { type: "string" },
      },
      required: ["id", "body"],
      additionalProperties: false,
    },
  },
  {
    name: "ticket_set_status",
    description: "Change the status of a ticket (value depends on provider).",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        status: { type: "string" },
      },
      required: ["id", "status"],
      additionalProperties: false,
    },
  },
];

const ok = (data) => ({
  content: [{ type: "text", text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }],
});

const fail = (err) => ({
  content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
  isError: true,
});

export async function handleTool(name, args = {}, { env = process.env, fetchImpl = fetch } = {}) {
  const cfg = loadTicketsConfig(env);
  switch (name) {
    case "tickets_providers":
      return ok(
        Object.values(PROVIDERS).map((p) => ({
          id: p.id,
          label: p.label,
          docs: p.docs,
          authHint: p.authHint,
        })),
      );
    case "tickets_status": {
      const p = cfg.provider ? PROVIDERS[cfg.provider] : undefined;
      return ok({
        configured: Boolean(p && cfg.baseUrl && cfg.apiKey),
        provider: cfg.provider || null,
        label: p?.label ?? null,
        baseUrl: cfg.baseUrl || null,
        hasApiKey: Boolean(cfg.apiKey),
        hasUsername: Boolean(cfg.username),
        hasIntegrationCode: Boolean(cfg.integrationCode),
        supportedProviders: Object.keys(PROVIDERS),
      });
    }
    case "tickets_list": {
      const p = getActiveProvider(cfg);
      const tickets = await p.list(cfg, { openOnly: args.open_only !== false, search: args.search, limit: args.limit ?? 50 }, fetchImpl);
      return ok({ provider: p.id, label: p.label, count: tickets.length, tickets });
    }
    case "tickets_search": {
      const p = getActiveProvider(cfg);
      const tickets = await p.list(cfg, { openOnly: Boolean(args.open_only), search: args.query, limit: args.limit ?? 50 }, fetchImpl);
      return ok({ provider: p.id, label: p.label, count: tickets.length, tickets });
    }
    case "tickets_get": {
      const p = getActiveProvider(cfg);
      return ok(await p.get(cfg, String(args.id), fetchImpl));
    }
    case "ticket_reply": {
      const p = getActiveProvider(cfg);
      const res = await p.reply(cfg, String(args.id), String(args.body), typeof args.signature === "string" ? args.signature : "", fetchImpl);
      return ok({ ok: true, provider: p.id, result: res });
    }
    case "ticket_note": {
      const p = getActiveProvider(cfg);
      const res = await p.note(cfg, String(args.id), String(args.body), fetchImpl);
      return ok({ ok: true, provider: p.id, result: res });
    }
    case "ticket_set_status": {
      const p = getActiveProvider(cfg);
      const res = await p.setStatus(cfg, String(args.id), String(args.status), fetchImpl);
      return ok({ ok: true, provider: p.id, result: res });
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

const server = new Server({ name: "tickets", version: "1.0.0" }, { capabilities: { tools: {} } });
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
