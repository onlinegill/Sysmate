// Runs real conversations against the real model in a real browser.
// SYSMATE_RESTART, when set, is a shell command that restarts the server under test.
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const URL = process.env.SYSMATE_URL ?? "http://127.0.0.1:19897/";
const OUTPUT = join(dirname(fileURLToPath(import.meta.url)), "results");
const REPLY = 90_000;
const lastReply = ".chat-message-assistant:last-of-type";
const step = (text) => console.log(`  ok: ${text}`);

mkdirSync(OUTPUT, { recursive: true });
const browser = await chromium.launch({ channel: "chrome" });
const context = await browser.newContext({ viewport: { width: 1440, height: 799 }, deviceScaleFactor: 1 });
const page = await context.newPage();
const errors = [];
page.on("pageerror", (error) => errors.push(String(error)));
page.on("dialog", (dialog) => { errors.push(`Unexpected dialog: ${dialog.message()}`); void dialog.dismiss(); });

const send = async (text) => {
  await page.fill("#chat-input", text);
  await page.press("#chat-input", "Enter");
};
const waitForSendButton = async () => {
  await page.waitForSelector('#chat-send[aria-label="Send message"]', { timeout: REPLY }).catch(async (error) => {
    console.log("Stuck on:", (await page.textContent(".chat-message-list")).slice(0, 700));
    throw error;
  });
};
const assistantText = async () =>
  (await page.locator(".chat-message-assistant .chat-message-markdown").allTextContents()).join("\n");

await page.goto(URL);
await page.fill("#login-password", process.env.SYSMATE_TEST_PASSWORD);
await page.click(".login-submit");
await page.waitForSelector("#app-shell");
await page.goto(`${URL}#/chat`);
await page.waitForSelector("#chat-model-select:not([disabled])");
assert.equal(await page.isDisabled("#chat-send"), true);
step(`model list loaded: ${await page.inputValue("#chat-model-select")}`);

