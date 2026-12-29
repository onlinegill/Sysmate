import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { BrowserManager, parseKeyChord } from "../src/browsers.js";
import { ocrPhrasesFromTsv } from "../src/ocr-lines.js";
import { ToolRegistry } from "../src/tools.js";

// A remote desktop such as a remote desktop viewer is a picture in a canvas or video, not a web page:
// the bot works it with clicks at a pixel, key chords and pictures of the screen.

describe("Key chords for a remote desktop", () => {
  test("common chords read into Playwright's names", () => {
    assert.deepEqual(parseKeyChord("Ctrl+Alt+Delete"), { modifiers: ["Control", "Alt"], key: "Delete" });
    assert.deepEqual(parseKeyChord("Ctrl+Alt+Del"), { modifiers: ["Control", "Alt"], key: "Delete" });
    assert.deepEqual(parseKeyChord("Win+R"), { modifiers: ["Meta"], key: "r" });
    assert.deepEqual(parseKeyChord("cmd + space"), { modifiers: ["Meta"], key: "Space" });
    assert.deepEqual(parseKeyChord("Alt+Tab"), { modifiers: ["Alt"], key: "Tab" });
    assert.deepEqual(parseKeyChord("Ctrl+Shift+Esc"), { modifiers: ["Control", "Shift"], key: "Escape" });
    assert.deepEqual(parseKeyChord("Alt+F4"), { modifiers: ["Alt"], key: "F4" });
    assert.deepEqual(parseKeyChord("Ctrl++"), { modifiers: ["Control"], key: "+" });
  });

  test("anything that is not modifiers plus one key is refused", () => {
    for (const bad of ["", "R", "Ctrl", "Ctrl+Alt", "Hyper+R", "Ctrl+Enterprise", "Ctrl+R+T", 42, "Ctrl+é", "Ctrl+".repeat(20)]) {
      assert.throws(() => parseKeyChord(bad), /modifier|key/, String(bad));
    }
  });
});

describe("Screen text with positions, for a bot without a vision model", () => {
  const header = "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext";
  const word = (line: number, n: number, left: number, top: number, width: number, height: number, text: string, conf = 90) =>
    `5\t1\t1\t1\t${line}\t${n}\t${left}\t${top}\t${width}\t${height}\t${conf}\t${text}`;

  test("words on a line become a phrase centred where they sit, and wide gaps split it", () => {
    const tsv = [
      header,
      "4\t1\t1\t1\t1\t0\t10\t10\t400\t20\t-1\t",
      word(1, 1, 10, 10, 40, 20, "Recycle"),
      word(1, 2, 56, 10, 30, 20, "Bin"),
      // Far to the right on the same line: another column of the screen.
      word(1, 3, 600, 12, 80, 16, "PowerShell"),
      word(2, 1, 10, 760, 50, 20, "Start"),
      word(2, 2, 80, 760, 5, 5, "~", -1),
    ].join("\n");
    assert.equal(ocrPhrasesFromTsv(tsv), "Recycle Bin @ (48, 20)\nPowerShell @ (640, 20)\nStart @ (35, 770)");
  });

  test("an empty picture has no phrases", () => {
    assert.equal(ocrPhrasesFromTsv(`${header}\n`), "");
    assert.equal(ocrPhrasesFromTsv(""), "");
  });
});

describe("The new browser tools ask first", () => {
  const root = mkdtempSync(join(tmpdir(), "sysmate-remote-tools-"));
  after(() => rmSync(root, { recursive: true, force: true }));
  const registry = () => new ToolRegistry({
    spaces: { root: () => root, files: () => ({}) },
    mcp: { tool: () => undefined, tools: () => [] },
    browsers: { describeElement: () => "" },
    browserAutoApproved: () => false,
  } as never);

  test("a key chord and a right-click each need the owner's approval, and say what they do", () => {
    const tools = registry();
    const allowed = ["browser_keys", "browser_click_at"];
    const keys = tools.prepare("browser_keys", '{"keys":"Ctrl+Alt+Delete"}', allowed, { profileId: "work" });
    assert.equal(keys?.needsApproval, true);
    assert.equal(keys?.detail, "Ctrl+Alt+Delete");
    const click = tools.prepare("browser_click_at", '{"x":5,"y":7,"button":"right"}', allowed, { profileId: "work" });
    assert.equal(click?.needsApproval, true);
    assert.equal(click?.summary, "Click (right button) at coordinates");
    const double = tools.prepare("browser_click_at", '{"x":5,"y":7,"double":true}', allowed, { profileId: "work" });
    assert.equal(double?.summary, "Double-click at coordinates");
  });

  test("a bot that was not given the tools cannot use them", () => {
    assert.equal(registry().prepare("browser_keys", '{"keys":"Win+R"}', ["browser_open"], { profileId: "work" }), undefined);
  });
});

