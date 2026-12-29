// Captures every page at one size and theme, with sample data, for design review.
// Usage: node shots-all.mjs <output folder> [theme] [width] [height]
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";

const URL = process.env.SYSMATE_URL ?? "http://127.0.0.1:19790/";
const [out = "shots", theme = "daylight", width = "1440", height = "900"] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ channel: "chrome" });
const page = await (await browser.newContext({ viewport: { width: Number(width), height: Number(height) }, timezoneId: "America/New_York" })).newPage();
await page.goto(URL);
await page.fill("#login-password", process.env.SYSMATE_TEST_PASSWORD);
await page.click(".login-submit");
await page.waitForSelector("#app-shell");
const rpc = (method, params) => page.evaluate(async ([name, input]) => {
  const session = await (await fetch("/v1/auth/session")).json();
  return (await fetch("/v1/rpc", { method: "POST", headers: { "content-type": "application/json", "x-sysmate-csrf": session.csrfToken }, body: JSON.stringify({ method: name, params: input }) })).json();
}, [method, params]);
await rpc("settings.set", { key: "sysmate.appearance.theme", value: theme });
const seeded = (await rpc("routine.list", {})).result ?? [];
let routine = seeded[0];
if (!routine) {
  routine = (await rpc("routine.save", { name: "Morning news", instruction: "Open the browser, search for the latest news and send me the top three headlines.", cron: "10 12 * * *", timeZone: "America/New_York", enabled: true, delivery: "chat" })).result;
  await rpc("bot.save", { name: "Ada", jobTitle: "Research assistant", instructions: "Find things out and keep it short.", tools: [] });
  await rpc("bot.save", { name: "Helper", jobTitle: "Help desk", instructions: "Answer support questions.", tools: [] });
}
const pages = ["home", "chat", "chat/seed-chat", "activity", "automations", `automations/${routine.id}`, "browser", "documents", "dashboards", "memory", "files", "terminal", "bots", "teams",
  ...["shortcuts", "appearance", "notifications", "agents", "models", "accounts", "summarizer", "connectors", "logins", "voice", "skills", "heartbeat", "backup"].map((name) => `settings/${name}`)];
for (const route of pages) {
  await page.goto(`${URL}#/${route}`);
  await page.reload();
  await page.waitForSelector("#app-shell");
  await page.waitForTimeout(700);
  await page.screenshot({ path: join(out, `${route.replaceAll("/", "-").slice(0, 24)}.png`) });
}
await browser.close();