// Streaming, saved history and context.
await send("In this chat only, the code word is cobalt. Do not use any tools. Reply with one short sentence.");
await page.waitForSelector('#chat-send[aria-label="Stop reply"]', { timeout: REPLY });
await page.waitForURL(/#\/chat\/[\w-]+$/, { timeout: REPLY });
await waitForSendButton();
assert.match(page.url(), /#\/chat\/[\w-]+$/);
assert.ok((await assistantText()).trim().length > 0, "reply has text");
assert.match(await page.textContent(".chat-message-meta"), /tokens/);
step("reply streamed, with time and tokens");
assert.match(await page.textContent(".sidebar-session-list"), /In this chat only/);
assert.equal(await page.locator(".conversation-rail").count(), 0);
step("session appears in the sidebar");

await page.reload();
await page.waitForSelector(".chat-message-assistant");
step("conversation survives a reload");

await send("What was the code word? Do not use any tools. Answer with just the word.");
await page.waitForSelector(".chat-message-assistant >> nth=1", { timeout: REPLY });
await waitForSendButton();
assert.match((await assistantText()).toLowerCase(), /cobalt/);
step("model used earlier messages as context");

// A real restart in the middle of a conversation.
if (process.env.SYSMATE_RESTART) {
  execSync(process.env.SYSMATE_RESTART, { stdio: "ignore" });
  await page.waitForTimeout(3500);
  await page.reload();
  await page.waitForSelector(".chat-message-assistant");
  assert.match((await assistantText()).toLowerCase(), /cobalt/);
  await send("Repeat the code word once more. Do not use any tools. Answer with just the word.");
  await page.waitForSelector(".chat-message-assistant >> nth=2", { timeout: REPLY });
  await waitForSendButton();
  const replies = await page.locator(".chat-message-assistant .chat-message-markdown").allTextContents();
  assert.match((replies.at(-1) ?? "").toLowerCase(), /cobalt/);
  step("chat and its context survived a service restart");
}

// Model output and user text stay inert.
await page.goto(`${URL}#/chat`);
await page.waitForSelector(".chat-empty");
await send('<img src=x onerror="alert(1)"> Reply only with: ok');
await page.waitForSelector(".chat-message-user");
await waitForSendButton();
assert.equal(await page.locator(".chat-message img").count(), 0);
assert.match(await page.textContent(".chat-message-user .chat-message-markdown"), /<img src=x/);
step("HTML in a message is shown as text");

// Approvals, with the real model calling the real tool.
const noteTitle = (process.env.SYSMATE_NOTE_TITLE ?? `sysmate test ${Date.now()}`);
const askForNote = async (title) => {
  await page.goto(`${URL}#/chat`);
  await page.waitForSelector(".chat-empty");
  await send(`Use the create_note tool now to save a note titled "${title}" with the text "from the browser test".`);
  await page.waitForSelector(".approval-actions", { timeout: REPLY });
};

await askForNote(`${noteTitle} denied`);
await page.screenshot({ path: join(OUTPUT, "chat-approval-desktop-dark.png") });
await page.click('.approval-actions >> text="Deny"');
await page.waitForSelector('.approval-result:has-text("Denied")');
await waitForSendButton();
step("denied request stayed denied");

await askForNote(noteTitle);
await page.click('.approval-actions >> text="Allow once"');
await page.waitForSelector('.approval-result:has-text("Allowed")');
await waitForSendButton();
await page.screenshot({ path: join(OUTPUT, "chat-approved-desktop-dark.png") });
step("allowed request ran and the model continued");

// Stop keeps what arrived.
await page.goto(`${URL}#/chat`);
await page.waitForSelector(".chat-empty");
await send("Reply directly in this chat without using any tools: write a very long story of at least 2000 words about a lighthouse.");
// A long reply can think silently for a while, so Stop must work with or without text.
await page.waitForSelector('#chat-send[aria-label="Stop reply"]', { timeout: REPLY });
await page.waitForTimeout(400);
await page.click("#chat-send");
await page.waitForSelector('.chat-message-note:has-text("Stopped.")', { timeout: REPLY });
step("Stop ended the reply");

// Search, clear and delete.
await page.fill("#sidebar-search", "Reply directly");
await page.waitForTimeout(150);
assert.equal(await page.locator(".sidebar-session-list .sidebar-session").count(), 1);
await page.fill("#sidebar-search", "no such session anywhere");
await page.waitForSelector('.sidebar-placeholder:has-text("No matching sessions.")');
await page.fill("#sidebar-search", "");
step("sidebar search filters real sessions");

await page.click("#clear-chat");
await page.click('dialog >> text="Cancel"');
assert.equal(await page.locator(".chat-message").count() > 0, true);
await page.click("#clear-chat");
await page.click('dialog >> text="Clear chat"');
await page.waitForSelector('.chat-empty:has-text("Conversation cleared")');
step("Clear chat asks first, then clears");

await page.click("#delete-chat");
await page.click('dialog >> text="Delete"');
await page.waitForURL(/#\/chat$/, { timeout: 5000 });
await page.waitForSelector('#chat-title:has-text("New conversation")');
step("Delete removes the conversation");

await page.goto(`${URL}#/home`);
await page.waitForSelector(".session-rows a");
await page.screenshot({ path: join(OUTPUT, "home-with-data-desktop-dark.png") });
await page.click(".session-rows a");
await page.waitForSelector("#chat-view");
await page.goto(`${URL}#/activity`);
await page.waitForSelector("#activity-library-feed .activity-line");
step("Home and Activity show real records");

// Phone layout with a real reply.
const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, storageState: await context.storageState() });
const phonePage = await phone.newPage();
await phonePage.goto(`${URL}#/chat`);
await phonePage.waitForSelector("#chat-model-select:not([disabled])");
await phonePage.fill("#chat-input", "Reply with one short sentence about tea.");
await phonePage.press("#chat-input", "Enter");
await phonePage.waitForSelector(".chat-message-assistant", { timeout: REPLY });
await phonePage.waitForSelector('#chat-send[aria-label="Send message"]', { timeout: REPLY });
await phonePage.screenshot({ path: join(OUTPUT, "chat-mobile-dark-live.png") });
const overflow = await phonePage.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
assert.equal(overflow, false);
step("phone chat works without overflow");

await browser.close();
assert.deepEqual(errors, []);
console.log("Chat flow passed");
