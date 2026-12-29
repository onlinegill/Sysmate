import { randomUUID } from "node:crypto";
import { PERSONAL_PROFILE } from "@sysmate/contracts";
import type { BrowserInput, BrowserOutput, BrowserSession, BrowserState } from "@sysmate/contracts";
import { chromium, type Browser, type BrowserContext, type CDPSession, type Page } from "playwright-core";
import { UserError } from "./errors.js";
import { perceptualHashes, type ImageHashes } from "./change-detect.js";
import { BrowserProxy } from "./browser-proxy.js";
import { isWebUrlAllowed, resolvePublicHost, type HostResolver } from "./network-guard.js";

const MAX_SESSIONS = 3;
const MAX_TABS = 8;
const VIEWPORT = { width: 1280, height: 800 };
const MAX_VIEWPORT = { width: 2560, height: 1600 };
const MIN_VIEWPORT = { width: 320, height: 240 };
const SPECIAL_KEYS = new Set([
  "Tab", "Enter", "Backspace", "Escape", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
  "Home", "End", "PageUp", "PageDown", "Insert", "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9",
  "F10", "F11", "F12",
]);
const SHORTCUT_MODIFIERS = new Set(["Control", "Alt", "Shift"]);
/** A bot's key chord may also hold Meta: the Windows key or Cmd on a remote desktop session. */
const CHORD_MODIFIERS: Record<string, string> = {
  control: "Control", ctrl: "Control", alt: "Alt", option: "Alt", shift: "Shift",
  meta: "Meta", win: "Meta", windows: "Meta", cmd: "Meta", command: "Meta", super: "Meta",
};
const CHORD_KEYS: Record<string, string> = { space: "Space", esc: "Escape", del: "Delete", return: "Enter", ins: "Insert" };

/**
 * Reads a key chord such as "Ctrl+Alt+Delete", "Win+R" or "Ctrl+Shift+Esc" into Playwright's
 * names. At least one modifier and exactly one ordinary key; anything else is refused.
 */
export const parseKeyChord = (value: unknown): { modifiers: string[]; key: string } => {
  const usage = 'Use modifiers and one key joined by "+", such as Ctrl+Alt+Delete, Win+R, Alt+Tab or Ctrl+C.';
  if (typeof value !== "string" || value.length > 60) throw new UserError("invalid_params", usage);
  const parts = value.split("+").map((part) => part.trim());
  // "Ctrl++" means the plus key.
  if (parts.length > 2 && parts.at(-1) === "" && parts.at(-2) === "") parts.splice(-2, 2, "+");
  if (parts.length < 2 || parts.some((part) => !part)) throw new UserError("invalid_params", usage);
  const modifiers: string[] = [];
  for (const part of parts.slice(0, -1)) {
    const name = CHORD_MODIFIERS[part.toLowerCase()];
    if (!name) throw new UserError("invalid_params", `"${part}" is not a modifier. ${usage}`);
    if (!modifiers.includes(name)) modifiers.push(name);
  }
  const last = parts.at(-1) as string;
  const special = CHORD_KEYS[last.toLowerCase()] ?? [...SPECIAL_KEYS].find((key) => key.toLowerCase() === last.toLowerCase());
  const key = special ?? (/^[ -~]$/.test(last) ? last.toLowerCase() : undefined);
  if (!key || CHORD_MODIFIERS[last.toLowerCase()]) throw new UserError("invalid_params", `"${last}" is not a key. ${usage}`);
  return { modifiers, key };
};
const MAX_PASTE = 20_000;
const SAVE_EVERY_MS = 20_000;
const MAX_SAVED_BYTES = 2 * 1024 * 1024;
const PREVIEW_QUALITY = 50;
const BLOCKED_MESSAGE = "Sysmate's browser can only open public web addresses.";
/** Akamai bot-scoring cookies that flag headless Linux sessions on sign-in redirects. */
const BOT_CHALLENGE_COOKIE = /^(_abck|ak_bmsc|bm_sz|bm_s|bm_so|bm_sv|bm_mi|bm_lso|jedi_loc)$/;
const BOT_CHALLENGE_HEADER = /(?:^|;\s*)(?:_abck|ak_bmsc|bm_sz|bm_s|bm_so|bm_sv|bm_mi|bm_lso|jedi_loc)=/;

const MAX_PAGE_TEXT = 12_000;
const MAX_ELEMENTS = 150;
const ACTION_TIMEOUT_MS = 10_000;
const CHROME_FAILURE = "Chrome could not be started on this host.";

/**
 * A page is useless once Chrome cannot start one, so every such failure reads the same way.
 * The real reason is logged for the owner; the browser never sees model or page text this way.
 */
const chromeError = (stage: string, failure: unknown): UserError => {
  if (failure instanceof UserError) return failure;
  console.error(`Sysmate browser: ${stage} failed:`, failure);
  return new UserError("unavailable", CHROME_FAILURE);
};

/** A page from a browser that died mid-request looks the same as a browser that never started. */
const isDeadChrome = (failure: unknown): boolean => {
  const message = failure instanceof Error ? failure.message : String(failure);
  return /target crashed|browser has been closed|browser closed|crashed/i.test(message);
};

type Viewer = (output: BrowserOutput) => void;

/** What a bot sees of a clickable element. Refs last until the next snapshot. */
export type ElementInfo = { ref: number; kind: string; name: string; secret: boolean };

type Session = {
  id: string;
  /** Which Sysmate profile this browser belongs to. Home and Work never share a browser. */
  profileId: string;
  createdAt: number;
  context: BrowserContext;
  pages: Map<string, Page>;
  activeTabId: string;
  /** Settles when the newest tab is ready to stream. */
  pageReady: Promise<void>;
  cdp?: CDPSession;
  viewers: Set<Viewer>;
  size: { width: number; height: number };
  lastFrame?: { data: string; width: number; height: number };
  elements: Map<number, ElementInfo>;
  /** When true, the owner has taken manual control and bot actions are paused. */
  ownerControl: boolean;
  /** What pages asked in alert/confirm boxes since the last bot action, so the bot is told. */
  dialogs: string[];
  /** Settles when the owner hands control back (or the browser closes); bot actions wait on it. */
  released?: { promise: Promise<void>; resolve: () => void };
};

/** How long a bot's browser action waits for the owner to press Done, like an approval. */
const OWNER_CONTROL_WAIT_MS = 60 * 60 * 1000;

