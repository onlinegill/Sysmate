// Screenshots of the redesigned pages, in light, dark and on a phone.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { keepTheme } from "./theme-guard.mjs";

const URL = process.env.SYSMATE_URL ?? "http://127.0.0.1:19790/";
const OUTPUT = join(dirname(fileURLToPath(import.meta.url)), "results");
const browser = await chromium.launch({ channel: "chrome" });
for (const [name, viewport] of [["desktop", { width: 1440, height: 900 }], ["phone", { width: 390, height: 844 }]]) {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  await page.goto(URL);
  await page.fill("#login-password", process.env.SYSMATE_TEST_PASSWORD);
  await page.click(".login-submit");
  await page.waitForSelector("#app-shell");
  const restore = await keepTheme(page);
  for (const theme of ["daylight", "graphite"]) {
    await page.goto(`${URL}#/settings/appearance`);
    await page.check(`input[name="sysmate.appearance.theme"][value="${theme}"]`, { force: true });
    await page.waitForTimeout(400);
    await page.screenshot({ path: join(OUTPUT, `appearance-${name}-${theme}.png`) });
    await page.goto(`${URL}#/settings/connectors`);
    await page.waitForSelector(".connector-card");
    await page.waitForTimeout(400);
    await page.screenshot({ path: join(OUTPUT, `connectors-${name}-${theme}.png`) });
    await page.goto(`${URL}#/browser`);
    await page.waitForSelector("#browser-view");
    await page.waitForTimeout(1200);
    await page.screenshot({ path: join(OUTPUT, `browser-${name}-${theme}.png`) });
  }
  await restore();
  await context.close();
}
await browser.close();
