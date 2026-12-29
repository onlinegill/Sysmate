// A real bot drives Chrome and the chat shows a live card, which survives a reload and can be taken over.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const URL = process.env.SYSMATE_URL ?? "http://127.0.0.1:19790/";
const OUTPUT = join(dirname(fileURLToPath(import.meta.url)), "results");
const REPLY = 180_000;
const step = (text) => console.log(`  ok: ${text}`);

mkdirSync(OUTPUT, { recursive: true });
const browser = await chromium.launch({ channel: "chrome" });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const errors = [];
page.on("pageerror", (error) => errors.push(String(error)));

await page.goto(URL);
await page.fill("#login-password", process.env.SYSMATE_TEST_PASSWORD);
await page.click(".login-submit");
await page.waitForSelector("#app-shell");

await page.goto(`${URL}#/bots`);
await page.click("#new-bot-button");
await page.fill("#bot-name", `Surfer ${Date.now()}`);
await page.fill("#bot-instructions", "You control a web browser with your tools. Open pages when asked, and answer in one short sentence.");
await page.check('input[name="browser-control"]');
await page.click('button:has-text("Save bot")');
await page.waitForSelector("#start-bot-chat");
await page.click("#start-bot-chat");
await page.waitForSelector("#chat-model-select:not([disabled])");
await page.fill("#chat-input", "Use your browser tools now: call browser_open on https://example.com, then browser_snapshot, then tell me what the snapshot showed. Do not answer from memory.");
await page.press("#chat-input", "Enter");

let sawLive = false;
const deadline = Date.now() + REPLY;
while (Date.now() < deadline) {
  const allow = page.locator('.approval-actions >> text="Allow once"').first();
  if (await allow.count()) await allow.click().catch(() => undefined);
  if (await page.locator(".browser-card-live").count()) sawLive = true;
  const done = await page.locator(".browser-card-state").count();
  const idle = (await page.getAttribute("#chat-send", "aria-label")) === "Send message";
  if (done && idle) break;
  await page.waitForTimeout(150);
}
await page.screenshot({ path: join(OUTPUT, "browser-card.png") });
await page.waitForSelector(".browser-card img.browser-card-picture", { timeout: 20_000 });
step(`card shows a saved picture (live view seen: ${sawLive})`);

await page.reload();
await page.waitForSelector(".browser-card img.browser-card-picture", { timeout: 20_000 });
step("card and picture survive a reload");

await page.click('.browser-card button:has-text("Take control")');
await page.waitForSelector(".browser-card-control canvas.browser-image:not([hidden])", { timeout: 20_000 });
await page.fill(".browser-card-control #browser-address", "https://example.com/");
await page.press(".browser-card-control #browser-address", "Enter");
await page.waitForTimeout(1500);
const box = await page.locator(".browser-card-control .browser-viewport").boundingBox();
await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
await page.mouse.wheel(0, 200);
await page.keyboard.press("Tab");
await page.screenshot({ path: join(OUTPUT, "browser-card-control.png") });
step("Take control opens the live browser inside the card");
await page.click('.browser-card button:has-text("Done")');
await page.waitForSelector('.browser-card button:has-text("Take control")');
step("Done hands the browser back");

await browser.close();
assert.deepEqual(errors, []);
console.log("Browser card flow passed");