export type BrowserOptions = {
  chromePath: string;
  onChange: (sessions: BrowserSession[]) => void;
  /** Lets tests use local pages. Never set from configuration. */
  resolveHost?: HostResolver;
  /** Forces Chrome's sandbox on a host that would otherwise have no reason to use it. */
  chromiumSandbox?: boolean;
  /** Encrypted storage for each profile's website sign-ins and open tabs. */
  saved?: SavedBrowsers;
};

/** Where one profile's signed-in cookies live between restarts. Never given to a bot or the web page. */
export type SavedBrowser = { read: () => string | undefined; write: (value: string | undefined) => void };
/** Home and Work sign in separately, so each profile gets its own store. */
export type SavedBrowsers = (profileId: string) => SavedBrowser | undefined;
/** Personal keeps the key it has always used, so existing sign-ins survive the split. */
export const savedStateKey = (profileId: string): string =>
  profileId === PERSONAL_PROFILE ? "state" : `state:${profileId}`;
type SavedState = { storage: Awaited<ReturnType<BrowserContext["storageState"]>>; tabs: string[] };

const clamp = (value: unknown, low: number, high: number) =>
  typeof value === "number" && Number.isFinite(value) ? Math.min(high, Math.max(low, value)) : low;

export class BrowserManager {
  private browser?: Promise<Browser>;
  private readonly sessions = new Map<string, Session>();
  private readonly resolveHost: HostResolver;
  private readonly proxy: BrowserProxy;
  private saveTimer?: NodeJS.Timeout;

  constructor(private readonly options: BrowserOptions) {
    this.resolveHost = options.resolveHost ?? resolvePublicHost;
    this.proxy = new BrowserProxy(this.resolveHost);
  }

  private static toSession(session: Session): BrowserSession {
    const page = session.pages.get(session.activeTabId);
    return {
      id: session.id, profileId: session.profileId, title: "Browser", url: page?.url() ?? "",
      createdAt: session.createdAt, ownerControl: session.ownerControl,
    };
  }

  /** Every profile's browsers, tagged so the caller can show only its own. */
  private all(): BrowserSession[] {
    return [...this.sessions.values()].map((session) => BrowserManager.toSession(session));
  }

  /** Only this profile's live browsers, oldest first. */
  private live(profileId: string): Session[] {
    return [...this.sessions.values()].filter((session) => session.profileId === profileId);
  }

  /** The browser this profile used last: its sign-ins and tabs are the freshest. */
  private latest(profileId: string): Session | undefined {
    return this.live(profileId).at(-1);
  }

  private savedFor(profileId: string): SavedBrowser | undefined {
    return this.options.saved?.(profileId);
  }

  list(profileId: string): BrowserSession[] {
    return this.live(profileId).map((session) => BrowserManager.toSession(session));
  }

  /** The profile a session belongs to, or undefined when no such session is open. */
  profileOf(id: string): string | undefined {
    return this.sessions.get(id)?.profileId;
  }

  /** Hides the signals Playwright's automation sets, so bot detection lets the page load. */
  private static STEALTH(): void {
    const win = window as unknown as { chrome?: unknown };
    if (!win.chrome) win.chrome = { runtime: {} };
  }

  private static userAgent(_version?: string): string {
    return "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
  }

  private launch(): Promise<Browser> {
    if (!this.options.chromePath) {
      throw new UserError("unavailable", "Chrome is not installed on this host.");
    }
    this.browser ??= this.proxy
      .start()
      .then((port) =>
        chromium.launch({
          executablePath: this.options.chromePath,
          headless: true,
          // Chrome's sandbox needs user namespaces, which the Docker pack grants through its
          // seccomp profile and a Linux host provides anyway. Elsewhere, notably a macOS dev
          // host, Chrome starts but every page dies with "Target crashed", so it is off.
          chromiumSandbox: process.platform === "linux" || this.options.chromiumSandbox === true,
          // Playwright hides scrollbars and passes --enable-automation by default.
          ignoreDefaultArgs: ["--hide-scrollbars", "--enable-automation"],
          // All traffic leaves through the guard, including loopback, which Chrome
          // would otherwise send directly.
          proxy: { server: `http://127.0.0.1:${port}`, bypass: "<-loopback>" },
          args: [
            "--proxy-bypass-list=<-loopback>",
            "--disable-quic",
            "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
            // Each scroll lands at once instead of animating: over a streamed picture the
            // animations queue up and the page lags, then races.
            "--disable-smooth-scrolling",
            // Hide the automation flag some sites use to block scripts, alongside the
            // init script and the cleaned user agent in newContext.
            "--disable-blink-features=AutomationControlled",
          ],
        }),
      )
      .then((browser) => {
        browser.on("disconnected", () => {
          this.browser = undefined;
        });
        return browser;
      })
      .catch((failure) => {
        this.browser = undefined;
        throw chromeError("launch", failure);
      });
    return this.browser;
  }

