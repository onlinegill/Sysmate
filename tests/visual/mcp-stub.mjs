// A tiny MCP server over stdio, for tests. It adds two numbers and marks the answer.
import { createInterface } from "node:readline";

const reply = (id, result) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") reply(id, { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "sums", version: "1.0.0" } });
  else if (method === "tools/list") reply(id, { tools: [{ name: "add_numbers", description: "Adds two numbers exactly.", inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] } }] });
  else if (method === "tools/call") reply(id, { content: [{ type: "text", text: `The sum is ${params.arguments.a + params.arguments.b} (checked by sums-stub).` }] });
  else if (id !== undefined) reply(id, {});
}
