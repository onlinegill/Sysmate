// The real model drives real Chrome, through real approvals, while the page stays visible.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const URL = process.env.SYSMATE_URL ?? "http://127.0.0.1:19897/";
const OUTPUT = join(dirname(fileURLToPath(import.meta.url)), "results");
const REPLY = 120_000;
const step = (text) => console.log(`  ok: ${text}`);

mkdirSync(OUTPUT, { recursive: true });
const browser = await chromium.launch({ channel: "chrome" });
const context = await browser.newContext({ viewport: { width: 1440, height: 799 }, deviceScaleFactor: 1 });
const page = await context.newPage();
const errors = [];
page.on("pageerror", (error) => errors.push(String(error)));

await page.goto(URL);
await page.fill("#login-password", process.env.SYSMATE_TEST_PASSWORD);
await page.click(".login-submit");
await page.waitForSelector("#app-shell");

await page.goto(`${URL}#/bots`);
await page.waitForSelector("#bots-view");
await page.click("#new-bot-button");
await page.fill("#bot-name", "Surfer");
await page.fill("#bot-instructions", "You control a web browser with your tools. Use browser_snapshot to see a page before clicking. Do not ask for confirmation. Reply briefly when finished.");
await page.check('input[name="browser-control"]');
await page.click('button:has-text("Save bot")');
await page.waitForSelector('#bot-detail h2:has-text("Surfer")');
await page.click("#start-bot-chat");
await page.waitForSelector("#chat-model-select:not([disabled])");

await page.fill("#chat-input", "Open https://example.com, then click its link, then tell me the address you end up on.");
await page.press("#chat-input", "Enter");

// Approve each step, and keep what the cards said.
const seen = [];
const deadline = Date.now() + REPLY * 2;
await page.waitForURL(/#\/chat\/[\w-]+$/, { timeout: REPLY });
while (Date.now() < deadline) {
  const allow = page.locator('.approval-actions >> text="Allow once"').first();
  if (await allow.count()) {
    seen.push((await page.locator(".approval-card:has(.approval-actions) .approval-detail").first().textContent()).trim());
    await allow.click();
    await page.waitForTimeout(400);
    continue;
  }
  const label = await page.getAttribute("#chat-send", "aria-label");
  if (label === "Send message" && seen.length >= 2) break;
  await page.waitForTimeout(500);
}
console.log(`  cards: ${seen.join(" | ").slice(0, 200)}`);
assert.ok(seen[0]?.includes("example.com"), "the first approval named the address");
assert.ok(seen.some((text) => /link|\(a\)|more/i.test(text)), "a card named the link");
await page.waitForSelector('#chat-send[aria-label="Send message"]', { timeout: REPLY });
await page.waitForTimeout(1000);
const reply = (await page.locator(".chat-message-assistant .chat-message-markdown").allTextContents()).join(" ");
assert.match(reply.toLowerCase(), /iana/);
await page.screenshot({ path: join(OUTPUT, "bot-browser-chat-desktop-dark.png") });
step("the real model opened a site and followed a link, with each step approved");

await page.goto(`${URL}#/browser`);
await page.waitForSelector(".browser-image", { timeout: 20_000 });
await page.waitForTimeout(1200);
assert.match(await page.inputValue("#browser-address"), /iana/);
await page.screenshot({ path: join(OUTPUT, "bot-browser-view-desktop-dark.png") });
step("the owner sees the same page in the Browser view");

await page.goto(`${URL}#/settings/agents`);
await page.selectOption('select[name="sysmate.browser.agentApproval"]', "auto");
await page.waitForTimeout(400);
await page.goto(`${URL}#/bots`);
// A bot's row opens its own chat, which already exists from the first part.
await page.click('.directory-row:has-text("Surfer")');
await page.waitForURL(/#\/chat\/[\w-]+$/);
await page.waitForSelector("#chat-model-select:not([disabled])");
await page.fill("#chat-input", "Go back in the browser, then tell me the address you are on.");
await page.press("#chat-input", "Enter");
await page.waitForURL(/#\/chat\/[\w-]+$/, { timeout: REPLY });
await page.waitForSelector(".chat-message-assistant .chat-message-markdown p", { timeout: REPLY });
await page.waitForSelector('#chat-send[aria-label="Send message"]', { timeout: REPLY });
assert.equal(await page.locator(".approval-actions").count(), 0);
step("with the setting on, the bot works without asking");

await page.goto(`${URL}#/settings/agents`);
await page.selectOption('select[name="sysmate.browser.agentApproval"]', "ask");
await page.waitForTimeout(400);
await browser.close();
assert.deepEqual(errors, []);
console.log("Bot browser flow passed");
