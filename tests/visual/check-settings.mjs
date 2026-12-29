// Opens all 9 Settings pages and proves each real option changes something.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { keepTheme } from "./theme-guard.mjs";

const URL = process.env.SYSMATE_URL ?? "http://127.0.0.1:19897/";
const ON_HOST = process.env.SYSMATE_ON_HOST === "1";
const OUTPUT = join(dirname(fileURLToPath(import.meta.url)), "results");
const REPLY = 60_000;
const PAGES = ["shortcuts", "appearance", "notifications", "agents", "models", "accounts", "summarizer", "connectors", "mcp", "backup"];
const step = (text) => console.log(`  ok: ${text}`);

mkdirSync(OUTPUT, { recursive: true });
const browser = await chromium.launch({ channel: "chrome" });
const context = await browser.newContext({ viewport: { width: 1440, height: 799 }, deviceScaleFactor: 1 });
await context.addInitScript(() => {
  window.shown = [];
  class FakeNotification {
    static permission = "granted";
    static requestPermission = async () => "granted";
    constructor(title, options) { window.shown.push(`${title}: ${options?.body}`); }
  }
  window.Notification = FakeNotification;
  Object.defineProperty(document, "visibilityState", { get: () => window.hiddenTab ? "hidden" : "visible" });
});
const page = await context.newPage();
const errors = [];
page.on("pageerror", (error) => errors.push(String(error)));
const open = async (name) => {
  await page.goto(`${URL}#/settings/${name}`);
  await page.waitForSelector("#settings-view");
  await page.waitForSelector(`.settings-link.active[href$="/${name}"]`);
};
const idle = () => page.waitForSelector('#chat-send[aria-label="Send message"]', { timeout: REPLY });

await page.goto(URL);
await page.fill("#login-password", process.env.SYSMATE_TEST_PASSWORD);
await page.click(".login-submit");
await page.waitForSelector("#app-shell");
const restoreTheme = await keepTheme(page);
await page.waitForSelector("#chat-send, #home-view");

await page.click("#settings-link");
await page.waitForSelector("#settings-view");
for (const name of PAGES) {
  await open(name);
  assert.ok((await page.textContent(".settings-detail")).length > 20, name);
}
assert.equal(await page.locator(".settings-link").count(), 14);
for (const title of ["Sysmate on Screen", "Websites", "Cloud"]) {
  assert.equal(await page.locator(`.settings-link:has-text("${title}")`).count(), 0, title);
}
step("all Settings pages open, and unsupported pages are gone");

await open("appearance");
await page.check('input[name="sysmate.appearance.fontScale"][value="large"]', { force: true });
await page.waitForSelector('html[data-font-scale="large"]');
const zoom = await page.evaluate(() => getComputedStyle(document.documentElement).zoom);
assert.ok(Number(zoom) > 1);
await page.reload();
await page.waitForSelector('html[data-font-scale="large"]');
await page.waitForSelector('input[name="sysmate.appearance.fontScale"][value="large"]:checked', { state: "attached" });
await page.check('input[name="sysmate.appearance.fontScale"][value="default"]', { force: true });
await page.check('input[name="sysmate.appearance.theme"][value="daylight"]', { force: true });
await page.waitForSelector('html[data-palette="daylight"]');
await page.check('input[name="sysmate.appearance.theme"][value="dark"]', { force: true });
step("text size and theme apply at once and persist");

await open("agents");
await page.selectOption('select[name="sysmate.agents.defaultView"]', "terminal");
await page.waitForSelector('#new-session-button[href="#/terminal/new"]');
await page.selectOption('select[name="sysmate.agents.defaultView"]', "chat");
await page.waitForSelector('#new-session-button[href="#/chat"]');
step("default view changes what New session opens");

