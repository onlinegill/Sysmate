// The real model does coding work in a real project folder, through the real UI.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const DEMO = `demo-app-${Date.now()}`;

const URL = process.env.SYSMATE_URL ?? "http://127.0.0.1:19897/";
const OUTPUT = join(dirname(fileURLToPath(import.meta.url)), "results");
const LIMIT = 240_000;
const step = (text) => console.log(`  ok: ${text}`);

mkdirSync(OUTPUT, { recursive: true });
const browser = await chromium.launch({ channel: "chrome" });
const page = await (await browser.newContext({ viewport: { width: 1440, height: 799 }, deviceScaleFactor: 1 })).newPage();
const errors = [];
page.on("pageerror", (error) => errors.push(String(error)));

await page.goto(URL);
await page.fill("#login-password", process.env.SYSMATE_TEST_PASSWORD);
await page.click(".login-submit");
await page.waitForSelector("#app-shell");
await page.goto(`${URL}#/chat`);
await page.waitForSelector("#chat-model-select:not([disabled])");

await page.click("#chat-folder");
await page.click("#folder-open");
await page.waitForSelector(".folder-space-empty, .folder-tile");
step("Open shows its own folder space");
await page.fill("#folder-path", "/etc");
await page.press("#folder-path", "Enter");
await page.waitForSelector('dialog [role="alert"]');
step("a folder outside the allowed area is refused");
await page.click('dialog button[aria-label="Close dialog"]');

await page.click("#chat-folder");
await page.click("#folder-open");
await page.waitForSelector(".folder-space-empty, .folder-tile");
await page.click("#folder-new");
await page.fill("#new-folder-name", DEMO);
await page.press("#new-folder-name", "Enter");
await page.waitForSelector(`.folder-tile.picked:has-text("${DEMO}")`);
await page.click("#folder-select");
await page.waitForSelector(`#folder-chosen:has-text("${DEMO}")`);
await page.click("#use-folder");
await page.waitForSelector(`#chat-subtitle:has-text("${DEMO}")`);
step("a new project folder was created and chosen");

await page.fill("#chat-input", "Create src/math_utils.py with an add(a, b) function, and tests/test_add.py that checks add(2, 3) == 5 using plain assert and runs when executed. Then run: python3 tests/test_add.py from the project root, setting PYTHONPATH=src. Then change add so it also accepts a third argument c defaulting to 0, using files_edit, and run the test again. Tell me when it passes.");
await page.press("#chat-input", "Enter");
await page.waitForURL(/#\/chat\/[\w-]+$/, { timeout: LIMIT });

const seen = [];
const deadline = Date.now() + LIMIT;
let idle = 0;
while (Date.now() < deadline && idle < 6) {
  const allow = page.locator('.approval-actions >> text="Allow once"').first();
  if (await allow.count()) {
    seen.push((await page.locator(".approval-card:has(.approval-actions) strong").first().textContent()).trim());
    // The card can redraw under the click. The next pass finds the new button.
    await allow.click({ timeout: 3_000 }).catch(() => undefined);
    await page.waitForTimeout(300);
    idle = 0;
    continue;
  }
  idle = (await page.getAttribute("#chat-send", "aria-label")) === "Send message" ? idle + 1 : 0;
  await page.waitForTimeout(500);
}
console.log(`  approvals: ${seen.join(" | ").slice(0, 300)}`);
assert.ok(seen.some((text) => /Run a command/.test(text)), "a command asked first");
assert.ok(seen.some((text) => /Edit a file|Write a file/.test(text)), "an edit asked first");
await page.screenshot({ path: join(OUTPUT, "folder-coding-desktop-dark.png") });
step("the real model worked in the folder, with each change approved");
console.log(`  reply: ${(await page.locator(".chat-message-assistant .chat-message-markdown").last().textContent()).slice(0, 200)}`);

await browser.close();
assert.deepEqual(errors, []);
console.log("Folder flow passed");
