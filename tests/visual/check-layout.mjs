// Every page, on desktop and phone, in light and dark: no sideways scroll, nothing cut off, no errors.
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { keepTheme } from "./theme-guard.mjs";

const URL = process.env.SYSMATE_URL ?? "http://127.0.0.1:19790/";
const OUTPUT = join(dirname(fileURLToPath(import.meta.url)), "results");
const SETTINGS = ["shortcuts", "appearance", "notifications", "agents", "models", "accounts", "summarizer", "connectors", "logins", "voice", "mcp", "skills", "heartbeat", "backup"];
const PAGES = ["home", "chat", "activity", "automations", "browser", "documents", "dashboards", "memory", "files", "terminal", "bots", "teams", ...SETTINGS.map((name) => `settings/${name}`)];
const problems = [];
const browser = await chromium.launch({ channel: "chrome" });
for (const [size, viewport] of [["desktop", { width: 1440, height: 900 }], ["phone", { width: 390, height: 844 }]]) {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  page.on("pageerror", (error) => problems.push(`${size}: ${error}`));
  page.on("console", (message) => { if (message.type() === "error" && !/favicon|401|Failed to load resource/.test(message.text())) problems.push(`${size}: ${message.text()}`); });
  await page.goto(URL);
  await page.fill("#login-password", process.env.SYSMATE_TEST_PASSWORD);
  await page.click(".login-submit");
  await page.waitForSelector("#app-shell");
  const restore = await keepTheme(page);
  for (const theme of ["daylight", "graphite"]) {
    await page.evaluate(async (value) => {
      const session = await (await fetch("/v1/auth/session")).json();
      await fetch("/v1/rpc", { method: "POST", headers: { "content-type": "application/json", "x-sysmate-csrf": session.csrfToken }, body: JSON.stringify({ method: "settings.set", params: { key: "sysmate.appearance.theme", value } }) });
    }, theme);
    await page.reload();
    await page.waitForSelector("#app-shell");
    for (const name of PAGES) {
      await page.evaluate((hash) => { location.hash = `#/${hash}`; }, name);
      await page.waitForTimeout(450);
      const result = await page.evaluate(() => ({
        wide: document.documentElement.scrollWidth - innerWidth,
        cut: [...document.querySelectorAll("button, a.button, input, select, textarea")]
          .filter((item) => { const box = item.getBoundingClientRect(); return box.width > 0 && (box.left < -1 || box.right > innerWidth + 1) && !item.closest(".settings-nav, [class*=tabs], .sidebar, .browser-tabs"); })
          .slice(0, 3).map((item) => item.id || item.textContent?.trim().slice(0, 24) || item.tagName),
      }));
      if (result.wide > 1) problems.push(`${size} ${theme} ${name}: page scrolls sideways by ${result.wide}px`);
      if (result.cut.length) problems.push(`${size} ${theme} ${name}: cut off: ${result.cut.join(", ")}`);
      if (theme === "graphite") await page.screenshot({ path: join(OUTPUT, `page-${size}-${name.replace("/", "-")}.png`) });
    }
  }
  await restore();
  await context.close();
}
await browser.close();
console.log(problems.join("\n"));
console.log(`${PAGES.length} pages checked, ${problems.length} problems`);
assert.equal(problems.length, 0);