await page.selectOption('select[name="sysmate.agents.namingMode"]', "custom");
await page.fill("#custom-names", "Zelda, Yuri");
await page.press("#custom-names", "Tab");
await page.waitForTimeout(300);
await page.goto(`${URL}#/bots`);
await page.click("#new-bot-button");
assert.equal(await page.inputValue("#bot-name"), "Zelda");
await page.click('button:has-text("Cancel")');
step("custom names fill in new bots");

await open("agents");
await page.selectOption('select[name="sysmate.agents.namingMode"]', "sysmate");
await page.selectOption('select[name="sysmate.agents.permission"]', "readOnly");
await page.waitForTimeout(300);
await page.goto(`${URL}#/chat`);
await page.waitForSelector("#chat-model-select:not([disabled])");
await page.fill("#chat-input", "Use the terminal_run tool to run: echo read-only-test");
await page.press("#chat-input", "Enter");
await page.waitForSelector(".chat-message-assistant", { timeout: REPLY });
await idle();
assert.equal(await page.locator(".approval-card").count(), 0);
step("read-only mode leaves the model no way to run a command");
await open("agents");
await page.selectOption('select[name="sysmate.agents.permission"]', "ask");
await page.waitForTimeout(300);

await open("summarizer");
await page.check('input[name="sysmate.summarizer.titles"]');
await page.waitForTimeout(300);
await page.goto(`${URL}#/chat`);
await page.waitForSelector("#chat-model-select:not([disabled])");
const long = "Please suggest a good weekly meal plan for a family of four people";
await page.fill("#chat-input", long);
await page.press("#chat-input", "Enter");
await page.waitForURL(/#\/chat\/[\w-]+$/, { timeout: REPLY });
await idle();
await page.waitForTimeout(6000);
await page.reload();
await page.waitForSelector(".chat-message-assistant");
// "Saved on this host" means the chat has loaded, so the title below is its real one.
await page.waitForSelector('#chat-subtitle:has-text("Saved on this host")', { timeout: 20_000 });
const titled = await page.textContent("#chat-title");
// Titles use a local model only. On a remote provider the chat keeps its first words.
const titleModel = await page.inputValue("#chat-model-select");
if (!titleModel.includes(":")) assert.equal(titled.startsWith("Please suggest"), false, titled);
assert.notEqual(titled, "New conversation");
step(`summarizer titled a chat: ${titled}`);
await open("summarizer");
await page.uncheck('input[name="sysmate.summarizer.titles"]');

await open("notifications");
await page.waitForTimeout(300);
await page.goto(`${URL}#/chat`);
await page.waitForSelector("#chat-model-select:not([disabled])");
await page.fill("#chat-input", "Reply with one word.");
await page.evaluate(() => { window.hiddenTab = true; });
await page.press("#chat-input", "Enter");
await page.waitForSelector(".chat-message-assistant", { timeout: REPLY });
await idle();
await page.waitForTimeout(500);
assert.equal((await page.evaluate(() => window.shown)).length, 1);
step("a background reply sends a notification");
await open("notifications");
await page.uncheck('input[name="sysmate.notifications.enabled"]');
await page.waitForTimeout(300);
await page.goto(`${URL}#/chat`);
await page.waitForSelector("#chat-model-select:not([disabled])");
await page.fill("#chat-input", "Reply with one word.");
await page.evaluate(() => { window.hiddenTab = true; window.shown = []; });
await page.press("#chat-input", "Enter");
await page.waitForSelector(".chat-message-assistant", { timeout: REPLY });
await idle();
await page.waitForTimeout(500);
assert.equal((await page.evaluate(() => window.shown)).length, 0);
await page.evaluate(() => { window.hiddenTab = false; });
await open("notifications");
await page.check('input[name="sysmate.notifications.enabled"]');
step("turning notifications off stops them");

await open("models");
await page.fill('[data-provider="groq"] input', "gsk_synthetic_test_key_value");
await page.click('[data-provider="groq"] button[type="submit"]');
await page.waitForSelector('[data-provider="groq"]:has-text("Key saved")');
assert.equal((await page.content()).includes("gsk_synthetic_test_key_value"), false);
await page.click('[data-provider="groq"] button:has-text("Remove key")');
await page.waitForSelector('[data-provider="groq"]:has-text("No key saved")');
step("API key saves without ever reappearing, and can be removed");

await open("accounts");
await page.waitForSelector('[data-account="claude-code"]');
step(`Accounts shows real status: ${(await page.textContent('[data-account="claude-code"]')).slice(0, 70)}`);

await open("connectors");
assert.equal(await page.locator(".connector-card").count(), 4);
await page.click('#connector-telegram button:has-text("Connect")');
await page.fill("#telegram-token", "nonsense");
await page.click('button:has-text("Connect Telegram")');
await page.waitForSelector('.connector-dialog [role="alert"]');
step("a bad Telegram token is refused");
await page.click('.connector-dialog button[aria-label="Close"]');
await page.click('#connector-imap button:has-text("Connect")');
await page.fill('input[name="imap-host"]', "bad host");
await page.fill('input[name="imap-username"]', "me");
await page.fill('input[name="imap-password"]', "nope");
await page.click('.connector-dialog button:has-text("Save")');
await page.waitForSelector('.connector-dialog [role="alert"]');
step("a bad IMAP server is refused");
await page.click('.connector-dialog button[aria-label="Close"]');

await page.goto(`${URL}#/bots`);
await page.click("#new-bot-button");
await page.fill("#bot-name", "Before Backup");
await page.click('button:has-text("Save bot")');
await page.waitForSelector('#bot-detail h2:has-text("Before Backup")');
await open("backup");
await page.click("#create-backup");
await page.waitForSelector("[data-backup]", { timeout: REPLY });
const [download] = await Promise.all([
  context.request.get(`${URL}${(await page.getAttribute("[data-backup] a", "href")).slice(1)}`),
]);
assert.equal(download.status(), 200);
assert.ok((await download.body()).length > 100);
step("backup created and downloads");

if (ON_HOST) {
  await page.goto(`${URL}#/bots`);
  await page.click("#new-bot-button");
  await page.fill("#bot-name", "After Backup");
  await page.click('button:has-text("Save bot")');
  await page.waitForSelector('#bot-detail h2:has-text("After Backup")');
  await open("backup");
  await page.click('[data-backup] [data-action="restore"]');
  await page.click("#confirm-restore");
  await page.waitForTimeout(6000);
  await page.goto(`${URL}#/bots`);
  await page.waitForSelector("#bots-view, #login-password", { timeout: 30_000 });
  if (await page.$("#login-password")) {
    await page.fill("#login-password", process.env.SYSMATE_TEST_PASSWORD);
    await page.click(".login-submit");
    await page.goto(`${URL}#/bots`);
  }
  await page.waitForSelector('.directory-row:has-text("Before Backup")', { timeout: 30_000 });
  assert.equal(await page.locator('.directory-row:has-text("After Backup")').count(), 0);
  step("restore restarted the service and brought back the saved state");
}

await open("appearance");
await page.screenshot({ path: join(OUTPUT, "settings-desktop-dark.png") });
await open("backup");
await page.waitForSelector("[data-backup]");
await page.screenshot({ path: join(OUTPUT, "settings-backup-desktop-dark.png") });

const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, storageState: await context.storageState() });
const phonePage = await phone.newPage();
for (const name of PAGES) {
  await phonePage.goto(`${URL}#/settings/${name}`);
  await phonePage.waitForSelector(".settings-detail h1");
  await phonePage.waitForTimeout(150);
  const overflow = await phonePage.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
  assert.equal(overflow, false, `${name} overflows on a phone`);
}
await phonePage.goto(`${URL}#/settings/models`);
await phonePage.waitForTimeout(800);
await phonePage.screenshot({ path: join(OUTPUT, "settings-mobile-dark.png") });
step("all Settings pages fit a phone");

await restoreTheme();
await browser.close();
assert.deepEqual(errors, []);
console.log("Settings flow passed");
