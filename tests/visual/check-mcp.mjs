// Faces, a bot's own chat, and an MCP tool used by the real model through the real UI.
// Needs mcp-stub.mjs copied to /tmp in the container.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const URL = process.env.SYSMATE_URL ?? "http://127.0.0.1:19790/";
const step = (text) => console.log(`  ok: ${text}`);
const browser = await chromium.launch({ channel: "chrome" });
const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
const errors = [];
page.on("pageerror", (error) => errors.push(String(error)));
await page.goto(URL);
await page.fill("#login-password", process.env.SYSMATE_TEST_PASSWORD);
await page.click(".login-submit");
await page.waitForSelector("#app-shell");

await page.goto(`${URL}#/settings/mcp`);
await page.click("#new-mcp");
await page.fill("#mcp-name", "Sums");
await page.selectOption("#mcp-transport", "stdio");
await page.fill("#mcp-command", "node");
await page.fill("#mcp-args", "/tmp/mcp-stub.mjs");
await page.click("#mcp-save");
await page.waitForSelector('[data-mcp="connected"]:has-text("add_numbers")');
step("an MCP server connects from Settings and lists its tools");

await page.goto(`${URL}#/bots`);
await page.click("#new-bot-button");
await page.fill("#bot-name", "Mathilda");
await page.fill("#bot-instructions", "When asked to add numbers, always use the add_numbers tool, then repeat its whole answer.");
await page.click('[aria-label="Forge"]');
assert.equal(await page.locator(".bot-icon-choice rect:not([width])").count(), 0);
await page.click('[aria-label="Color teal"]');
await page.waitForSelector('.tool-group-title:has-text("Sums (MCP)")');
await page.check('input[name^="mcp_"]');
await page.click('button:has-text("Save bot")');
await page.waitForSelector("#start-bot-chat");
assert.equal(await page.locator(".bot-detail-head .bot-face svg").count(), 1);
step("a bot gets a face, a color and one MCP tool");

await page.click(".bot-row .sidebar-session-main:has-text('Mathilda')");
await page.waitForSelector("#chat-model-select:not([disabled])");
await page.fill("#chat-input", "Add 1234 and 4321.");
await page.press("#chat-input", "Enter");
await page.waitForURL(/#\/chat\/[\w-]+$/, { timeout: 60_000 });
const chatUrl = page.url();
await page.waitForSelector('.approval-actions >> text="Allow once"', { timeout: 120_000 });
assert.match(await page.locator(".approval-card:has(.approval-actions)").first().innerText(), /add_numbers/);
await page.click('.approval-actions >> text="Allow once"');
await page.waitForFunction(() => /5555/.test(document.querySelector(".chat-message-assistant:last-of-type")?.textContent ?? document.body.textContent), null, { timeout: 120_000 });
await page.waitForSelector('#chat-send[aria-label="Send message"]', { timeout: 120_000 });
step("the real model called the MCP tool after approval");

assert.equal(await page.locator(".sidebar-session-list a:has-text('Add 1234')").count(), 0);
step("the bot's chat stays out of Sessions");
await page.goto(`${URL}#/home`);
await page.click(".bot-row .sidebar-session-main:has-text('Mathilda')");
await page.waitForURL(chatUrl);
await page.waitForSelector('.chat-message-assistant:has-text("5555")');
step("clicking the bot again returns to its own chat");

await page.goto(`${URL}#/chat`);
await page.waitForSelector("#chat-model-select:not([disabled])");
await page.fill("#chat-input", "Reply with the word ok.");
await page.press("#chat-input", "Enter");
await page.waitForURL(/#\/chat\/[\w-]+$/, { timeout: 60_000 });
await page.waitForSelector(".sidebar-session-list .selected");
step("a plain chat is a session");

assert.deepEqual(errors, []);
await browser.close();
console.log("MCP flow passed");
