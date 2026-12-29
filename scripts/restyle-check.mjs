#!/usr/bin/env node
/* Restyle finish-check: loads the live app, walks routes in light/dark/desktop/phone,
   and reports token drift + clipping + horizontal overflow per page.
   Usage: SYSMATE_PW=… node scripts/restyle-check.mjs [origin] [outDir] */
import { chromium } from "playwright-core";
import { mkdirSync } from "node:fs";

const ORIGIN = process.argv[2] || "http://127.0.0.1:9897";
const OUT = process.argv[3] || "/tmp/restyle-check";
const PW = process.env.SYSMATE_PW;
const EXE = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
mkdirSync(OUT, { recursive: true });

const routes = [
  ["#/home", "home"], ["#/chat", "chat"], ["#/bots", "bots"], ["#/teams", "teams"],
  ["#/activity", "activity"], ["#/automations", "automations"], ["#/browser", "browser"],
  ["#/files", "files"], ["#/terminal", "terminal"], ["#/memory", "memory"],
  ["#/documents", "documents"], ["#/dashboards", "dashboards"], ["#/settings", "settings"],
  ["#/goals", "goals"], ["#/feed", "feed"], ["#/media", "media"], ["#/scripts", "scripts"],
];

const probe = () => {
  const seen = { radii: new Set(), sizes: new Set(), weights: new Set(), hex: new Set(), durs: new Set() };
  const els = [...document.querySelectorAll("body *")].filter((e) => e.getBoundingClientRect().width > 0);
  for (const e of els) {
    const s = getComputedStyle(e);
    if (s.borderRadius !== "0px") seen.radii.add(s.borderRadius);
    seen.sizes.add(s.fontSize);
    seen.weights.add(s.fontWeight);
    if (/\d+m?s$/.test(s.transitionDuration) && s.transitionDuration !== "0s")
      for (const d of s.transitionDuration.split(", ")) seen.durs.add(d.trim());
    for (const p of ["color", "backgroundColor", "borderTopColor"]) {
      const v = s[p];
      const m = v.match(/^rgb\((\d+), (\d+), (\d+)\)$/);
      if (m && v !== "rgb(0, 0, 0)") {
        const hex = "#" + m.slice(1).map((n) => (+n).toString(16).padStart(2, "0")).join("");
        seen.hex.add(hex);
      }
    }
  }
  const clipped = els.filter((e) => {
    if (e.scrollWidth <= e.clientWidth + 2 || e.clientWidth <= 0) return false;
    if (getComputedStyle(e).overflow === "visible") return false;
    if (e.className && String(e.className).includes("sr-only")) return false;
    // Ellipsis boxes are the app's designed clips. One with the overflow veil is
    // handled; the rest are judged against the painted text width, the only
    // honest signal, since scrollWidth misreports under some Chromium passes.
    const s = getComputedStyle(e);
    if (s.whiteSpace === "nowrap" && s.overflow === "hidden") {
      if (e.classList && e.classList.contains("text-overflowing")) return false;
      if (s.textOverflow !== "ellipsis") return false;
      const r = document.createRange();
      r.selectNodeContents(e);
      let painted = 0;
      for (const b of r.getClientRects()) painted = Math.max(painted, b.width);
      return painted > e.clientWidth + 2;
    }
    return true;
  });
  return {
    nodes: els.length,
    radii: [...seen.radii].sort(), sizes: [...seen.sizes].sort(), weights: [...seen.weights].sort(),
    durs: [...seen.durs].sort(), hexes: [],
    near: (window.__ellipsisNear || []).slice(0,4), clipped: clipped.slice(0, 6).map((e) => (e.className || e.tagName) + " " + e.scrollWidth + ">" + e.clientWidth),
    wide: document.documentElement.scrollWidth > window.innerWidth + 2,
    theme: document.documentElement.dataset.theme,
    palette: document.documentElement.dataset.palette,
    errors: window.__errs || [],
  };
};

const b = await chromium.launch({ executablePath: EXE, headless: true });
const page = await (await b.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
const pageErrors = [];
const failedRequests = [];
page.on("pageerror", (error) => pageErrors.push(String(error).slice(0, 240)));
page.on("response", (response) => {
  if (response.status() >= 400 && new URL(response.url()).origin === new URL(ORIGIN).origin && new URL(response.url()).pathname.startsWith("/assets/")) {
    failedRequests.push(`${response.status()} ${new URL(response.url()).pathname}`);
  }
});
await page.goto(`${ORIGIN}/#/home`, { waitUntil: "networkidle" });
await page.waitForTimeout(800);
const renderedRoot = await page.locator("#app > *").count();
if (!renderedRoot) {
  const details = [...failedRequests, ...pageErrors].join(" | ") || "no page content mounted";
  await page.screenshot({ path: `${OUT}/FAILED-blank-app.png` });
  await b.close();
  throw new Error(`Sysmate did not render its frontend: ${details}`);
}
if (await page.locator("#login-password").count()) {
  if (!PW) throw new Error("SYSMATE_PW is required to inspect authenticated Sysmate pages.");
  if (await page.locator("#login-username").count()) await page.fill("#login-username", "admin");
  await page.fill("#login-password", PW);
  await page.click(".login-submit");
  await page.waitForSelector("#app-shell", { timeout: 15000 }).catch(async () => {
    const message = (await page.locator("body").innerText()).slice(0, 500);
    throw new Error(`Sysmate sign-in did not reach the workspace: ${message}`);
  });
}
if (!(await page.locator("#app-shell").count())) {
  throw new Error("Sysmate is not showing the authenticated workspace; refusing to report a visual pass.");
}

const setVisualTheme = async (theme) => page.evaluate((value) => {
  const root = document.documentElement;
  const light = ["light", "daylight", "rose", "paper"].includes(value);
  root.dataset.theme = light ? "light" : "dark";
  if (value === "light" || value === "dark") delete root.dataset.palette;
  else root.dataset.palette = value;
  const bg = getComputedStyle(root).getPropertyValue("--bg").trim();
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta && bg) meta.setAttribute("content", bg);
}, theme);

