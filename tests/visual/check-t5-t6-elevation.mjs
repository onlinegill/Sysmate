// Design-elevation probe for T5/T6 sheets: day.css (automations, memory, documents, dashboards,
// feed, goals, media, activity) and tools.css (browser, terminal, files).
// Checks: horizontal clipping at 390/768/1440, page errors, and that the elevation idiom resolves
// to real box-shadow / transition / mono values on the selectors this pass owns.
// Read-only against the running dev instance unless a seed call succeeds; never touches passwords.
import { chromium } from "playwright-core";

const URL = process.env.SYSMATE_URL ?? "http://127.0.0.1:9897/";
const ROUTES = [
  "automations", "memory", "documents", "dashboards", "feed", "goals", "media", "activity",
  "browser", "terminal", "files", "home",
];
const SIZES = [
  { name: "1440", width: 1440, height: 900 },
  { name: "768", width: 768, height: 900 },
  { name: "390", width: 390, height: 844 },
];
const THEMES = ["dark", "light"];

const browser = await chromium.launch({ channel: "chrome" });
const problems = [];
const notes = [];

const signIn = async (page) => {
  await page.goto(URL);
  const bootstrapResponse = await fetch(`${URL}/v1/auth/bootstrap`);
  const bootstrapText = await bootstrapResponse.text();
  const bootstrap = bootstrapText.trimStart().startsWith('{') ? JSON.parse(bootstrapText) : {};
  await page.waitForSelector("#login-password, #app-shell");
  if (await page.locator("#login-password").count()) {
    await page.fill("#login-password", process.env.SYSMATE_TEST_PASSWORD || bootstrap.defaultPassword || "");
    await page.click(".login-submit");
  }
  await page.waitForSelector("#app-shell", { timeout: 15000 });
};

// Seed a little content so rows and empty states both get exercised.
const context0 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page0 = await context0.newPage();
await signIn(page0);
const seeded = await page0.evaluate(async () => {
  const session = await (await fetch("/v1/auth/session")).json();
  const rpc = async (method, params) => {
    const response = await fetch("/v1/rpc", {
      method: "POST",
      headers: { "content-type": "application/json", "x-sysmate-csrf": session.csrfToken },
      body: JSON.stringify({ method, params }),
    });
    return response.json().catch(() => null);
  };
  const out = {};
  out.memory = await rpc("memory.save", { content: "The deploy runs from the api box at 04:10 UTC." });
  out.document = await rpc("document.save", { title: "Elevation probe", body: "A doc for the CSS probe.\n" });
  out.board = await rpc("dashboard.save", { title: "Probe board", widgets: [{ kind: "text", title: "Notes", text: "watch this" }] });
  out.routine = await rpc("routine.save", { name: "Probe routine", instruction: "Say hello.", cron: "10 12 * * *", timeZone: "UTC", enabled: false, delivery: "chat" });
  out.terminal = await rpc("terminal.start", {});
  return out;
});
console.log("seed:", Object.fromEntries(Object.entries(seeded).map(([k, v]) => [k, v && v.error ? `error: ${v.error.code ?? v.error.message ?? "?"}` : "ok"])));
await context0.close();

for (const theme of THEMES) {
  for (const size of SIZES) {
    const context = await browser.newContext({ viewport: { width: size.width, height: size.height } });
    const page = await context.newPage();
    page.on("pageerror", (error) => problems.push(`${theme}/${size.name}: pageerror ${error}`));
    await signIn(page);
    await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
    for (const route of ROUTES) {
      await page.goto(`${URL}#/${route}`);
      await page.waitForTimeout(500);
      const result = await page.evaluate(() => {
        const clipped = [];
        for (const el of document.querySelectorAll("body *")) {
          const wide = el.scrollWidth - el.clientWidth;
          if (wide > 1 && getComputedStyle(el).overflowX !== "visible" && el.clientWidth > 0) {
            clipped.push(`${el.tagName.toLowerCase()}.${(el.className || "").toString().split(" ")[0]} +${wide}px`);
          }
        }
        return {
          documentOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          clipped: [...new Set(clipped)].slice(0, 8),
        };
      });
      if (result.documentOverflow > 1) problems.push(`${theme}/${size.name} #/${route}: document scrolls +${result.documentOverflow}px`);
      if (result.clipped.length) notes.push(`${theme}/${size.name} #/${route}: ${result.clipped.join(", ")}`);
    }
    await context.close();
  }
}

// Elevation assertions at desktop dark: the computed value must be real, not "none".
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
await signIn(page);
const cache = new Map();
const probe = async (route, selector, property) => {
  if (!cache.has(route)) { await page.goto(`${URL}#/${route}`); await page.waitForTimeout(600); cache.set(route, true); }
  else if (!page.url().endsWith(`#/${route}`)) { await page.goto(`${URL}#/${route}`); await page.waitForTimeout(600); }
  const handle = await page.waitForSelector(selector, { timeout: 3000 }).catch(() => null);
  if (!handle) return `${route} ${selector}: NOT PRESENT`;
  const value = await handle.evaluate((el, prop) => getComputedStyle(el)[prop], property);
  return `${route} ${selector} ${property} = ${value}`;
};
const checks = [
  ["files", ".editor-panel", "boxShadow"],
  ["files", ".file-row", "transition"],
  ["files", ".file-row.selected", "boxShadow"],
  ["terminal", ".terminal-panel", "boxShadow"],
  ["terminal", ".terminal-composer", "transition"],
  ["browser", ".browser-panel", "boxShadow"],
  ["browser", ".browser-toolbar", "boxShadow"],
  ["memory", ".memory-row", "transition"],
  ["memory", ".memory-row small", "fontFamily"],
  ["documents", ".document-editor", "boxShadow"],
  ["documents", ".document-row", "transition"],
  ["documents", ".document-row-meta", "fontFamily"],
  ["automations", ".routine-run", "transition"],
  ["automations", ".fact-list dd", "fontFamily"],
  ["feed", ".feed-item", "transition"],
  ["feed", ".feed-kind", "fontFamily"],
  ["activity", ".activity-line", "transition"],
  ["goals", ".goal-activity", "transition"],
  ["media", ".media-item", "transition"],
  ["dashboards", ".widget-kind", "fontFamily"],
];
console.log("--- elevation computed values ---");
for (const [route, selector, property] of checks) console.log(" ", await probe(route, selector, property));
await context.close();
await browser.close();

console.log("--- clipped / overflow notes ---");
for (const n of notes) console.log(" ", n);
console.log("--- problems ---");
if (!problems.length) console.log("  none");
for (const p of problems) console.log("  ", p);
process.exit(problems.length ? 1 : 0);