/** Chrome for the browser test: the host's own, or Playwright's download on a dev Mac. */
const chrome = [
  process.env.SYSMATE_CHROME,
  "/usr/bin/chromium",
  "/usr/bin/google-chrome",
  join(homedir(), "Library/Caches/ms-playwright/chromium-1255/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"),
].find((path) => path && existsSync(path));

describe("Working a canvas remote desktop in Sysmate's browser", { skip: chrome ? false : "no Chrome on this host" }, () => {
  let site: Server;
  let port: number;
  let browsers: BrowserManager;
  // A canvas that logs every key and mouse event into the page's text, like a remote desktop would forward it.
  const page = `<title>Remote</title><body style="margin:0">
    <canvas id="screen" width="1280" height="700" tabindex="0" style="display:block"></canvas><pre id="log"></pre>
    <script>
      const log = (line) => { document.getElementById("log").textContent += line + "\\n"; };
      const screen = document.getElementById("screen");
      screen.focus();
      const mods = (e) => ["ctrl", "alt", "shift", "meta"].filter((m) => e[m + "Key"]).join("+");
      screen.addEventListener("keydown", (e) => { log("down " + e.key + " [" + mods(e) + "]"); e.preventDefault(); });
      screen.addEventListener("keyup", (e) => log("up " + e.key));
      screen.addEventListener("mousedown", (e) => log("mouse " + e.button + " at " + e.clientX + "," + e.clientY + " x" + e.detail));
      screen.addEventListener("contextmenu", (e) => { log("contextmenu"); e.preventDefault(); });
      screen.addEventListener("dblclick", () => log("dblclick"));
    </script>`;

  before(async () => {
    site = createServer((_, response) => {
      response.setHeader("content-type", "text/html");
      response.end(page);
    });
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
    port = (site.address() as AddressInfo).port;
    browsers = new BrowserManager({
      chromePath: chrome as string,
      onChange: () => undefined,
      resolveHost: async (host) => (host === "remote.test" ? "127.0.0.1" : undefined),
    });
    await browsers.agentNavigate("work", `http://remote.test:${port}/`);
  });
  after(async () => {
    await browsers?.shutdown();
    site?.closeAllConnections();
    await new Promise((resolve) => site?.close(resolve));
  });

  const eventLog = async () => (await browsers.agentSnapshot("work")).split("Text:\n")[1] ?? "";

  test("a key chord reaches the canvas with its modifiers held, and every modifier is let go", async () => {
    assert.equal(await browsers.agentKeys("work", "Ctrl+Alt+Delete"), "Pressed Control+Alt+Delete.");
    assert.equal(await browsers.agentKeys("work", "Win+R"), "Pressed Meta+r.");
    const log = await eventLog();
    assert.match(log, /down Delete \[ctrl\+alt\]/);
    assert.match(log, /down r \[meta\]/);
    for (const key of ["Control", "Alt", "Meta"]) assert.match(log, new RegExp(`up ${key}`), `${key} is released`);
  });

  test("clicks land on the pixel asked for, with the right button or twice", async () => {
    assert.equal(await browsers.agentClickAt("work", 100, 200), "Clicked at (100, 200).");
    assert.equal(await browsers.agentClickAt("work", 300, 400, { button: "right" }), "Clicked (right button) at (300, 400).");
    assert.equal(await browsers.agentClickAt("work", 50, 60, { double: true }), "Double-clicked at (50, 60).");
    const log = await eventLog();
    assert.match(log, /mouse 0 at 100,200 x1/);
    assert.match(log, /mouse 2 at 300,400/);
    assert.match(log, /contextmenu/);
    assert.match(log, /mouse 0 at 50,60 x2/);
    assert.match(log, /dblclick/);
  });

  test("a bad chord is refused before anything is pressed", async () => {
    await assert.rejects(browsers.agentKeys("work", "Ctrl+Alt"), /not a key/);
  });

  test("the screenshot is the viewport, so its pixels are the ones a click takes", async () => {
    const image = await browsers.agentScreenshot("work");
    assert.equal(image.readUInt32BE(16), 1280, "PNG width");
    assert.equal(image.readUInt32BE(20), 800, "PNG height");
  });

  test("after the owner takes control and hands back, a stale click is not made", async () => {
    const [session] = browsers.list("work");
    await browsers.takeControl(session!.id);
    const waiting = browsers.agentClickAt("work", 10, 10);
    await new Promise((resolve) => setTimeout(resolve, 100));
    await browsers.doneControl(session!.id);
    assert.match(await waiting, /Look at the page again/);
    assert.doesNotMatch(await eventLog(), /mouse 0 at 10,10/);
  });
});
