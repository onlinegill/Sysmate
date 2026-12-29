// Voice with a stand-in speech engine, because a test browser has no microphone.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { keepTheme } from "./theme-guard.mjs";

const URL = process.env.SYSMATE_URL ?? "http://127.0.0.1:19790/";
const browser = await chromium.launch({ channel: "chrome" });
const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
await page.addInitScript(() => {
  window.SpeechRecognition = window.webkitSpeechRecognition = class {
    start() { window.heard = this; }
    stop() { this.onend?.(); }
  };
  window.spokenText = [];
  speechSynthesis.speak = (utterance) => window.spokenText.push(utterance.text);
});
await page.goto(URL);
await page.fill("#login-password", process.env.SYSMATE_TEST_PASSWORD);
await page.click(".login-submit");
await page.waitForSelector("#app-shell");
await keepTheme(page);
await page.goto(`${URL}#/settings/voice`);
await page.check('input[name="sysmate.voice.input"]');
await page.check('input[name="sysmate.voice.replies"]');
await page.click("#voice-test");
assert.equal((await page.evaluate(() => window.spokenText)).length, 1);
await page.goto(`${URL}#/chat`);
await page.waitForSelector("#chat-mic");
await page.click("#chat-mic");
await page.evaluate(() => window.heard.onresult({ results: [[{ transcript: "Reply with the single word " }], [{ transcript: "ready" }]] }));
assert.equal(await page.inputValue("#chat-input"), "Reply with the single word ready");
await page.keyboard.press("Control+Shift+M");
await page.waitForSelector('#chat-mic[aria-pressed="false"]');
await page.press("#chat-input", "Enter");
await page.waitForTimeout(1000);
await page.waitForSelector('#chat-send[aria-label="Send message"]', { timeout: 90_000 });
await page.waitForTimeout(800);
assert.ok((await page.evaluate(() => window.spokenText)).length >= 2, "the reply was read aloud");
await page.goto(`${URL}#/settings/voice`);
await page.uncheck('input[name="sysmate.voice.input"]');
await page.uncheck('input[name="sysmate.voice.replies"]');
await browser.close();
console.log("Voice flow passed");
