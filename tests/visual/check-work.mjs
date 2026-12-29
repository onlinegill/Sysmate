// Drives Files, Terminal and Browser through the real UI against a real server.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const URL = process.env.SYSMATE_URL ?? "http://127.0.0.1:19897/";
const ON_HOST = process.env.SYSMATE_ON_HOST === "1";
const OUTPUT = join(dirname(fileURLToPath(import.meta.url)), "results");
const WAIT = 30_000;
const step = (text) => console.log(`  ok: ${text}`);
const name = `check-${Date.now()}.md`;

mkdirSync(OUTPUT, { recursive: true });
const browser = await chromium.launch({ channel: "chrome" });
const context = await browser.newContext({ viewport: { width: 1440, height: 799 }, deviceScaleFactor: 1 });
const page = await context.newPage();
const errors = [];
page.on("pageerror", (error) => errors.push(String(error)));
page.on("console", (message) => {
  if (message.type() === "error" && !/403|ERR_/.test(message.text())) errors.push(message.text());
});

await page.goto(URL);
await page.fill("#login-password", process.env.SYSMATE_TEST_PASSWORD);
await page.click(".login-submit");
await page.waitForSelector("#app-shell");

// Files.
await page.goto(`${URL}#/files`);
await page.waitForSelector("#files-view");
await page.click("#new-file-button");
await page.fill("#new-file-name", name);
await page.click('dialog button[type="submit"]');
await page.waitForSelector("#file-editor");
await page.fill("#file-editor", "# Saved from the browser");
await page.waitForSelector('#editor-status:has-text("Unsaved changes")');
await page.click("#save-file");
await page.waitForSelector('#editor-status:has-text("Saved")');
await page.reload();
await page.click(`.file-row:has-text("${name}")`);
await page.waitForSelector("#file-editor");
assert.equal(await page.inputValue("#file-editor"), "# Saved from the browser");
await page.screenshot({ path: join(OUTPUT, "files-live-desktop-dark.png") });
step("file created, saved and reopened after reload");

await page.click("#new-file-button");
await page.fill("#new-file-name", "../escape.txt");
await page.click('dialog button[type="submit"]');
await page.waitForSelector('dialog [role="alert"]');
await page.click('dialog button:has-text("Cancel")');
step("file name with a path is refused");

// Terminal.
await page.goto(`${URL}#/home`);
await page.click('.quick[href="#/terminal/new"]');
await page.waitForSelector(".xterm-screen", { timeout: WAIT });
const rows = page.locator(".xterm-rows");
const terminalShows = (text) => rows.filter({ hasText: text }).waitFor({ timeout: WAIT });
await page.waitForTimeout(1200);
await page.click(".xterm-screen");
await page.keyboard.type("echo typed-$((6*7)); mkdir -p from-shell; echo made > from-shell/a.txt\n");
await terminalShows("typed-42");
step("typed into a real shell and got real output");

await page.fill("#terminal-input", "echo composer-$((6+1))");
await page.press("#terminal-input", "Enter");
await terminalShows("composer-7");
step("composer sends to the same shell");

await page.reload();
await page.waitForSelector(".xterm-screen", { timeout: WAIT });
await terminalShows("typed-42");
await page.screenshot({ path: join(OUTPUT, "terminal-live-desktop-dark.png") });
step("terminal survives a page reload with its output");

if (ON_HOST) {
  await page.fill("#terminal-input", "sudo -n id -u; echo sudo-rc=$?; env | grep -c '^SYSMATE_'; echo env-done");
  await page.press("#terminal-input", "Enter");
  await terminalShows("sudo-rc=1");
  await terminalShows("env-done");
  const text = await rows.textContent();
  assert.match(text, /no new privileges/i);
  assert.doesNotMatch(text, /^0$/m);
  step("sudo is blocked and Sysmate's settings are absent from the shell");
}

await page.goto(`${URL}#/files`);
await page.waitForSelector("#files-view");
await page.click('.file-row:has-text("from-shell")');
await page.click('.file-row:has-text("a.txt")');
await page.waitForSelector("#file-editor");
assert.match(await page.inputValue("#file-editor"), /made/);
await page.click("#folder-up");
await page.waitForSelector(`.file-row:has-text("${name}")`);
step("Files sees what the terminal created");

await page.click(`.file-row:has-text("${name}")`);
await page.waitForSelector("#file-editor");
await page.click("#delete-file");
await page.click('dialog button:has-text("Delete")');
await page.waitForSelector(".editor-empty");
await page.waitForSelector(`.file-row:has-text("${name}")`, { state: "detached" });
step("file deleted after confirming");

