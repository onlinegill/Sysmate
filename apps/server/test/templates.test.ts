import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { buildTemplate, parseTemplate, scrubText, templateFilename } from "@sysmate/contracts";

const bot = {
  id: "bot-1", profileId: "personal", name: "Ada", jobTitle: "Researcher",
  instructions: "Mail ada@example.com or call +1 (555) 208-5341 when done. Token: sk-abcdefghijklmnop1234",
  model: null, tools: ["files_read"], icon: "ada", color: "blue",
  alwaysAllow: true, createdAt: 1, updatedAt: 2,
};

describe("template scrubbing", () => {
  test("removes emails, phone numbers and keys before export", () => {
    const result = scrubText(bot.instructions);
    assert.match(result.text, /\[email removed\]/);
    assert.match(result.text, /\[phone removed\]/);
    assert.match(result.text, /\[key removed\]/);
    assert.equal(result.redactions >= 3, true);
  });

  test("strips URL credentials and secret query parameters", () => {
    const { text } = scrubText("https://user:pass@host.test/x?token=abcdef123456&keep=yes");
    assert.match(text, /\[credentials removed\]@/);
    assert.match(text, /token=\[removed\]/);
    assert.match(text, /keep=yes/);
  });

  test("nested values (a watch's tool args) are scrubbed too", () => {
    const { file } = buildTemplate("watch", {
      id: "w1", profileId: "work", name: "Stock", condition: "Is it back in stock?",
      action: "Email me at me@example.com", source: {
        kind: "tool", target: "sysmate_disk", args: { api_key: "ABCD1234ABCD1234ABCD1234ABCD1234" },
        picture: false, signedIn: false,
      },
      runWithoutAsking: true, confirmations: 2, intervalMinutes: 30,
    });
    const data = JSON.stringify(file.data);
    assert.match(data, /\[email removed\]/);
    assert.match(data, /\[value removed\]/);
    assert.doesNotMatch(data, /runWithoutAsking/);
    assert.doesNotMatch(data, /profileId/);
    assert.doesNotMatch(data, /"id"/);
  });
});

describe("template round trip", () => {
  test("a bot exports only allow-listed fields, without approval grants", () => {
    const { file, redactions } = buildTemplate("bot", bot);
    assert.equal(file.format, "sysmate-template");
    assert.equal(file.version, 1);
    assert.equal(redactions > 0, true);
    assert.deepEqual(Object.keys(file.data).sort(), ["color", "icon", "instructions", "jobTitle", "model", "name", "tools"]);
  });

  test("an imported bot is renamed and gets no approval grant", () => {
    const { file } = buildTemplate("bot", bot);
    const parsed = parseTemplate(JSON.stringify(file), "bot");
    assert.equal(parsed.name, "Ada (imported)");
    assert.equal(parsed.alwaysAllow, undefined);
    assert.equal(parsed.id, undefined);
  });

  test("a watch template cannot be imported as a bot", () => {
    const { file } = buildTemplate("watch", { name: "X", condition: "Y", action: "Z", source: { kind: "page", target: "https://example.com", args: {}, picture: false, signedIn: false } });
    assert.throws(() => parseTemplate(JSON.stringify(file), "bot"), /for a watch, not a bot/);
  });

  test("bad files are refused in plain words", () => {
    assert.throws(() => parseTemplate("not json", "bot"), /not JSON/);
    assert.throws(() => parseTemplate("{}", "bot"), /not a Sysmate template/);
    assert.throws(() => parseTemplate(JSON.stringify({ ...buildTemplate("bot", bot).file, version: 99 }), "bot"), /newer version/);
  });

  test("filenames are safe", () => {
    assert.equal(templateFilename("bot", "Ada / Research!"), "sysmate-bot-ada-research.json");
  });
});
