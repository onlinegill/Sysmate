// Proves a real schedule fires by itself, keeps firing after a restart, and that memory,
// profiles and Home work through the real UI.
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const URL = process.env.SYSMATE_URL ?? "http://127.0.0.1:19897/";
const OUTPUT = join(dirname(fileURLToPath(import.meta.url)), "results");
const FIRE = 100_000;
const step = (text) => console.log(`  ok: ${text}`);

mkdirSync(OUTPUT, { recursive: true });
const browser = await chromium.launch({ channel: "chrome" });
const context = await browser.newContext({ viewport: { width: 1440, height: 799 }, deviceScaleFactor: 1 });
const page = await context.newPage();
const errors = [];
page.on("pageerror", (error) => errors.push(String(error)));
const signIn = async () => {
  await page.goto(URL);
  await page.waitForSelector("#login-password, #app-shell");
  if (await page.$("#login-password")) {
    await page.fill("#login-password", process.env.SYSMATE_TEST_PASSWORD);
    await page.click(".login-submit");
  }
  await page.waitForSelector("#app-shell");
};
const scheduledRuns = () => page.locator('.routine-run:has-text("On schedule")').count();
const waitForRuns = async (count) => {
  for (let elapsed = 0; elapsed < FIRE; elapsed += 2000) {
    if ((await scheduledRuns()) >= count && (await page.locator('.routine-run[data-status="running"]').count()) === 0) return;
    await page.waitForTimeout(2000);
  }
  assert.fail(`Expected ${count} scheduled runs`);
};

await signIn();
await page.goto(`${URL}#/automations`);
await page.waitForSelector("#automations-view");
await page.click("#new-routine");
await page.fill("#routine-name", "Minute check");
await page.fill("#routine-instruction", "Reply with exactly: automation-ok");
await page.selectOption("#routine-repeat", "custom");
await page.fill("#routine-cron", "nonsense");
await page.click('button:has-text("Save automation")');
await page.waitForSelector('#routine-detail [role="alert"]');
step("a bad schedule is refused");

await page.fill("#routine-cron", "* * * * *");
await page.selectOption("#routine-delivery", "brief");
await page.click('button:has-text("Save automation")');
await page.waitForSelector('#routine-detail h2:has-text("Minute check")');
await page.waitForSelector('#routine-next:has-text("Paused")');
await page.click("#toggle-routine");
await page.waitForFunction(() => !/Paused/.test(document.querySelector("#routine-next")?.textContent ?? "Paused"));
step("automation saved paused, then turned on");

await waitForRuns(1);
assert.match(await page.textContent(".routine-run"), /automation-ok/);
await page.screenshot({ path: join(OUTPUT, "automations-desktop-dark.png") });
step("the schedule fired by itself with the real model");

if (process.env.SYSMATE_RESTART) {
  execSync(process.env.SYSMATE_RESTART, { stdio: "ignore" });
  await page.waitForTimeout(3500);
  const url = page.url();
  await signIn();
  await page.goto(url);
  await page.waitForSelector("#routine-next");
  await page.waitForSelector('.routine-run:has-text("On schedule")', { timeout: 15_000 });
  const before = await scheduledRuns();
  assert.ok(before >= 1, "history survived");
  await waitForRuns(before + 1);
  step("after a real restart, history stayed and the schedule fired again");
}

await page.click("#toggle-routine");
await page.waitForSelector('#routine-next:has-text("Paused")');
await page.waitForTimeout(800);
const stopped = await scheduledRuns();
await page.click("#run-routine");
await page.waitForSelector('.routine-run:has-text("Run now")', { timeout: FIRE });
await page.waitForSelector('.routine-run[data-status="running"]', { state: "detached", timeout: FIRE });
assert.equal(await scheduledRuns(), stopped);
step("pausing stops the schedule, and Run now still works");

await page.goto(`${URL}#/home`);
await page.waitForSelector('#home-view:has-text("Minute check")');
await page.fill("#todo-input", "Call the bank");
await page.press("#todo-input", "Enter");
await page.waitForSelector('.todo-list li:has-text("Call the bank")');
await page.click("#add-card");
await page.fill("#card-title", "Reminder");
await page.fill("#card-text", "Water the plants");
await page.click('button:has-text("Save card")');
await page.waitForSelector('.home-card:has-text("Water the plants")');
await page.reload();
await page.waitForSelector('.home-card:has-text("Water the plants")');
await page.locator("#home-view").scrollIntoViewIfNeeded();
await page.screenshot({ path: join(OUTPUT, "home-brief-desktop-dark.png") });
await page.click('.todo-list li:has-text("Call the bank") input[type="checkbox"]');
await page.waitForSelector('.todo-list li:has-text("Call the bank")', { state: "detached" });
step("Home brief shows the automation, and to-dos and cards work and persist");

await page.goto(`${URL}#/memory`);
await page.waitForSelector("#memory-view");
await page.fill("#memory-input", "My project codename is Heron");
await page.press("#memory-input", "Enter");
await page.waitForSelector('.memory-row:has-text("Heron")');
await page.goto(`${URL}#/chat`);
await page.waitForSelector("#chat-model-select:not([disabled])");
await page.fill("#chat-input", "What is my project codename? Answer with just the word.");
await page.press("#chat-input", "Enter");
await page.waitForSelector(".chat-message-assistant", { timeout: FIRE });
await page.waitForSelector('#chat-send[aria-label="Send message"]', { timeout: FIRE });
assert.match((await page.textContent(".chat-message-assistant .chat-message-markdown")).toLowerCase(), /heron/);
step("the real model recalled a saved memory");

await page.click('.profile-switch-tab[data-profile="work"]');
await page.waitForTimeout(1500);
await page.waitForSelector("#app-shell");
assert.equal(await page.locator(".profile-switch-tab.active").getAttribute("data-profile"), "work");
await page.goto(`${URL}#/chat`);
await page.reload();
await page.waitForSelector("#chat-model-select:not([disabled])");
assert.equal(await page.locator(".sidebar-session-list .sidebar-session").count(), 0);
await page.fill("#chat-input", "What is my project codename? If you don't know, say unknown.");
await page.press("#chat-input", "Enter");
await page.waitForSelector(".chat-message-assistant", { timeout: FIRE });
await page.waitForSelector('#chat-send[aria-label="Send message"]', { timeout: FIRE });
assert.doesNotMatch((await page.textContent(".chat-message-assistant .chat-message-markdown")).toLowerCase(), /heron/);
await page.goto(`${URL}#/automations`);
await page.waitForSelector("#automations-view");
assert.equal(await page.locator(".directory-row").count(), 0);
step("the Work profile can't see Personal chats, automations or memory");

await page.click('.profile-switch-tab[data-profile="personal"]');
await page.waitForTimeout(1500);
await page.waitForSelector("#app-shell");
await page.goto(`${URL}#/automations`);
await page.reload();
await page.waitForSelector('.directory-row:has-text("Minute check")');
await page.click('.directory-row:has-text("Minute check")');
await page.click("#delete-routine");
await page.waitForSelector('.directory-row:has-text("Minute check")', { state: "detached" });
step("Personal is intact, and the automation deletes");

await browser.close();
assert.deepEqual(errors, []);
console.log("Automations flow passed");
