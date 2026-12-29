// Always allow: a bot toggle, a chat toggle, the approval card choices, an automation toggle, and a restart.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chromium } from "playwright-core";

const URL = process.env.SYSMATE_URL ?? "http://127.0.0.1:19790/";
const step = (text) => console.log(`  ok: ${text}`);
const browser = await chromium.launch({ channel: "chrome" });
const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
const errors = [];
page.on("pageerror", (error) => errors.push(String(error)));
const signIn = async () => {
  await page.goto(URL);
  // Sessions are kept in the database, so after a restart the page can open already signed in.
  await page.waitForSelector("#login-password, #app-shell");
  if (await page.locator("#login-password").count()) {
    await page.fill("#login-password", process.env.SYSMATE_TEST_PASSWORD);
    await page.click(".login-submit");
  }
  await page.waitForSelector("#app-shell");
};
const rpc = (method, params) => page.evaluate(async ([name, input]) => {
  const session = await (await fetch("/v1/auth/session")).json();
  return (await fetch("/v1/rpc", { method: "POST", headers: { "content-type": "application/json", "x-sysmate-csrf": session.csrfToken }, body: JSON.stringify({ method: name, params: input }) })).json();
}, [method, params]);
// The send button turns into Stop while a reply runs, so wait for it to start, then for it to end.
const idle = async () => {
  await page.waitForSelector('#chat-send[aria-label="Stop reply"]', { timeout: 20_000 }).catch(() => undefined);
  await page.waitForSelector('#chat-send[aria-label="Send message"]', { timeout: 150_000 });
};
const ask = async (text) => {
  await page.fill("#chat-input", text);
  await page.press("#chat-input", "Enter");
  await page.waitForURL(/#\/chat\/[\w-]+$/, { timeout: 60_000 });
};
await signIn();

// A bot with the toggle on: saved from the editor, then used.
await page.goto(`${URL}#/bots`);
await page.click("#new-bot-button");
await page.fill("#bot-name", "Trusted");
await page.fill("#bot-instructions", "When asked to run a command, use the terminal_run tool with exactly that command.");
await page.check('input[name="terminal_run"]');
await page.check("#bot-always-allow");
await page.click('button:has-text("Save bot")');
await page.waitForSelector("#start-bot-chat");
step("the bot editor saves Always allow tool calls");
await page.click("#start-bot-chat");
await page.waitForSelector("#chat-model-select:not([disabled])");
await ask("Run this command: echo trusted-ok");
await idle();
assert.equal(await page.locator(".approval-actions").count(), 0, "no prompt appeared");
await page.waitForSelector('.approval-card[data-status="auto"]');
assert.match(await page.textContent(".chat-view, #chat-view"), /Allowed automatically/);
step("a bot with it on runs a command with no prompt, and the card says so");
const activity = (await rpc("activity.list", {})).result;
assert.ok(activity.some((entry) => /auto-approved$/.test(entry.label)));
step("the activity log records it as auto-approved");

// A bot with it off: the card offers four choices, and the chat choice sticks to this chat.
await page.goto(`${URL}#/bots`);
await page.click("#new-bot-button");
await page.fill("#bot-name", "Careful");
await page.fill("#bot-instructions", "When asked to run a command, use the terminal_run tool with exactly that command.");
await page.check('input[name="terminal_run"]');
await page.click('button:has-text("Save bot")');
await page.waitForSelector("#start-bot-chat");
await page.click("#start-bot-chat");
await page.waitForSelector("#chat-model-select:not([disabled])");
await ask("Run this command: echo careful-one");
await page.waitForSelector(".approval-actions", { timeout: 150_000 });
const buttons = (await page.locator(".approval-actions button:visible").allInnerTexts()).map((text) => text.trim());
assert.deepEqual(buttons, ["Deny", "Always allow for this bot", "Always allow in this chat", "Allow once"]);
step("the approval card offers Deny, Always allow for this bot, Always allow in this chat and Allow once");
assert.equal(await page.locator('#chat-always-allow[aria-checked="true"]').count(), 0);
await page.click('.approval-actions button[data-always="chat"]');
await idle();
await page.waitForSelector('#chat-always-allow[aria-checked="true"]');
assert.match(await page.textContent("#chat-always-allow"), /Always allow on/);
step("choosing it for this chat switches the header toggle on and visibly");
await page.fill("#chat-input", "Run this command: echo careful-two");
await page.press("#chat-input", "Enter");
await idle();
assert.equal(await page.locator(".approval-actions").count(), 0);
await page.click("#chat-always-allow");
await page.waitForSelector('#chat-always-allow[aria-checked="false"]');
step("later calls in the chat run without a prompt, and the toggle turns it back off");
await page.fill("#chat-input", "Run this command: echo careful-three");
await page.press("#chat-input", "Enter");
await page.waitForSelector(".approval-actions", { timeout: 150_000 });
step("with the toggle off again, the next call asks");
await page.click('.approval-actions button[data-always="bot"]');
await idle();
const bots = (await rpc("bot.list", {})).result;
assert.equal(bots.find((bot) => bot.name === "Careful").alwaysAllow, true);
step("Always allow for this bot turns the bot's toggle on");

// An automation toggle.
await page.goto(`${URL}#/automations`);
await page.click("#new-routine");
await page.fill("#routine-name", "Quiet job");
await page.fill("#routine-instruction", "Say done.");
await page.check("#routine-run-without-asking");
await page.click('button:has-text("Save automation")');
await page.waitForSelector("#routine-asking:has-text('Runs without asking')");
step("the automation editor saves Run without asking");

// Persistence across a restart.
execFileSync("docker", ["restart", "sysmate-qa-sysmate-1"], { stdio: "ignore" });
for (let attempt = 0; attempt < 60; attempt += 1) {
  const up = await fetch(URL).then((response) => response.ok, () => false);
  if (up) break;
  await new Promise((resolve) => setTimeout(resolve, 1000));
}
await signIn();
const after = (await rpc("bot.list", {})).result;
assert.equal(after.find((bot) => bot.name === "Trusted").alwaysAllow, true);
assert.equal(after.find((bot) => bot.name === "Careful").alwaysAllow, true);
assert.equal((await rpc("routine.list", {})).result.find((routine) => routine.name === "Quiet job").runWithoutAsking, true);
await page.goto(`${URL}#/bots`);
await page.click('button[aria-label="Edit Trusted"]');
await page.waitForSelector("#bot-detail:has-text('Always allows tool calls')");
await page.click("#edit-bot");
await page.waitForSelector("#bot-always-allow");
assert.equal(await page.isChecked("#bot-always-allow"), true);
step("both toggles survive a restart and show in their editors");

assert.deepEqual(errors, []);
await browser.close();
console.log("Always allow flow passed");
