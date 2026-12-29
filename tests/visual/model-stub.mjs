// A stand-in model for browser tests when the real one is out of reach. OpenAI-style, streaming.
// It answers plainly, and calls a tool when told "use the NAME tool" or "with the NAME tool".
import { createServer } from "node:http";

const send = (response, chunks) => {
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const chunk of chunks) response.write(`data: ${JSON.stringify({ choices: [{ delta: chunk }] })}\n\n`);
  response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 9, completion_tokens: 3 } })}\n\n`);
  response.end("data: [DONE]\n\n");
};

createServer((request, response) => {
  if (request.url?.endsWith("/models")) return response.end(JSON.stringify({ data: [{ id: "stub-model" }] }));
  let raw = "";
  request.on("data", (chunk) => { raw += chunk; });
  request.on("end", () => {
    const { messages, tools = [] } = JSON.parse(raw);
    const last = messages.at(-1);
    if (last.role === "tool") return send(response, [{ content: `Done. ${last.content.replace(/<\/?tool_result>/g, "").trim()}` }]);
    const text = String(last.content);
    const wanted = /(?:use|with) the (\w+) tool/i.exec(text)?.[1] ?? (/\bsearch|open .*\.\w+/i.test(text) ? "" : "");
    const command = /(?:command[^:]*:\s*)(.+)$/im.exec(text)?.[1]?.trim();
    if (wanted && tools.some((tool) => tool.function.name === wanted)) {
      return send(response, [{ tool_calls: [{ index: 0, id: "call_1", function: { name: wanted, arguments: JSON.stringify(wanted === "terminal_run" ? { command } : {}) } }] }]);
    }
    const reply = /HEARTBEAT_OK/.test(text) ? (/has failed/.test(text) ? "The disk is full." : "HEARTBEAT_OK") : `Stub reply: ${text.slice(0, 80)}`;
    return send(response, [...reply].map((content) => ({ content })));
  });
}).listen(8080, "127.0.0.1");