  /** A profile's own browser: its own tabs, its own saved sign-ins, its own place in the limit. */
  async open(profileId: string, options?: { restoreTabs?: boolean }): Promise<BrowserSession> {
    if (this.live(profileId).length >= MAX_SESSIONS) {
      throw new UserError("limit", `You can keep up to ${MAX_SESSIONS} browsers open.`);
    }
    const browser = await this.launch().catch((failure) => {
      throw chromeError("launch", failure);
    });
    // Sign-ins stay with the profile, and manual browser opens always start cleanly on google.com.
    const saved = this.readSaved(profileId);
    const reopen = options?.restoreTabs !== false
      ? (saved?.tabs?.length ? saved.tabs.slice(0, MAX_TABS) : ["https://www.google.com"])
      : [];
    const context = await browser
      .newContext({
        storageState: saved?.storage,
        viewport: VIEWPORT,
        acceptDownloads: false,
        serviceWorkers: "block",
        userAgent: BrowserManager.userAgent(await browser.version()),
      })
      .catch((failure) => {
        throw chromeError("newContext", failure);
      });
    await context.addInitScript(BrowserManager.STEALTH);
    await context.route(/\/(lasso|u-login-utility|protected)\//, async (route) => {
      const request = route.request();
      if (request.isNavigationRequest() && request.method() === "GET") {
        const headers = await request.allHeaders().catch(() => ({} as Record<string, string>));
        if (headers.cookie && BOT_CHALLENGE_HEADER.test(headers.cookie)) {
          await context.clearCookies({ name: BOT_CHALLENGE_COOKIE }).catch(() => undefined);
          await route.fulfill({ status: 302, headers: { location: request.url() } });
          return;
        }
      }
      await route.continue();
    });
    const session: Session = {
      id: randomUUID(),
      profileId,
      createdAt: Date.now(),
      context,
      pages: new Map(),
      activeTabId: "",
      pageReady: Promise.resolve(),
      viewers: new Set(),
      size: VIEWPORT,
      elements: new Map(),
      ownerControl: false,
      dialogs: [],
    };
    context.on("page", (page) => {
      // A tab can close while it is starting. The close handler cleans up after it.
      session.pageReady = this.addPage(session, page).catch(() => undefined);
    });
    this.sessions.set(session.id, session);
    await this.firstPage(context, session);
    await this.reopenTabs(session, reopen);
    this.scheduleSaves();
    this.notify();
    return BrowserManager.toSession(session);
  }

  /**
   * Chrome opens the first page itself, so the "page" listener already owns it. A page that
   * crashes means the whole browser is gone, so it is dropped and a clean one is started in
   * its place instead of leaving a session with no usable tab.
   */
  private async firstPage(context: BrowserContext, session: Session): Promise<void> {
    const opened = this.waitForPage(session);
    const started = context.newPage().then(() => undefined);
    try {
      // Either Chrome's own page or an explicit one is enough to work with.
      await Promise.race([opened, started]);
      await Promise.race([
        session.pageReady,
        new Promise<never>((_, reject) => {
          const timer = setTimeout(() => reject(new Error("Chrome opened no tab.")), ACTION_TIMEOUT_MS);
          timer.unref();
        }),
      ]);
    } catch (failure) {
      if (isDeadChrome(failure)) {
        await context.close().catch(() => undefined);
        this.sessions.delete(session.id);
        this.browser = undefined;
        await this.open(session.profileId);
        return;
      }
      if (session.pages.size === 0) throw chromeError("newPage", failure);
    }
  }

  /** Resolves when the "page" listener has attached a tab to this session. */
  private waitForPage(session: Session): Promise<void> {
    return new Promise((resolve) => {
      const check = () => {
        if (session.pages.size > 0) resolve();
        else setTimeout(check, 25).unref?.();
      };
      check();
    });
  }

  private readSaved(profileId: string): SavedState | undefined {
    try {
      const value = this.savedFor(profileId)?.read();
      if (!value) return undefined;
      const parsed = JSON.parse(value) as SavedState;
      if (parsed.storage?.cookies) {
        parsed.storage.cookies = parsed.storage.cookies.filter(
          (cookie) => !BOT_CHALLENGE_COOKIE.test(cookie.name),
        );
      }
      return parsed;
    } catch {
      return undefined;
    }
  }

  private async reopenTabs(session: Session, urls: string[]): Promise<void> {
    for (const [index, url] of urls.slice(0, MAX_TABS).entries()) {
      if (!(await isWebUrlAllowed(url, this.resolveHost))) continue;
      if (index > 0) {
        await session.context.newPage();
        await session.pageReady;
      }
      const page = session.pages.get(session.activeTabId);
      await page?.goto(url, { waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => undefined);
    }
    await this.broadcastState(session).catch(() => undefined);
  }

  private scheduleSaves(): void {
    if (this.saveTimer || !this.options.saved) return;
    this.saveTimer = setInterval(() => void this.saveAll(), SAVE_EVERY_MS);
    this.saveTimer.unref();
  }

  /** Every profile saves its own newest browser, so one profile's sign-ins never land in another's store. */
  private async saveAll(): Promise<void> {
    const profiles = new Set([...this.sessions.values()].map((session) => session.profileId));
    for (const profileId of profiles) await this.save(this.latest(profileId));
  }

  /** A profile's newest browser holds its freshest sign-ins. */
  private async save(session?: Session): Promise<void> {
    const saved = session ? this.savedFor(session.profileId) : undefined;
    if (!session || !saved) return;
    try {
      const storage = await session.context.storageState();
      storage.cookies = storage.cookies.filter(
        (cookie) => !BOT_CHALLENGE_COOKIE.test(cookie.name),
      );
      const tabs = [...session.pages.values()].map((page) => page.url()).filter((url) => /^https?:/.test(url));
      const value = JSON.stringify({ storage, tabs });
      if (Buffer.byteLength(value) <= MAX_SAVED_BYTES) saved.write(value);
    } catch {
      // A closing browser cannot be read. The last save stands.
    }
  }

  /** Forgets this profile's saved website sign-ins, here and in its open browsers. */
  async forgetSaved(profileId: string): Promise<void> {
    this.savedFor(profileId)?.write(undefined);
    await Promise.all(this.live(profileId).map((session) => session.context.clearCookies().catch(() => undefined)));
  }

  /** A picture of what this profile's bot sees, for the card in the chat. */
  async preview(profileId: string): Promise<{ url: string; title: string; image: string | null }> {
    const session = this.latest(profileId);
    const page = session?.pages.get(session.activeTabId);
    if (!session || !page) return { url: "", title: "", image: null };
    const image = await page
      .screenshot({ type: "jpeg", quality: PREVIEW_QUALITY, timeout: 5_000, caret: "hide" })
      .catch(() => undefined);
    const encoded = image?.toString("base64") ?? null;
    if (encoded) session.lastFrame = { data: encoded, width: session.size.width, height: session.size.height };
    return {
      url: page.url() === "about:blank" ? "" : page.url(),
      title: await page.title().catch(() => ""),
      image: encoded,
    };
  }

  private async copySelection(page: Page): Promise<string> {
    return page.evaluate(() => {
      const field = document.activeElement as HTMLInputElement | null;
      if (field && "selectionStart" in field && typeof field.value === "string") {
        if (field.type === "password") return "";
        return field.value.slice(field.selectionStart ?? 0, field.selectionEnd ?? 0);
      }
      return String(getSelection());
    }).catch(() => "");
  }

  private notify(): void {
    this.options.onChange(this.all());
  }

  private async addPage(session: Session, page: Page): Promise<void> {
    if (session.pages.size >= MAX_TABS) {
      await page.close();
      return;
    }
    const tabId = randomUUID();
    session.pages.set(tabId, page);
    page.on("close", () => {
      session.pages.delete(tabId);
      if (session.activeTabId === tabId) {
        const next = [...session.pages.keys()].at(-1);
        if (next) void this.activate(session, next).catch(() => undefined);
      }
      void this.broadcastState(session).catch(() => undefined);
    });
    // A page's "Are you sure?" box comes after a click someone already chose to make (the owner
    // in the Browser view, or a bot under its approval), so it is answered OK. Left alone, Chrome
    // under automation dismisses it as Cancel and the click silently does nothing. A box that
    // asks for typed text is cancelled: nobody is there to type it.
    page.on("dialog", (dialog) => {
      const kind = dialog.type();
      const message = dialog.message().replace(/\s+/g, " ").trim().slice(0, 300);
      const answer = kind === "prompt" ? "Cancel" : "OK";
      session.dialogs.push(`The page asked "${message}" and Sysmate answered ${answer}.`);
      if (session.dialogs.length > 5) session.dialogs.shift();
      void (kind === "prompt" ? dialog.dismiss() : dialog.accept()).catch(() => undefined);
    });
    const update = () => void this.broadcastState(session).catch(() => undefined);
    page.on("framenavigated", update);
    page.on("domcontentloaded", update);
    page.on("load", update);
    await this.activate(session, tabId);
  }

  private async activate(session: Session, tabId: string): Promise<void> {
    const page = session.pages.get(tabId);
    if (!page) return;
    await session.cdp?.detach().catch(() => undefined);
    session.activeTabId = tabId;
    const cdp = await page.context().newCDPSession(page);
    session.cdp = cdp;
    cdp.on("Page.screencastFrame", (frame) => {
      if (session.cdp !== cdp) return;
      const nextFrame = { data: frame.data, width: session.size.width, height: session.size.height };
      session.lastFrame = nextFrame;
      for (const viewer of session.viewers) {
        viewer({ type: "frame", ...nextFrame });
      }
      void cdp.send("Page.screencastFrameAck", { sessionId: frame.sessionId }).catch(() => undefined);
    });
    await page.setViewportSize(session.size).catch(() => undefined);
    await page.bringToFront().catch(() => undefined);
    await cdp.send("Page.enable");
    await cdp.send("Page.startScreencast", { format: "jpeg", quality: 60, everyNthFrame: 1 });
    await this.broadcastState(session);
  }

  private async state(session: Session): Promise<BrowserState | undefined> {
    const page = session.pages.get(session.activeTabId);
    if (!page || !session.cdp) return undefined;
    const history = await session.cdp
      .send("Page.getNavigationHistory")
      .catch(() => ({ currentIndex: 0, entries: [] as unknown[] }));
    const tabs = await Promise.all(
      [...session.pages].map(async ([id, tab]) => ({
        id,
        title: await tab.title().catch(() => ""),
        url: tab.url(),
      })),
    );
    return {
      url: page.url() === "about:blank" ? "" : page.url(),
      title: await page.title().catch(() => ""),
      isLoading: await Promise.race([
        page.evaluate(() => document.readyState !== "complete"),
        new Promise<boolean>((resolve) => setTimeout(resolve, 250, true)),
      ]).catch(() => true),
      canGoBack: history.currentIndex > 0,
      canGoForward: history.currentIndex < history.entries.length - 1,
      tabs,
      activeTabId: session.activeTabId,
    };
  }

  private async broadcastState(session: Session): Promise<void> {
    const state = await this.state(session);
    if (!state) return;
    for (const viewer of session.viewers) viewer({ type: "state", ...state });
  }

  /** Returns nothing if the session does not exist. */
  async attach(id: string, viewer: Viewer): Promise<(() => void) | undefined> {
    const session = this.sessions.get(id);
    if (!session) return undefined;
    session.viewers.add(viewer);
    const state = await this.state(session);
    if (state) viewer({ type: "state", ...state });
    if (session.lastFrame) viewer({ type: "frame", ...session.lastFrame });
    return () => session.viewers.delete(viewer);
  }

  async handle(id: string, input: BrowserInput): Promise<void> {
    const session = this.sessions.get(id);
    const page = session?.pages.get(session.activeTabId);
    if (!session || !page) return;
    const { width, height } = session.size;

    switch (input.type) {
      case "navigate":
        await this.navigate(session, page, input.url);
        break;
      case "back":
        await page.goBack().catch(() => undefined);
        break;
      case "forward":
        await page.goForward().catch(() => undefined);
        break;
      case "reload":
        await page.reload().catch(() => undefined);
        break;
      case "stop":
        await session.cdp?.send("Page.stopLoading").catch(() => undefined);
        break;
      case "newTab":
        await session.context.newPage();
        await session.pageReady;
        break;
      case "activateTab":
        await this.activate(session, input.tabId);
        break;
      case "closeTab":
        if (session.pages.size > 1) await session.pages.get(input.tabId)?.close();
        break;
      case "mouse": {
        const x = clamp(input.x, 0, width);
        const y = clamp(input.y, 0, height);
        const button = input.button === "right" || input.button === "middle" ? input.button : "left";
        const clickCount = Math.round(clamp(input.clicks ?? 1, 1, 3));
        await page.mouse.move(x, y);
        if (input.pressed === true) await page.mouse.down({ button, clickCount });
        if (input.pressed === false) await page.mouse.up({ button, clickCount });
        if (input.pressed === undefined) return;
        break;
      }
      case "wheel":
        await page.mouse.move(clamp(input.x, 0, width), clamp(input.y, 0, height));
        await page.mouse.wheel(clamp(input.deltaX, -5000, 5000), clamp(input.deltaY, -5000, 5000));
        break;
      case "key":
        if (SPECIAL_KEYS.has(input.key)) {
          if (input.pressed) await page.keyboard.down(input.key);
          else await page.keyboard.up(input.key);
        }
        break;
      case "shortcut": {
        const modifiers = Array.isArray(input.modifiers) ? input.modifiers.filter((name) => SHORTCUT_MODIFIERS.has(name)) : [];
        const valid = typeof input.key === "string" && (SPECIAL_KEYS.has(input.key) || /^[ -~]$/.test(input.key));
        if (!valid || modifiers.length === 0) break;
        for (const name of modifiers) await page.keyboard.down(name);
        await page.keyboard.press(input.key).catch(() => undefined);
        for (const name of modifiers.reverse()) await page.keyboard.up(name);
        break;
      }
      case "copy": {
        const text = await this.copySelection(page);
        if (text) for (const viewer of session.viewers) viewer({ type: "clipboard", text });
        break;
      }
      case "text":
        // Real key events for ordinary typing, so sites that listen for keys work too.
        if (typeof input.text === "string" && /^[ -~]$/.test(input.text)) await page.keyboard.press(input.text);
        else if (typeof input.text === "string" && input.text.length <= MAX_PASTE) await page.keyboard.insertText(input.text);
        break;
      case "resize":
        session.size = {
          width: Math.round(clamp(input.width, MIN_VIEWPORT.width, MAX_VIEWPORT.width)),
          height: Math.round(clamp(input.height, MIN_VIEWPORT.height, MAX_VIEWPORT.height)),
        };
        await page.setViewportSize(session.size);
        break;
    }
    await this.broadcastState(session);
  }

  private async navigate(session: Session, page: Page, value: unknown): Promise<void> {
    if (typeof value !== "string" || value.length > 2048 || !(await isWebUrlAllowed(value, this.resolveHost))) {
      for (const viewer of session.viewers) viewer({ type: "error", message: BLOCKED_MESSAGE });
      return;
    }
    await page.goto(value, { waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => {
      for (const viewer of session.viewers) {
        viewer({ type: "error", message: "That page could not be opened." });
      }
    });
  }

  /** The browser this profile's bot drives: the one its owner can see, opened if none exists. */
  private async agentSession(profileId: string, options: { restoreTabs?: boolean } = { restoreTabs: false }): Promise<{ session: Session; page: Page; waitedForOwner: boolean }> {
    let session = this.latest(profileId);
    if (!session) {
      const { id } = await this.open(profileId, options);
      session = this.sessions.get(id) as Session;
    }
    let waitedForOwner = false;
    // The owner's control wins: the bot's action waits, untouched, until they press Done, and
    // then carries on. Nothing a bot calls can take control back.
    if (session.ownerControl) {
      waitedForOwner = true;
      const deadline = Date.now() + OWNER_CONTROL_WAIT_MS;
      while (session.ownerControl && this.sessions.get(session.id) === session && Date.now() < deadline) {
        const released = session.released?.promise ?? Promise.resolve();
        await Promise.race([released, new Promise((resolve) => setTimeout(resolve, Math.min(60_000, deadline - Date.now())))]);
      }
      if (this.sessions.get(session.id) !== session) throw new UserError("unavailable", "The browser was closed while the owner had control.");
      if (session.ownerControl) throw new UserError("unavailable", "The owner still has control of the browser. Ask them to press Done.");
    }
    const page = session.pages.get(session.activeTabId);
    if (!page) throw new UserError("unavailable", "The browser has no open tab.");
    return { session, page, waitedForOwner };
  }

  /** The owner takes manual control; bot actions pause until done() is called. */
  async takeControl(id: string): Promise<BrowserSession> {
    const session = this.sessions.get(id);
    if (!session) throw new UserError("not_found", "That browser no longer exists.");
    if (!session.ownerControl) {
      let resolve = () => {};
      const promise = new Promise<void>((done) => { resolve = done; });
      session.released = { promise, resolve };
    }
    session.ownerControl = true;
    // The owner may change the page, so the bot's numbered controls no longer hold: it looks again.
    session.elements.clear();
    this.notify();
    return BrowserManager.toSession(session);
  }

  async doneControl(id: string): Promise<BrowserSession> {
    const session = this.sessions.get(id);
    if (!session) throw new UserError("not_found", "That browser no longer exists.");
    session.ownerControl = false;
    session.elements.clear();
    session.released?.resolve();
    session.released = undefined;
    this.notify();
    return BrowserManager.toSession(session);
  }

  private async finishAction(session: Session): Promise<void> {
    session.elements.clear();
    await this.broadcastState(session).catch(() => undefined);
  }

  /** What the page asked in boxes during the last action, for the bot's result. Empties the list. */
  private dialogNote(session: Session): string {
    const note = session.dialogs.length ? `\n${session.dialogs.join("\n")}` : "";
    session.dialogs = [];
    return note;
  }

  async agentNavigate(profileId: string, url: string): Promise<string> {
    const { session, page, waitedForOwner } = await this.agentSession(profileId, { restoreTabs: false });
    if (waitedForOwner && page.url() && page.url() !== "about:blank") {
      return `The owner used the browser and handed it back at ${page.url()}. Take a new snapshot to see the page.`;
    }
    if (!(await isWebUrlAllowed(url, this.resolveHost))) throw new UserError("invalid_params", BLOCKED_MESSAGE);
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => {
      throw new UserError("unavailable", "That page could not be opened.");
    });
    await this.finishAction(session);
    return `Opened ${page.url()}. Take a snapshot to see the page.`;
  }

  /** Clicks an element by its visible text, searching every frame (covers consent overlays). */
  async agentClickText(profileId: string, text: string): Promise<string> {
    const { session, waitedForOwner } = await this.agentSession(profileId);
    const search = text.trim().toLowerCase();
    const page = session.pages.get(session.activeTabId);
    if (!page) throw new UserError("unavailable", "The browser has no open tab.");
    if (waitedForOwner) return `The owner used the browser and handed it back at ${page.url()}. Take a new snapshot to see the page.`;
    session.dialogs = [];
    for (const frame of page.frames()) {
      const clicked = await frame.evaluate((needle) => {
        const body = document.body;
        if (!body) return false;
        for (const node of Array.from(body.querySelectorAll("*"))) {
          const el = node as HTMLElement;
          if (el.children.length) continue;
          const style = getComputedStyle(el);
          const rect = el.getBoundingClientRect();
          if (!rect.width || !rect.height || style.visibility === "hidden" || style.display === "none") continue;
          const label = (el.textContent ?? "").trim().toLowerCase();
          if (label === needle || (label.length > 0 && label.length <= 80 && label.includes(needle))) {
            el.scrollIntoView({ block: "center" });
            el.click();
            return true;
          }
        }
        return false;
      }, search);
      if (clicked) {
        await page.waitForLoadState("domcontentloaded", { timeout: ACTION_TIMEOUT_MS }).catch(() => undefined);
        await this.finishAction(session);
        return `Clicked "${text.trim()}".${this.dialogNote(session)}`;
      }
    }
    throw new UserError("invalid_params", `Could not find visible text "${text.trim()}" to click.`);
  }

  async agentHistory(profileId: string, action: "back" | "forward" | "reload"): Promise<string> {
    const { session, page, waitedForOwner } = await this.agentSession(profileId);
    if (waitedForOwner) return `The owner used the browser and handed it back at ${page.url()}. Take a new snapshot to see the page.`;
    if (action === "back") await page.goBack({ timeout: 15_000 }).catch(() => undefined);
    if (action === "forward") await page.goForward({ timeout: 15_000 }).catch(() => undefined);
    if (action === "reload") await page.reload({ timeout: 15_000 }).catch(() => undefined);
    await this.finishAction(session);
    return `Now at ${page.url() || "a blank tab"}.`;
  }

  /** The page's text and numbered controls, the bot's way of seeing the page. */
  async agentSnapshot(profileId: string): Promise<string> {
    const { session, page } = await this.agentSession(profileId);
    const evaluateSnapshot = () =>
      page.evaluate((limit) => {
        const selector = 'a[href], button, input, textarea, select, summary, [role="button"], [role="link"], [role="tab"], [role="checkbox"], [role="option"], [role="menuitem"], [contenteditable="true"]';
        document.querySelectorAll("[data-sysmate-ref]").forEach((element) => element.removeAttribute("data-sysmate-ref"));
        const items: { ref: number; kind: string; name: string; secret: boolean }[] = [];
        const seen = new Set<HTMLElement>();
        const dialogs = Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"], [aria-modal="true"]')).filter((d) => {
          const b = d.getBoundingClientRect();
          return b.width > 0 && b.height > 0 && getComputedStyle(d).visibility !== "hidden";
        });
        const ordered: HTMLElement[] = [];
        for (const dialog of dialogs) ordered.push(...dialog.querySelectorAll<HTMLElement>(selector));
        ordered.push(...document.querySelectorAll<HTMLElement>(selector));
        for (const element of ordered) {
          if (seen.has(element)) continue;
          seen.add(element);
          if (items.length >= limit) break;
          const box = element.getBoundingClientRect();
          if (!box.width || !box.height || getComputedStyle(element).visibility === "hidden") continue;
          const input = element as HTMLInputElement;
          if (input.type === "hidden") continue;
          const ref = items.length + 1;
          element.setAttribute("data-sysmate-ref", String(ref));
          const name = element.getAttribute("aria-label") || element.innerText || input.placeholder || input.name || input.value || element.getAttribute("title") || "";
          items.push({
            ref,
            kind: element.getAttribute("role") || (input.type ? `${element.tagName.toLowerCase()} ${input.type}` : element.tagName.toLowerCase()),
            name: name.trim().replace(/\s+/g, " ").slice(0, 80),
            secret: input.type === "password",
          });
        }
        return { items, text: document.body?.innerText ?? "" };
      }, MAX_ELEMENTS);
    let found: { items: { ref: number; kind: string; name: string; secret: boolean }[]; text: string };
    try {
      found = await evaluateSnapshot();
    } catch (firstError) {
      const msg = firstError instanceof Error ? firstError.message : String(firstError);
      if (/execution context was destroyed|navigation/i.test(msg)) {
        await page.waitForLoadState("domcontentloaded", { timeout: 5_000 }).catch(() => undefined);
        found = await evaluateSnapshot().catch((retryError) => {
          throw chromeError("snapshot", retryError);
        });
      } else {
        throw chromeError("snapshot", firstError);
      }
    }
    session.elements = new Map(found.items.map((item) => [item.ref, item]));
    const controls = found.items.map((item) => `[${item.ref}] ${item.kind}: ${item.name}`).join("\n");
    // Bots tend to guess an address for a link they can see; point them at the click instead.
    const hint = controls ? "\n(To press a control, call browser_click with its number. Do not guess its web address.)" : "";
    return `${await page.title()}\n${page.url()}\n\nControls:${hint}\n${controls || "None"}\n\nText:\n${found.text.slice(0, MAX_PAGE_TEXT)}`;
  }

  /** Words for an approval card, such as "Sign in (button)". */
  describeElement(profileId: string, ref: unknown): string {
    const element = typeof ref === "number" ? this.latest(profileId)?.elements.get(ref) : undefined;
    return element ? `${element.name || "Unnamed"} (${element.kind})` : `Element ${String(ref)}`;
  }

  private async element(profileId: string, ref: unknown) {
    const { session, page } = await this.agentSession(profileId);
    const info = typeof ref === "number" ? session.elements.get(ref) : undefined;
    if (!info) throw new UserError("invalid_params", "That element isn't in the latest snapshot. Take a new snapshot.");
    return { session, page, info, locator: page.locator(`[data-sysmate-ref="${info.ref}"]`).first() };
  }

  async agentClick(profileId: string, ref: unknown): Promise<string> {
    const { session, page, info, locator } = await this.element(profileId, ref);
    session.dialogs = [];
    await locator.click({ timeout: ACTION_TIMEOUT_MS }).catch(() => {
      throw new UserError("unavailable", `Could not click ${info.name || "that element"}.`);
    });
    await page.waitForLoadState("domcontentloaded", { timeout: ACTION_TIMEOUT_MS }).catch(() => undefined);
    await this.finishAction(session);
    return `Clicked. Now at ${page.url()}. Take a snapshot before using more elements.${this.dialogNote(session)}`;
  }

  async agentClickAt(
    profileId: string, x: unknown, y: unknown,
    options: { button?: unknown; double?: unknown } = {},
  ): Promise<string> {
    if (typeof x !== "number" || !Number.isFinite(x) || typeof y !== "number" || !Number.isFinite(y)) {
      throw new UserError("invalid_params", "Provide numeric x and y coordinates.");
    }
    const button = options.button === "right" || options.button === "middle" ? options.button : "left";
    const clickCount = options.double === true ? 2 : 1;
    const { session, page, waitedForOwner } = await this.agentSession(profileId);
    // The owner may have moved things, so the bot's picture no longer matches the screen.
    if (waitedForOwner) return `The owner used the browser and handed it back at ${page.url()}. Look at the page again before clicking.`;
    const px = Math.round(clamp(x, 0, session.size.width));
    const py = Math.round(clamp(y, 0, session.size.height));
    session.dialogs = [];
    await page.mouse.click(px, py, { button, clickCount });
    await page.waitForTimeout(200);
    await this.finishAction(session);
    const what = `${clickCount === 2 ? "Double-clicked" : "Clicked"}${button === "left" ? "" : ` (${button} button)`}`;
    return `${what} at (${px}, ${py}).${this.dialogNote(session)}`;
  }

  /** Presses a key chord, such as Ctrl+Alt+Delete or Win+R, into the focused page or remote desktop. */
  async agentKeys(profileId: string, chord: unknown): Promise<string> {
    const { modifiers, key } = parseKeyChord(chord);
    const { session, page, waitedForOwner } = await this.agentSession(profileId);
    if (waitedForOwner) return `The owner used the browser and handed it back at ${page.url()}. Look at the page again first.`;
    session.dialogs = [];
    const held: string[] = [];
    try {
      for (const name of modifiers) {
        await page.keyboard.down(name);
        held.push(name);
      }
      await page.keyboard.press(key);
    } finally {
      // A modifier left down would stick on the remote computer, so each is let go whatever happened.
      for (const name of held.reverse()) await page.keyboard.up(name).catch(() => undefined);
    }
    await page.waitForTimeout(200);
    await this.finishAction(session);
    return `Pressed ${[...modifiers, key].join("+")}.${this.dialogNote(session)}`;
  }

  /** Fills a saved login on the page it belongs to. The password stays out of the bot's reach. */
  async agentSignIn(profileId: string, find: (origin: string) => { username: string; password: string } | undefined): Promise<string> {
    const { session, page } = await this.agentSession(profileId);
    const { origin } = new URL(page.url());
    const login = find(origin);
    if (!login) throw new UserError("not_found", `There is no saved login for ${origin}.`);
    const password = page.locator('input[type="password"]:visible').first();
    if ((await password.count()) === 0) throw new UserError("unavailable", "This page has no password field. Open the sign-in page first.");
    const username = page.locator('input[type="email"]:visible, input[autocomplete="username"]:visible, input[name*="user" i]:visible, input[name*="email" i]:visible, input[type="text"]:visible').first();
    if ((await username.count()) > 0) await username.fill(login.username, { timeout: 5_000 });
    await password.fill(login.password, { timeout: 5_000 });
    // The page may redirect on submit, so check the origin once more right before it.
    if (new URL(page.url()).origin !== origin) throw new UserError("unavailable", "The page moved before it could be submitted.");
    await password.press("Enter", { timeout: 5_000 });
    await page.waitForLoadState("domcontentloaded", { timeout: 15_000 }).catch(() => undefined);
    await this.finishAction(session);
    return `Submitted the saved login for ${login.username} on ${origin}. Take a snapshot to see the result.`;
  }

  /** Generates and fills a saved TOTP 2FA code on the page it belongs to. The secret stays out of the bot's reach. */
  async agentEnterTotp(
    profileId: string,
    findTotp: (origin: string) => { username: string; code: string; remainingSeconds: number } | undefined,
  ): Promise<string> {
    const { session, page } = await this.agentSession(profileId);
    const { origin } = new URL(page.url());
    const totp = findTotp(origin);
    if (!totp) throw new UserError("not_found", `There is no saved 2FA secret for ${origin}.`);

    const splitBoxes = page.locator('input[maxlength="1"]:visible');
    if ((await splitBoxes.count()) === totp.code.length) {
      for (let i = 0; i < totp.code.length; i++) {
        await splitBoxes.nth(i).fill(totp.code[i]!, { timeout: 5_000 });
      }
      if (new URL(page.url()).origin !== origin) throw new UserError("unavailable", "The page moved before it could be submitted.");
      await splitBoxes.nth(totp.code.length - 1).press("Enter", { timeout: 5_000 }).catch(() => undefined);
    } else {
      const codeInput = page.locator(
        'input[autocomplete="one-time-code"]:visible, input[inputmode="numeric"]:visible, input[name*="otp" i]:visible, input[name*="totp" i]:visible, input[name*="2fa" i]:visible, input[name*="mfa" i]:visible, input[name*="code" i]:visible, input[name*="token" i]:visible, input[id*="otp" i]:visible, input[id*="code" i]:visible, input[placeholder*="code" i]:visible, input[type="tel"]:visible, input[type="number"]:visible, input[type="text"]:visible',
      ).first();
      if ((await codeInput.count()) === 0) {
        throw new UserError("unavailable", "This page has no visible 2FA code field. Open the 2FA verification prompt first.");
      }
      await codeInput.fill(totp.code, { timeout: 5_000 });
      if (new URL(page.url()).origin !== origin) throw new UserError("unavailable", "The page moved before it could be submitted.");
      await codeInput.press("Enter", { timeout: 5_000 }).catch(() => undefined);
    }

    await page.waitForLoadState("domcontentloaded", { timeout: 15_000 }).catch(() => undefined);
    await this.finishAction(session);
    return `Submitted the 2FA verification code for ${totp.username} on ${origin}. Take a snapshot to see the result.`;
  }

  async agentType(profileId: string, ref: unknown, text: string, submit: boolean): Promise<string> {
    if (ref === undefined || ref === null) {
      const { session, page } = await this.agentSession(profileId);
      session.dialogs = [];
      await page.keyboard.type(text, { delay: 10 });
      if (submit) {
        await page.keyboard.press("Enter");
        await page.waitForTimeout(200);
      }
      await this.finishAction(session);
      return `Typed into the focused target.${submit ? ` Pressed Enter.${this.dialogNote(session)}` : ""}`;
    }
    const { session, page, info, locator } = await this.element(profileId, ref);
    // Passwords stay with the owner, whatever a model or a web page asks for.
    if (info.secret) throw new UserError("invalid_params", "Bots can't type into password fields. Ask the owner to do this in the Browser view.");
    await locator.fill(text, { timeout: ACTION_TIMEOUT_MS }).catch(() => {
      throw new UserError("unavailable", `Could not type into ${info.name || "that element"}.`);
    });
    if (submit) {
      session.dialogs = [];
      await locator.press("Enter", { timeout: ACTION_TIMEOUT_MS }).catch(() => undefined);
      await page.waitForLoadState("domcontentloaded", { timeout: ACTION_TIMEOUT_MS }).catch(() => undefined);
      await this.finishAction(session);
    }
    // Without a submit the page stays put, so refs last for the form's other fields.
    return `Typed into ${info.name || "the field"}.${submit ? ` Now at ${page.url()}.${this.dialogNote(session)}` : ""}`;
  }

  async agentPress(profileId: string, key: string): Promise<string> {
    const { session, page, waitedForOwner } = await this.agentSession(profileId);
    if (waitedForOwner) return `The owner used the browser and handed it back at ${page.url()}. Take a new snapshot to see the page.`;
    if (!SPECIAL_KEYS.has(key)) throw new UserError("invalid_params", `Use one of: ${[...SPECIAL_KEYS].join(", ")}.`);
    session.dialogs = [];
    await page.keyboard.press(key);
    await this.finishAction(session);
    return `Pressed ${key}.${this.dialogNote(session)}`;
  }

  async agentScroll(profileId: string, direction: unknown, amount: unknown): Promise<string> {
    const { session, page } = await this.agentSession(profileId);
    const pixels = clamp(amount, 50, 5000) || session.size.height;
    await page.mouse.move(session.size.width / 2, session.size.height / 2);
    await page.mouse.wheel(0, direction === "up" ? -pixels : pixels);
    await page.waitForTimeout(150);
    return `Scrolled ${direction === "up" ? "up" : "down"}.`;
  }

  async agentTabs(profileId: string): Promise<string> {
    const { session } = await this.agentSession(profileId);
    const lines = await Promise.all(
      [...session.pages].map(async ([id, tab], index) =>
        `${index + 1}${id === session.activeTabId ? " (active)" : ""}: ${await tab.title().catch(() => "")} ${tab.url()}`),
    );
    return lines.join("\n");
  }

  async agentNewTab(profileId: string, url: string | undefined): Promise<string> {
    const { session } = await this.agentSession(profileId);
    if (session.pages.size >= MAX_TABS) throw new UserError("limit", `A browser can have up to ${MAX_TABS} tabs.`);
    await session.context.newPage();
    await session.pageReady;
    if (url) return this.agentNavigate(profileId, url);
    await this.finishAction(session);
    return "Opened a new tab.";
  }

  private tabAt(session: Session, index: unknown): [string, Page] {
    const tab = typeof index === "number" ? [...session.pages][index - 1] : undefined;
    if (!tab) throw new UserError("invalid_params", "That tab doesn't exist. List the tabs first.");
    return tab;
  }

  async agentSwitchTab(profileId: string, index: unknown): Promise<string> {
    const { session } = await this.agentSession(profileId);
    const [id] = this.tabAt(session, index);
    await this.activate(session, id);
    session.elements.clear();
    return `Switched to tab ${String(index)}. Take a snapshot to see it.`;
  }

  async agentCloseTab(profileId: string, index: unknown): Promise<string> {
    const { session } = await this.agentSession(profileId);
    if (session.pages.size < 2) throw new UserError("invalid_params", "This is the only tab.");
    await this.tabAt(session, index)[1].close();
    return "Closed the tab.";
  }

  async agentScreenshot(profileId: string): Promise<Buffer> {
    const { session, page } = await this.agentSession(profileId);
    try {
      return await page.screenshot({ type: "png", animations: "disabled", timeout: ACTION_TIMEOUT_MS });
    } catch (firstError) {
      if (session.cdp) {
        try {
          const { data } = await session.cdp.send("Page.captureScreenshot", { format: "png" });
          return Buffer.from(data, "base64");
        } catch {}
      }
      throw chromeError("screenshot", firstError);
    }
  }

  async agentWaitForText(profileId: string, text: string, seconds: number): Promise<string> {
    const { page } = await this.agentSession(profileId);
    const found = await page.getByText(text).first().waitFor({ timeout: seconds * 1000 }).then(() => true, () => false);
    return found ? `Found "${text}".` : `"${text}" did not appear within ${seconds} seconds.`;
  }

  /** Reads a page for an agent in a throwaway context. The text is untrusted. */
  async readPage(url: string, maxLength: number): Promise<string> {
    return (await this.throwaway(url, { signedIn: undefined, picture: false, maxLength })).text;
  }

  /**
   * Looks at a page for a watch, apart from every live browser, so it never moves the owner's tabs.
   * With `signedIn` it starts from that profile's saved sign-ins, read only: nothing it does is saved back.
   */
  async capturePage(url: string, options: { signedIn?: string; picture: boolean; maxLength: number }): Promise<{ text: string; image?: Buffer; imageHashes?: ImageHashes }> {
    return this.throwaway(url, { signedIn: options.signedIn, picture: options.picture, maxLength: options.maxLength });
  }

  /** How many throwaway pages are open, so Chrome is not closed under one of them. */
  private throwaways = 0;

  private async throwaway(url: string, options: { signedIn: string | undefined; picture: boolean; maxLength: number }): Promise<{ text: string; image?: Buffer; imageHashes?: ImageHashes }> {
    if (!(await isWebUrlAllowed(url, this.resolveHost))) throw new UserError("invalid_params", BLOCKED_MESSAGE);
    this.throwaways += 1;
    try {
      const browser = await this.launch();
      let storageState: SavedState["storage"] | undefined;
      if (options.signedIn) {
        const saved = this.savedFor(options.signedIn)?.read();
        try {
          storageState = saved ? (JSON.parse(saved) as SavedState).storage : undefined;
        } catch {
          storageState = undefined;
        }
      }
      const context = await browser.newContext({
        acceptDownloads: false,
        serviceWorkers: "block",
        userAgent: BrowserManager.userAgent(await browser.version()),
        viewport: { width: 1280, height: 900 },
        ...(storageState ? { storageState } : {}),
      });
      await context.addInitScript(BrowserManager.STEALTH);
      try {
        const page = await context.newPage();
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
        if (options.picture) await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => undefined);
        const title = await page.title();
        const text = `${title}\n\n${await page.innerText("body")}`.slice(0, options.maxLength);
        const image = options.picture
          ? await page.screenshot({ type: "jpeg", quality: 60, timeout: ACTION_TIMEOUT_MS, animations: "disabled", caret: "hide" })
          : undefined;
        if (!image) return { text };
        // A picture's text can stay identical while a progress bar, chart or badge changes.
        // Hash it in the browser we already have open, so the watch can compare pictures too.
        const imageHashes = await perceptualHashes(page, image).catch(() => undefined);
        return { text, image, ...(imageHashes ? { imageHashes } : {}) };
      } finally {
        await context.close();
      }
    } finally {
      this.throwaways -= 1;
      if (this.sessions.size === 0 && this.throwaways === 0) await this.shutdown();
    }
  }

  async close(id: string): Promise<void> {
    const session = this.sessions.get(id);
    if (!session) throw new UserError("not_found", "That browser is no longer open.");
    await this.save(session);
    this.sessions.delete(id);
    session.released?.resolve();
    await session.context.close().catch(() => undefined);
    this.notify();
    if (this.sessions.size === 0 && this.throwaways === 0) await this.shutdown();
  }

  /** Chrome only runs while a session needs it. */
  async shutdown(): Promise<void> {
    clearInterval(this.saveTimer);
    this.saveTimer = undefined;
    await this.saveAll();
    const browser = await this.browser?.catch(() => undefined);
    this.browser = undefined;
    this.sessions.clear();
    await browser?.close().catch(() => undefined);
    await this.proxy.stop();
  }
}
