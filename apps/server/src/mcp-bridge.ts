import { randomBytes } from "node:crypto";
import type { ToolDefinition } from "./model-client.js";

export type BridgeAccess = { url: string; token: string };

type Bridge = {
  tools: ToolDefinition[];
  call: (name: string, input: Record<string, unknown>) => Promise<string>;
};
type RpcBody = { jsonrpc?: string; id?: string | number; method?: string; params?: Record<string, any> };

const DEFAULT_PROTOCOL = "2025-06-18";
const CONTENT_ERROR = -32601;

/** A small MCP server. Each CLI run gets a token that dies with the run. */
export class McpBridge {
  private readonly bridges = new Map<string, Bridge>();

  constructor(private readonly url: string) {}

  open(bridge: Bridge): BridgeAccess {
    const token = randomBytes(32).toString("base64url");
    this.bridges.set(token, bridge);
    return { url: this.url, token };
  }

  close(token: string): void {
    this.bridges.delete(token);
  }

  async handle(token: string | undefined, input: unknown): Promise<{ status: number; body?: unknown }> {
    const bridge = token ? this.bridges.get(token) : undefined;
    if (!bridge) return { status: 401 };
    const body = input as RpcBody | null;
    // Notifications have no id and expect no reply.
    if (body?.id === undefined) return { status: 202 };
    const reply = (result: unknown) => ({ status: 200, body: { jsonrpc: "2.0", id: body.id, result } });

    switch (body.method) {
      case "initialize":
        return reply({
          protocolVersion: body.params?.protocolVersion ?? DEFAULT_PROTOCOL,
          capabilities: { tools: {} },
          serverInfo: { name: "sysmate", version: "1.0.0" },
        });
      case "ping":
        return reply({});
      case "tools/list":
        return reply({
          tools: bridge.tools.map(({ function: tool }) => ({
            name: tool.name, description: tool.description, inputSchema: tool.parameters,
          })),
        });
      case "tools/call": {
        const name = String(body.params?.name ?? "");
        const known = bridge.tools.some((tool) => tool.function.name === name);
        const text = known
          ? await bridge.call(name, (body.params?.arguments ?? {}) as Record<string, unknown>)
          : "That tool is not available.";
        return reply({ content: [{ type: "text", text }], isError: !known });
      }
      default:
        return { status: 200, body: { jsonrpc: "2.0", id: body.id, error: { code: CONTENT_ERROR, message: "Unknown method" } } };
    }
  }
}
