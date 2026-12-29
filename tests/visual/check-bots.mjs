// Creates bots and teams in the real UI, and runs a real tool through a real approval.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const URL = process.env.SYSMATE_URL ?? "http://127.0.0.1:19897/";
const OUTPUT = join(dirname(fileURLToPath(import.meta.url)), "results");
const REPLY = 60_000;
const step = (text) => console.log(`  ok: ${text}`);

mkdirSync(OUTPUT, { recursive: true });
const browser = await chromium.launch({ channel: "chrome" });
const context = await browser.newContext({ viewport: { width: 1440, height: 799 }, deviceScaleFactor: 1 });
const page = await context.newPage();
const errors = [];
page.on("pageerror", (error) => errors.push(String(error)));

const makeBot = async (name, job, instructions, tools) => {
  await page.goto(`${URL}#/bots`);
  await page.waitForSelector("#bots-view");
  await page.click("#new-bot-button");
  await page.fill("#bot-name", name);
  await page.fill("#bot-job", job);
  await page.fill("#bot-instructions", instructions);
  for (const tool of tools) await page.check(`input[name="${tool}"]`);
  await page.click('button:has-text("Save bot")');
  await page.waitForSelector(`#bot-detail h2:has-text("${name}")`);
};
const idle = () => page.waitForSelector('#chat-send[aria-label="Send message"]', { timeout: REPLY });
const send = async (text) => {
  await page.fill("#chat-input", text);
  await page.press("#chat-input", "Enter");
};

await page.goto(URL);
await page.fill("#login-password", process.env.SYSMATE_TEST_PASSWORD);
await page.click(".login-submit");
await page.waitForSelector("#app-shell");

await makeBot("Runner", "Shell helper", "When asked to run a command, use the terminal_run tool. Reply briefly.", ["terminal_run"]);
await makeBot("Plain", "Talker", "Reply in one short sentence. You have no tools.", []);
assert.equal(await page.locator('.sidebar-entity-list a:has-text("Runner")').count(), 1);
step("bots created and listed in the sidebar");

await page.goto(`${URL}#/bots`);
await page.click('.directory-row:has-text("Runner") [data-action="edit-bot"]');
await page.click("#edit-bot");
await page.fill("#bot-job", "Command runner");
await page.click('button:has-text("Save bot")');
await page.waitForSelector('#bot-detail:has-text("Command runner")');
await page.click("#duplicate-bot");
await page.waitForSelector('#bot-detail h2:has-text("Runner copy")');
await page.click("#delete-bot");
await page.click('dialog button:has-text("Delete")');
await page.waitForSelector('#bots-view .directory-row:has-text("Runner")');
step("bot edited, duplicated and deleted");

// The M4 finish line: a bot runs a real tool through a real approval.
await page.click('.directory-row:has-text("Runner")');
await page.waitForSelector('#chat-title:has-text("Chat with Runner")');
await page.waitForSelector("#chat-model-select:not([disabled])");
await send("Run this exact command with the terminal_run tool: echo bot-approved-$((6*7))");
await page.waitForSelector(".approval-actions", { timeout: REPLY });
const shown = await page.textContent(".approval-detail");
assert.match(shown, /echo bot-approved/);
await page.screenshot({ path: join(OUTPUT, "bot-approval-desktop-dark.png") });
await page.click('.approval-actions >> text="Allow once"');
await page.waitForSelector('.approval-result:has-text("Allowed")');
await idle();
assert.match(await page.textContent(".chat-message-list"), /bot-approved-42|42/);
assert.match(await page.textContent(".chat-message-assistant .chat-message-label"), /Runner/);
await page.screenshot({ path: join(OUTPUT, "bot-approved-desktop-dark.png") });
step("a bot ran a real command through an approval");

await page.goto(`${URL}#/bots`);
await page.click('.directory-row:has-text("Runner")');
await page.waitForURL(/#\/chat\/[\w-]+$/);
step("a bot opens its own chat again");
await send("Run this exact command with the terminal_run tool: echo must-not-run");
await page.waitForSelector(".approval-actions", { timeout: REPLY });
await page.click('.approval-actions >> text="Deny"');
await page.waitForSelector('.approval-result:has-text("Denied")');
await idle();
step("a denied command stayed denied");

await page.goto(`${URL}#/teams`);
await page.waitForSelector("#teams-view");
await page.click("#new-team-button");
await page.fill("#team-name", "Pair");
await page.check('input[name="Plain"]');
await page.check('input[name="Runner"]');
await page.click('button:has-text("Save team")');
await page.waitForSelector("#start-team-chat");
await page.click("#start-team-chat");
await page.waitForSelector('#chat-title:has-text("Chat with Pair")');
await send("Say hello in three words. Do not use any tools.");
await page.waitForSelector(".chat-message-assistant >> nth=1", { timeout: REPLY });
await idle();
const labels = await page.locator(".chat-message-assistant .chat-message-label").allTextContents();
assert.deepEqual(labels.slice(0, 2), ["Plain", "Runner"]);
await page.screenshot({ path: join(OUTPUT, "team-chat-desktop-dark.png") });
step("team members replied in order");

await page.reload();
await page.waitForSelector(".chat-message-assistant");
await page.waitForSelector('#chat-subtitle:has-text("Pair")');
step("team chat survives a reload");

await page.goto(`${URL}#/bots`);
await page.click("#new-bot-button");
await page.waitForSelector("#all-tools:not([disabled])");
await page.fill("#bot-name", `All ${Date.now()}`);
await page.check("#all-tools");
assert.equal(await page.locator('dialog input[type="checkbox"]:not(:checked):not(#bot-always-allow)').count(), 0);
await page.uncheck("#all-tools");
assert.equal(await page.locator('dialog input[type="checkbox"]:checked:not(#bot-always-allow)').count(), 0);
await page.check("#all-tools");
await page.click('button:has-text("Save bot")');
await page.waitForSelector('.bot-model:has-text("Tools:")');
step("All tools selects and clears every tool");

await browser.close();
assert.deepEqual(errors, []);
console.log("Bots flow passed");
