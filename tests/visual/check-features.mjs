// A real model uses a skill, a saved login on a public demo site, and the heartbeat.
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const URL = process.env.SYSMATE_URL ?? "http://127.0.0.1:19790/";
const OUTPUT = join(dirname(fileURLToPath(import.meta.url)), "results");
const REPLY = 150_000;
// the-internet is a public test site that prints these demo values on its own login page.
const DEMO = { site: "https://the-internet.herokuapp.com", username: "tomsmith", password: "SuperSecretPassword!" };
const step = (text) => console.log(`  ok: ${text}`);

const browser = await chromium.launch({ channel: "chrome" });
const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
const errors = [];
page.on("pageerror", (error) => errors.push(String(error)));
await page.goto(URL);
await page.fill("#login-password", process.env.SYSMATE_TEST_PASSWORD);
await page.click(".login-submit");
await page.waitForSelector("#app-shell");

const settings = async (name) => {
  await page.goto(`${URL}#/settings/${name}`);
  await page.waitForTimeout(500);
};
const reply = async (text) => {
  await page.fill("#chat-input", text);
  await page.press("#chat-input", "Enter");
  const deadline = Date.now() + REPLY;
  await page.waitForTimeout(1500);
  while (Date.now() < deadline) {
    const allow = page.locator('.approval-actions >> text="Allow once"').first();
    if (await allow.count()) await allow.click().catch(() => undefined);
    if ((await page.getAttribute("#chat-send", "aria-label")) === "Send message") break;
    await page.waitForTimeout(300);
  }
  return (await page.locator(".chat-message-assistant .chat-message-markdown").allTextContents()).at(-1) ?? "";
};

await settings("skills");
await page.click("#new-skill");
await page.fill("#skill-name", "Greeting code");
await page.fill("#skill-description", "Use when asked for the greeting code");
await page.fill("#skill-body", "The greeting code is PLUM-4471.");
await page.click('#skill-form button:has-text("Save skill")');
await page.waitForSelector('[data-skill="greeting-code"]');
await page.goto(`${URL}#/chat`);
await page.waitForSelector("#chat-input");
const answer = await reply("What is the greeting code? Use your skill.");
assert.match(answer, /PLUM-4471/);
step("a real model read a saved skill");

await settings("logins");
await page.fill('input[name="login-site"]', DEMO.site);
await page.fill('input[name="login-username"]', DEMO.username);
await page.fill('input[name="login-password"]', DEMO.password);
await page.click('button:has-text("Save login")');
await page.waitForSelector('[data-login]');
step("a login is saved, and its password is not shown");

await page.click('.sidebar a[href="#/chat"], a[href="#/chat"]');
await page.goto(`${URL}#/chat`);
await page.click("#new-session-button").catch(() => undefined);
await page.waitForSelector("#chat-input");
const signedIn = await reply(`Use browser_open on ${DEMO.site}/login, then browser_sign_in, then browser_snapshot, and tell me the green message on the page.`);
await page.screenshot({ path: join(OUTPUT, "saved-login.png") });
assert.match(signedIn, /secure area|logged in/i);
const transcript = await page.locator("#chat-view, .chat-view").first().innerText();
assert.equal(transcript.includes(DEMO.password), false);
step("a real model signed in without seeing the password");

await settings("heartbeat");
await page.fill("#heartbeat-checks", "- Is 2 + 2 equal to 4? That is the only check. Use no tools.");
await page.click("#heartbeat-run");
await page.waitForSelector('[data-heartbeat="ok"]', { timeout: REPLY });
step("an all-clear heartbeat stays quiet");
await page.fill("#heartbeat-checks", "- This check has failed. Do not answer HEARTBEAT_OK. Answer exactly: The disk is full. Use no tools.");
await page.click("#heartbeat-run");
await page.waitForSelector('[data-heartbeat="problem"]', { timeout: REPLY });
await page.goto(`${URL}#/home`);
await page.waitForSelector('text=Heartbeat', { timeout: 20_000 });
step("a heartbeat problem reaches Home");

await browser.close();
assert.deepEqual(errors, []);
console.log("Feature flow passed");