await page.goto(`${URL}#/terminal`);
await page.waitForSelector("#terminal-view");
await page.click(".picker-session");
await page.waitForSelector("#stop-session");
await page.click("#stop-session");
await page.waitForSelector("#remove-session", { timeout: WAIT });
await page.click("#remove-session");
await page.waitForSelector(".terminal-empty");
step("terminal stopped and removed");

// Browser.
await page.goto(`${URL}#/browser`);
await page.waitForSelector("#browser-view");
await page.waitForTimeout(800);
// A browser left open by a bot stays open for the owner, so start from none.
while (await page.$("#browser-close")) {
  await page.click("#browser-close");
  await page.waitForTimeout(500);
}
await page.fill("#browser-start-address", "example.com");
await page.press("#browser-start-address", "Enter");
await page.waitForSelector(".browser-image", { timeout: WAIT });
for (let attempt = 0; attempt < 60; attempt += 1) {
  if ((await page.inputValue("#browser-address")).includes("example.com/")) break;
  await page.waitForTimeout(250);
}
assert.match(await page.inputValue("#browser-address"), /example\.com/);
await page.waitForTimeout(800);
await page.screenshot({ path: join(OUTPUT, "browser-live-desktop-dark.png") });
step("real Chrome opened a real website and streamed it");

await page.fill("#browser-address", "http://127.0.0.1:8080/v1/models");
await page.press("#browser-address", "Enter");
await page.waitForSelector('.browser-error:has-text("public web addresses")', { timeout: WAIT });
await page.fill("#browser-address", "http://100.100.100.100:8080/v1/models");
await page.press("#browser-address", "Enter");
await page.waitForSelector('.browser-error:has-text("public web addresses")', { timeout: WAIT });
step("private and tailnet addresses are refused");

await page.click("#browser-new-tab");
await page.waitForSelector(".browser-tabs .browser-tab >> nth=1", { timeout: WAIT });
// The new tab must look new: empty address, no leftover picture of the old page.
await page.waitForSelector(".browser-placeholder", { timeout: WAIT });
assert.equal(await page.inputValue("#browser-address"), "");
assert.equal(await page.evaluate(() => document.activeElement?.id), "browser-address");
await page.fill("#browser-address", "example.org");
await page.press("#browser-address", "Enter");
await page.waitForSelector(".browser-image", { timeout: WAIT });
await page.waitForTimeout(800);
await page.screenshot({ path: join(OUTPUT, "browser-tabs-desktop-dark.png") });
await page.click('.browser-tab:not(.active) [role="tab"]');
for (let attempt = 0; attempt < 40; attempt += 1) {
  if ((await page.inputValue("#browser-address")).includes("example.com")) break;
  await page.waitForTimeout(250);
}
assert.match(await page.inputValue("#browser-address"), /example\.com/);
await page.click('.browser-tab:not(.active) [aria-label="Close tab"]');
await page.waitForSelector(".browser-tabs", { state: "detached", timeout: WAIT });
step("tabs open, switch and close");

const small = await page.locator(".browser-viewport").boundingBox();
await page.click("#browser-expand");
await page.waitForSelector(".browser-panel.expanded");
await page.waitForTimeout(500);
const large = await page.locator(".browser-viewport").boundingBox();
assert.ok(large.width >= 1400 && large.height > small.height, "the browser fills the window");
await page.screenshot({ path: join(OUTPUT, "browser-expanded-desktop-dark.png") });
await page.click("#browser-address");
await page.keyboard.press("Escape");
await page.waitForSelector(".browser-panel.expanded", { state: "detached" });
step("the browser expands to the full window, and Esc returns");

const box = await page.locator(".browser-viewport").boundingBox();
await page.mouse.click(box.x + 120, box.y + 150);
await page.waitForTimeout(1500);
await page.click("#browser-close");
await page.waitForSelector("#browser-start-address");
step("browser closes");

// Phone.
const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, storageState: await context.storageState() });
const phonePage = await phone.newPage();
phonePage.on("pageerror", (error) => errors.push(String(error)));
for (const view of ["terminal/new", "files", "browser"]) {
  await phonePage.goto(`${URL}#/${view}`);
  await phonePage.waitForTimeout(1500);
  const overflow = await phonePage.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
  assert.equal(overflow, false, `${view} overflows on a phone`);
  await phonePage.screenshot({ path: join(OUTPUT, `work-${view.split("/")[0]}-mobile-dark.png`) });
}
step("phone layouts have no overflow");

await browser.close();
assert.deepEqual(errors, []);
console.log("Work flow passed");