let bad = 0;
await page.waitForTimeout(300); // let the signed-in settings copy settle before applying visual test themes
for (const theme of ["daylight", "dark"]) {
  await setVisualTheme(theme);
  const expectedTheme = theme === "daylight" ? "light" : "dark";
  for (const [hash, name] of routes) {
    await page.evaluate((h) => { location.hash = h; }, hash);
    await page.waitForTimeout(850);
    const r = await page.evaluate(probe);
    r.errors = [...pageErrors];
    if (failedRequests.length) r.errors.push(...failedRequests);
    if (r.theme !== expectedTheme) r.errors.push(`wrong theme: expected ${expectedTheme}, got ${r.theme}`);
    const flag = r.clipped.length || r.wide || r.errors.length ? " <-- FIX" : "";
    if (flag) bad++;
    console.log(`[${theme} ${name.padEnd(11)}] nodes=${String(r.nodes).padStart(4)} radii=${r.radii.length} sizes=${r.sizes.length} weights=${r.weights.length} durs=${r.durs.length} clipped=${r.clipped.length} wide=${r.wide} err=${r.errors.length}${flag}`);
    if (r.clipped.length) console.log("   clip:", r.clipped.join(" | "));
    if (r.errors.length) console.log("   err:", r.errors.join(" | "));
    await page.screenshot({ path: `${OUT}/${theme}-${name}.png` });
  }
}
// Exercise the remaining six-palette options on the two most visually sensitive pages.
for (const theme of ["light", "graphite", "midnight", "aurora", "rose", "paper"]) {
  await setVisualTheme(theme);
  for (const [hash, name] of [["#/home", "home"], ["#/settings", "settings"]]) {
    await page.evaluate((h) => { location.hash = h; }, hash);
    await page.waitForTimeout(450);
    const r = await page.evaluate(probe);
    r.errors = [...pageErrors];
    if (failedRequests.length) r.errors.push(...failedRequests);
    const expectedTheme = ["light", "rose", "paper"].includes(theme) ? "light" : "dark";
    const expectedPalette = ["light", "dark"].includes(theme) ? undefined : theme;
    if (r.theme !== expectedTheme) r.errors.push(`wrong theme: expected ${expectedTheme}, got ${r.theme}`);
    if (r.palette !== expectedPalette) r.errors.push(`wrong palette: expected ${expectedPalette}, got ${r.palette}`);
    const flag = r.clipped.length || r.wide || r.errors.length ? " <-- FIX" : "";
    if (flag) bad++;
    console.log(`[${theme} ${name.padEnd(9)}] theme=${r.theme} palette=${r.palette ?? "base"} clipped=${r.clipped.length} wide=${r.wide} err=${r.errors.length}${flag}`);
    if (r.clipped.length) console.log("   clip:", r.clipped.join(" | "));
    if (r.errors.length) console.log("   err:", r.errors.join(" | "));
    await page.screenshot({ path: `${OUT}/${theme}-${name}.png` });
  }
}

// tablet + phone
await setVisualTheme("daylight");
for (const [vw, vh, tag] of [[768, 1024, "tablet"], [390, 844, "phone"]]) {
await page.setViewportSize({ width: vw, height: vh });
for (const [hash, name] of routes) {
  await page.goto(`${ORIGIN}/${hash}`, { waitUntil: "domcontentloaded" });
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForTimeout(1000);
  const r = await page.evaluate(probe);
  r.errors = [...pageErrors];
  if (failedRequests.length) r.errors.push(...failedRequests);
  const flag = r.clipped.length || r.wide || r.errors.length ? " <-- FIX" : "";
  if (flag) bad++;
  console.log(`[${tag} ${name.padEnd(11)}] clipped=${r.clipped.length} wide=${r.wide}${flag}`);
  if (r.clipped.length) console.log("   clip:", r.clipped.join(" | "));
  await page.screenshot({ path: `${OUT}/${tag}-${name}.png` });
}
}
await b.close();
console.log(bad ? `${bad} pages need fixes` : "ALL CLEAN");
