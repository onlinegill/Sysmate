// Drives every working control in a real browser and checks unbuilt ones stay disabled.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { keepTheme } from "./theme-guard.mjs";
import { SIZES, VIEWS } from "./layout.mjs";

const URL = process.env.SYSMATE_URL ?? "http://127.0.0.1:19897/";
const PASSWORD = process.env.SYSMATE_TEST_PASSWORD;
const USERNAME = process.env.SYSMATE_TEST_USERNAME ?? "admin";
const OUTPUT = join(dirname(fileURLToPath(import.meta.url)), "results");
const THEMES = [
  ["Violet Dark", "dark", null],
  ["Violet Light", "light", null],
  ["Graphite", "dark", "graphite"],
  ["Daylight", "light", "daylight"],
];

mkdirSync(OUTPUT, { recursive: true });
const browser = await chromium.launch({ channel: "chrome" });
const failures = [];

for (const [sizeName, viewport] of Object.entries(SIZES)) {
  const mobile = sizeName === "mobile";
  const context = await browser.newContext({ viewport, deviceScaleFactor: 1 });
  const page = await context.newPage();
  page.on("console", (message) => {
    // A 401 from the wrong password and the simulated health outage are expected.
    if (message.type() === "error" && !/401|ERR_FAILED/.test(message.text())) failures.push(message.text());
  });
  page.on("pageerror", (error) => failures.push(String(error)));

  await page.goto(URL);
  await page.fill("#login-username", USERNAME);
  await page.fill("#login-password", "wrong-password");
  await page.click(".login-submit");
  await page.waitForSelector("[role=alert]");
  await page.fill("#login-password", PASSWORD);
  await page.click(".login-submit");
  await page.waitForSelector("#app-shell");
  const restoreTheme = await keepTheme(page);
  // The host's own connected dot is the live indicator; the top bar no longer
  // carries a status badge.
  await page.goto(`${URL}#/home`);
  await page.waitForFunction(() => document.querySelector('[aria-live="polite"]')?.textContent?.trim() === "Host connected", undefined, { timeout: 20000 });

  const openMenu = async () => {
    if (mobile) {
      await page.click("#menu-button");
      await page.waitForSelector(".sidebar.open");
      await page.waitForTimeout(250);
    }
  };

  // Every view has a working address, survives reload and shows no overflow.
  for (const view of VIEWS) {
    await page.goto(`${URL}#/${view}`);
    await page.reload();
    await page.waitForSelector(`#${view}-view`);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    assert.equal(overflow, false, `${sizeName} ${view} overflows`);
  }

  // Follow a link out of the drawer: it navigates and closes the drawer, and doing
  // it again while already on that page only closes the drawer.
  await page.goto(`${URL}#/home`);
  await openMenu();
  await page.click('a.surface-switch-tab[data-view="chat"]');
  await page.waitForSelector("#chat-view");
  await page.waitForSelector(".sidebar.open", { state: "detached" });
  await openMenu();
  await page.click('a.surface-switch-tab[data-view="chat"]');
  await page.waitForSelector(".sidebar.open", { state: "detached" });

  // The places row is the way to the work pages. On a phone the row keeps the tabs
  // that fit and folds the rest into the More menu beside it.
  if (mobile) {
    await page.click("#placebar-more");
    await page.click('.topbar-more-menu a[href="#/files"]');
  } else {
    await page.click('a[data-view="files"]');
  }
  await page.waitForSelector("#files-view");
  assert.equal(await page.textContent("#breadcrumb-current"), "Files");
  await page.goBack();
  await page.waitForSelector("#chat-view");

  await page.goto(`${URL}#/home`);
  await page.fill(".composer-input", "Hello");
  await page.press(".composer-input", "Enter");
  await page.waitForSelector("#chat-view");
  await page.goto(`${URL}#/activity`);
  await page.click('a.button-soft[href="#/terminal"]');
  await page.waitForSelector("#terminal-view");

  if (mobile) {
    await page.click("#menu-button");
    await page.waitForSelector(".sidebar.open");
    await page.keyboard.press("Escape");
    await page.waitForSelector(".sidebar.open", { state: "detached" });
  } else {
    await page.keyboard.press("Control+k");
    assert.equal(await page.evaluate(() => document.activeElement?.id), "sidebar-search");
  }

  // Refresh really rechecks the host, and offline is shown truthfully. The poll
  // that runs every fifteen seconds answers both ways.
  if (!mobile) {
    await page.goto(`${URL}#/home`);
    await page.route("**/health", (route) => route.abort());
    await page.waitForFunction(() => document.querySelector('[aria-live="polite"]')?.textContent?.trim() === "Host offline", undefined, { timeout: 25000 });
    await page.unroute("**/health");
    await page.waitForFunction(() => document.querySelector('[aria-live="polite"]')?.textContent?.trim() === "Host connected", undefined, { timeout: 25000 });
  }

  // Every enabled button has a purpose. Anything unbuilt stays disabled.
  await page.goto(`${URL}#/chat`);
  await page.waitForSelector("#chat-view");
  for (const view of VIEWS) {
    await page.goto(`${URL}#/${view}`);
    await page.waitForSelector(`#${view}-view`);
    const inert = await page.evaluate(() =>
      [...document.querySelectorAll("button")]
        .filter((button) => !button.disabled && !button.id && !button.dataset.action)
        .map((button) => button.textContent),
    );
    assert.deepEqual(inert, [], `${view} has an enabled control with no action`);
  }

  // All four themes apply, persist through reload, and pass on both sizes.
  await page.goto(`${URL}#/home`);
  for (const [name, mode, palette] of THEMES) {
    await openMenu();
    await page.click("#theme-toggle");
    await page.click(`.appearance-option:has-text("${name}")`);
    // The choice is saved on the server before the theme applies; reload after it lands.
    await page.waitForFunction((mode) => document.documentElement.dataset.theme === mode, mode, { timeout: 10000 });
    await page.reload();
    await page.waitForSelector(`html[data-theme="${mode}"]`);
    await page.waitForSelector("#app-shell");
    await page.waitForFunction(() => document.querySelector('[aria-live="polite"]')?.textContent?.trim() === "Host connected", undefined, { timeout: 20000 });
    assert.equal(await page.getAttribute("html", "data-palette"), palette);
    if (palette) {
      for (const view of ["home", "chat", "files"]) {
        await page.goto(`${URL}#/${view}`);
        await page.waitForSelector(`#${view}-view`);
        await page.waitForTimeout(300);
        await page.screenshot({ path: join(OUTPUT, `${view}-${sizeName}-${palette}.png`) });
      }
      await page.goto(`${URL}#/home`);
    }
  }
  await openMenu();
  await page.click("#theme-toggle");
  await page.keyboard.press("Escape");
  await page.waitForSelector(".appearance-menu", { state: "detached" });
  // Escape also closes the mobile drawer behind the menu.
  await page.waitForTimeout(250);
  if (mobile && !(await page.$(".sidebar.open"))) await openMenu();
  await page.click("#theme-toggle");
  await page.click('.appearance-option:has-text("Violet Dark")');

  await restoreTheme();
  await page.click("#logout-button");
  await page.waitForSelector("#login-password");
  await page.goto(`${URL}#/chat`);
  await page.reload();
  await page.waitForSelector("#login-password");
  await context.close();
}
await browser.close();
console.log(failures.length ? failures.join("\n") : "Browser flow passed");
process.exit(failures.length ? 1 : 0);
