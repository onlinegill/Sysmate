import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { humanizeText } from "../src/humanize.js";

const LONG = "We are thrilled to announce that the refund has been processed. It is not just a refund, it is a milestone. Additionally, please note the following: one, two and three.";

/** A stand-in OpenAI-compatible server that rewrites whatever it is given. */
describe("Humanizer egress", () => {
  let server: Server;
  let port: number;
  let lastBody: { messages?: { role: string; content: string }[] } | undefined;
  let mode: "ok" | "error" = "ok";

  before(async () => {
    server = createServer((request, response) => {
      let raw = "";
      request.on("data", (chunk) => (raw += chunk));
      request.on("end", () => {
        lastBody = JSON.parse(raw) as typeof lastBody;
        if (mode === "error") {
          response.writeHead(500).end();
          return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ choices: [{ message: { content: "Refunded today; three business days to show." } }] }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
    process.env.SYSMATE_MODEL_BASE_URL = `http://127.0.0.1:${port}/v1`;
  });
  after(() => {
    server.close();
    delete process.env.SYSMATE_MODEL_BASE_URL;
  });

  test("a long outgoing reply is rewritten by the model", async () => {
    mode = "ok";
    const out = await humanizeText(LONG);
    assert.equal(out, "Refunded today; three business days to show.");
    // The skill is the system prompt, so the rules travel with every call.
    assert.equal(lastBody?.messages?.[0]?.role, "system");
    assert.ok((lastBody?.messages?.[0]?.content ?? "").includes("Humanizer"));
  });

  test("short text is left alone", async () => {
    const out = await humanizeText("ok");
    assert.equal(out, "ok");
  });

  test("a model failure returns the original text", async () => {
    mode = "error";
    const out = await humanizeText(LONG);
    assert.equal(out, LONG);
  });
});
