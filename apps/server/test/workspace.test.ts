import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import { CSRF_HEADER, type BrowserOutput, type BrowserSession, type BrowserState, type FileContent, type FolderListing, type TerminalOutput, type TerminalSession } from "@sysmate/contracts";
import WebSocket from "ws";
import * as pty from "node-pty";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createTestDatabase } from "./test-database.js";
import { BlockedAddressError, fetchPublic, isWebUrlAllowed, resolvePublicHost } from "../src/network-guard.js";
import { WorkspaceFiles } from "../src/workspace-files.js";

const PORT = 19896;
const ORIGIN = `http://127.0.0.1:${PORT}`;
/** Sign-in needs the token Sysmate hands out before a session exists. */
const pendingCsrf = async (): Promise<string> => {
  const response = await fetch(`${ORIGIN}/v1/auth/bootstrap`, { headers: { origin: ORIGIN } });
  return (await response.json() as { csrfToken: string }).csrfToken;
};
const PASSWORD = "synthetic-test-password-0123456789";

/**
 * A shell needs a real pseudo-terminal, and a host can simply be out of them. That is a
 * missing fixture rather than a Sysmate fault, so those tests say so and skip. Node reads test
 * options when the suite is registered, so this is decided synchronously up front.
 */
function noPty(): string | boolean {
  try {
    const terminal = pty.spawn("/bin/sh", ["-c", "exit"], { name: "xterm", cols: 80, rows: 24, cwd: tmpdir() });
    terminal.kill();
    return false;
  } catch (failure) {
    const reason = failure instanceof Error ? failure.message : String(failure);
    console.warn(`Terminal tests skipped: no free pseudo-terminal on this host (${reason})`);
    return `no free pseudo-terminal on this host (${reason})`;
  }
}

describe("Workspace features", () => {
  let root: string;
  let databaseUrl: string;
  let workspace: string;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let cookie: string;
  let csrf: string;
  let site: Server;
  let sitePort: number;
  let siteHits: string[];
  let siteCookies: string[] = [];
  const sockets: WebSocket[] = [];

  const rpc = async <T = unknown>(method: string, params?: unknown) => {
    const response = await fetch(`${ORIGIN}/v1/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, cookie, [CSRF_HEADER]: csrf },
      body: JSON.stringify({ method, params }),
    });
    return (await response.json()) as { result: T; error?: { code: string; message: string } };
  };

  const open = async (path: string, headers: Record<string, string> = { origin: ORIGIN, cookie }) => {
    const socket = new WebSocket(`ws://127.0.0.1:${PORT}${path}`, { headers });
    sockets.push(socket);
    const messages: unknown[] = [];
    socket.on("message", (data) => messages.push(JSON.parse(String(data))));
    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", reject);
      socket.once("unexpected-response", (_request, response) => reject(new Error(String(response.statusCode))));
    });
    return { socket, messages };
  };

  const until = async (check: () => boolean | Promise<boolean>, label: string, attempts = 500) => {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.fail(`Timed out waiting for ${label}`);
  };

  before(async () => {
    databaseUrl = await createTestDatabase();
    root = mkdtempSync(join(tmpdir(), "sysmate-workspace-"));
    workspace = join(root, "data/workspace");
    writeFileSync(join(root, "password"), PASSWORD, { mode: 0o600 });
    writeFileSync(join(root, "outside.txt"), "outside secret");
    site = createServer((request, response) => {
      siteHits.push(`${request.headers.host}${request.url}`);
      siteCookies.push(request.headers.cookie ?? "");
      if (request.url === "/sign-in") response.setHeader("set-cookie", "token=sysmate-test-session; Max-Age=3600");
      if (request.url === "/redirect") {
        response.writeHead(302, { location: `http://private.test:${sitePort}/secret` }).end();
        return;
      }
      response.setHeader("content-type", "text/html");
      if (request.url === "/long") {
        response.end(`<title>Long page</title><style>html,body{margin:0}</style><div style="height:6000px"></div>
          <script>addEventListener("scroll", () => document.title = "Scrolled " + (scrollY > 500));
          addEventListener("load", () => { document.title = "Long page " + (innerWidth - document.documentElement.clientWidth); });</script>`);
        return;
      }
      response.end(
        request.url === "/secret"
          ? "<title>Secret</title>"
          : `<title>Public page</title><input id="box" autofocus><img src="http://private.test:${sitePort}/image"><a href="/two" style="position:fixed;left:0;top:0;width:100vw;height:100vh">next</a>`,
      );
    });
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
    sitePort = (site.address() as AddressInfo).port;
    app = await buildApp(
      loadConfig({
        SYSMATE_PORT: String(PORT),
        SYSMATE_DATA_DIR: join(root, "data"),
        SYSMATE_CONFIG_DIR: join(root, "config"),
        SYSMATE_WEB_DIR: join(root, "web"),
        SYSMATE_PASSWORD_FILE: join(root, "password"),
        SYSMATE_DATABASE_URL: databaseUrl,
      }),
      { resolveHost: async (host) => (host === "public.test" ? "127.0.0.1" : undefined) },
    );
    await app.listen({ host: "127.0.0.1", port: PORT });
    const login = await fetch(`${ORIGIN}/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, [CSRF_HEADER]: await pendingCsrf() },
      body: JSON.stringify({ password: PASSWORD }),
    });
    cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    csrf = ((await login.json()) as { csrfToken: string }).csrfToken;
  });

  beforeEach(() => {
    siteHits = [];
  });
  afterEach(() => {
    for (const socket of sockets.splice(0)) socket.terminate();
  });
  after(async () => {
    await app.close();
    site.closeAllConnections();
    await new Promise((resolve) => site.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });

  describe("Files", () => {
    test("create, list, read, save and delete a real file", async () => {
      const created = await rpc<FileContent>("files.create", { name: "plan.md" });
      assert.equal(created.result.path, "plan.md");
      const saved = await rpc<FileContent>("files.write", { path: "plan.md", content: "# Plan", modified: created.result.modified });
      assert.equal(saved.error, undefined);
      assert.equal(readFileSync(join(workspace, "plan.md"), "utf8"), "# Plan");
      assert.equal(statSync(join(workspace, "plan.md")).mode & 0o077, 0);
      const listing = await rpc<FolderListing>("files.list", {});
      assert.ok(listing.result.entries.some((entry) => entry.name === "plan.md" && entry.type === "file"));
      assert.equal((await rpc<FileContent>("files.read", { path: "plan.md" })).result.content, "# Plan");
      await rpc("files.delete", { path: "plan.md" });
      assert.equal(existsSync(join(workspace, "plan.md")), false);
    });

    test("paths outside the workspace are refused", async () => {
      for (const path of ["../outside.txt", "../../outside.txt", "/etc/passwd", "a/../../outside.txt", "..\\outside.txt", "x\0y"]) {
        const read = await rpc("files.read", { path });
        assert.ok(read.error, `read ${JSON.stringify(path)}`);
        assert.equal(JSON.stringify(read).includes("outside secret"), false);
        assert.ok((await rpc("files.list", { path })).error, `list ${JSON.stringify(path)}`);
        assert.ok((await rpc("files.delete", { path })).error, `delete ${JSON.stringify(path)}`);
      }
      assert.ok(existsSync(join(root, "outside.txt")));
    });

    test("file names cannot carry a path", async () => {
      for (const name of ["../evil.txt", "a/b.txt", "..", ".", "", "x\0"]) {
        assert.ok((await rpc("files.create", { name })).error, name);
      }
      assert.equal(existsSync(join(root, "evil.txt")), false);
    });

    test("symlinks cannot be used to leave the workspace", async () => {
      symlinkSync(join(root, "outside.txt"), join(workspace, "link.txt"));
      symlinkSync(root, join(workspace, "linkdir"));
      const read = await rpc("files.read", { path: "link.txt" });
      assert.ok(read.error);
      assert.ok((await rpc("files.read", { path: "linkdir/outside.txt" })).error);
      assert.ok((await rpc("files.list", { path: "linkdir" })).error);
      assert.ok((await rpc("files.create", { folder: "linkdir", name: "evil.txt" })).error);
      assert.ok((await rpc("files.write", { path: "link.txt", content: "x", modified: 0 })).error);
      assert.ok((await rpc("files.write", { path: "linkdir/outside.txt", content: "x", modified: 0 })).error);
      assert.equal(readFileSync(join(root, "outside.txt"), "utf8"), "outside secret");

      const listing = await rpc<FolderListing>("files.list", {});
      assert.equal(listing.result.entries.find((entry) => entry.name === "link.txt")?.type, "link");

      // Deleting a link removes the link, never what it points to.
      await rpc("files.delete", { path: "link.txt" });
      await rpc("files.delete", { path: "linkdir" });
      assert.ok(existsSync(join(root, "outside.txt")));
    });

    test("saving over a newer version is refused", async () => {
      const created = await rpc<FileContent>("files.create", { name: "race.md" });
      writeFileSync(join(workspace, "race.md"), "changed elsewhere");
      utimesSync(join(workspace, "race.md"), new Date(), new Date(Date.now() + 5000));
      const saved = await rpc("files.write", { path: "race.md", content: "mine", modified: created.result.modified });
      assert.equal(saved.error?.code, "conflict");
      assert.equal(readFileSync(join(workspace, "race.md"), "utf8"), "changed elsewhere");
    });

    test("existing files, binary files and huge files are handled safely", async () => {
      writeFileSync(join(workspace, "taken.txt"), "keep");
      assert.equal((await rpc("files.create", { name: "taken.txt" })).error?.code, "conflict");
      assert.equal(readFileSync(join(workspace, "taken.txt"), "utf8"), "keep");
      writeFileSync(join(workspace, "image.bin"), Buffer.from([1, 0, 2]));
      assert.match((await rpc("files.read", { path: "image.bin" })).error?.message ?? "", /binary/);
      writeFileSync(join(workspace, "big.txt"), "x".repeat(2 * 1024 * 1024 + 1));
      assert.equal((await rpc("files.read", { path: "big.txt" })).error?.code, "limit");
    });

    test("a folder with files is not deleted", async () => {
      mkdirSync(join(workspace, "full"));
      writeFileSync(join(workspace, "full/a.txt"), "a");
      assert.ok((await rpc("files.delete", { path: "full" })).error);
      assert.ok(existsSync(join(workspace, "full/a.txt")));
    });
  });

  describe("Terminal", () => {
    const output = (messages: unknown[]) =>
      (messages as TerminalOutput[]).flatMap((message) => (message.type === "output" ? [message.data] : [])).join("");

    const start = async () => {
      const { result, error } = await rpc<TerminalSession>("terminal.create");
      if (!result?.id) throw new Error(`terminal.create failed: ${error?.message ?? "no result"}`);
      const connection = await open(`/v1/terminal?id=${result.id}`);
      const send = (data: string) => connection.socket.send(JSON.stringify({ type: "input", data }));
      return { ...connection, id: result.id, send };
    };

    test("runs real commands in the workspace", { skip: noPty() }, async () => {
      const { messages, send } = await start();
      send("pwd; echo sysmate-$((40+2))\n");
      await until(() => output(messages).includes("sysmate-42"), "command output");
      assert.ok(output(messages).includes(workspace.split("/").slice(-2).join("/")));
    });

    test("Sysmate's own settings stay out of the shell", { skip: noPty() }, async () => {
      process.env.SYSMATE_SECRET_TEST = "do-not-leak";
      const { messages, send } = await start();
      send("env | grep -c SYSMATE_; echo done-$SYSMATE_SECRET_TEST-end\n");
      await until(() => output(messages).includes("done--end"), "clean environment");
      delete process.env.SYSMATE_SECRET_TEST;
      assert.equal(output(messages).includes("do-not-leak"), false);
    });

    test("reconnecting replays earlier output", { skip: noPty() }, async () => {
      const { messages, send, id } = await start();
      send("echo replay-marker\n");
      await until(() => /replay-marker\r?\n/.test(output(messages)), "first output");
      const second = await open(`/v1/terminal?id=${id}`);
      await until(() => output(second.messages).includes("replay-marker"), "replayed output");
    });

    test("stop ends the shell and is reported", { skip: noPty() }, async () => {
      const { messages, id } = await start();
      await rpc("terminal.stop", { id });
      await until(() => (messages as TerminalOutput[]).some((message) => message.type === "exit"), "exit");
      const sessions = await rpc<TerminalSession[]>("terminal.list");
      assert.equal(sessions.result.find((session) => session.id === id)?.running, false);
      assert.equal((await rpc("terminal.remove", { id })).error, undefined);
    });

    test("a running terminal cannot be removed", { skip: noPty() }, async () => {
      const { id } = await start();
      assert.equal((await rpc("terminal.remove", { id })).error?.code, "busy");
      await rpc("terminal.stop", { id });
    });

    test("a terminal can be renamed", { skip: noPty() }, async () => {
      const { id } = await start();
      const renamed = await rpc<TerminalSession>("terminal.rename", { id, title: "Renamed Shell" });
      assert.equal(renamed.error, undefined);
      const list = await rpc<TerminalSession[]>("terminal.list");
      assert.equal(list.result.find((item) => item.id === id)?.title, "Renamed Shell");
      await rpc("terminal.stop", { id });
    });

    test("the session limit is enforced", { skip: noPty() }, async () => {
      const created: string[] = [];
      let last;
      for (let count = 0; count < 12; count += 1) {
        last = await rpc<TerminalSession>("terminal.create");
        if (last.error) break;
        created.push(last.result.id);
      }
      assert.equal(last?.error?.code, "limit");
      for (const { id } of (await rpc<TerminalSession[]>("terminal.list")).result) {
        await rpc("terminal.stop", { id });
      }
      await until(async () => (await rpc<TerminalSession[]>("terminal.list")).result.every((item) => !item.running), "all stopped");
    });

    test("a finished shell leaves the list, so it cannot hold a slot", async () => {
      // An ended shell used to stay listed forever, so eight of them looked like a full
      // terminal limit even though nothing was running.
      const probe = await rpc<TerminalSession>("terminal.create");
      if (!probe.result?.id) {
        // Nothing to reap without a PTY, but a refusal must still be a real refusal, not a 500.
        assert.ok(probe.error, "terminal.create reports an error instead of an empty result");
        return;
      }
      await rpc("terminal.stop", { id: probe.result.id });
      await until(
        async () =>
          !(await rpc<TerminalSession[]>("terminal.list")).result.some((item) => item.id === probe.result?.id),
        "the finished shell to leave the list",
      );
    });

    test("sockets need a session and the right origin, and an unknown id closes", async () => {
      await assert.rejects(open("/v1/terminal?id=x", { origin: ORIGIN }), /401/);
      await assert.rejects(open("/v1/terminal?id=x", { origin: "https://evil.example", cookie }), /403/);
      await assert.rejects(open("/v1/terminal?id=x", { cookie }), /403/);
      const { socket } = await open("/v1/terminal?id=missing");
      assert.equal(await new Promise((resolve) => socket.once("close", resolve)), 4404);
    });

    test("a bad message does not take the server down", { skip: noPty() }, async () => {
      const { socket, messages, send } = await start();
      socket.send("not json");
      socket.send(JSON.stringify({ type: "resize", cols: -5, rows: 1e9 }));
      send("echo still-alive\n");
      await until(() => /still-alive\r?\n/.test(output(messages)), "shell after bad input");
    });
  });

  describe("Network guard", () => {
    test("private, loopback, tailnet and metadata addresses are refused", async () => {
      for (const url of [
        "http://localhost/", "http://127.0.0.1/", "http://127.1/", "http://2130706433/", "http://0x7f.0.0.1/",
        "http://[::1]/", "http://[::ffff:127.0.0.1]/", "http://[::7f00:1]/", "http://[64:ff9b::7f00:1]/", "http://[2002:7f00:1::]/", "http://10.0.0.5/", "http://172.16.0.1/",
        "http://192.168.1.1/", "http://169.254.169.254/latest/meta-data/", "http://100.100.100.100:8080/v1/models",
        "https://sysmate.example.com:9898/", "http://0.0.0.0/", "http://[fd7a:115c:a1e0::736:eb06]/",
        "file:///etc/passwd", "chrome://settings", "javascript:alert(1)", "data:text/html,x", "ftp://example.com/",
      ]) {
        assert.equal(await isWebUrlAllowed(url, resolvePublicHost), false, url);
      }
    });

    test("a fetch connects to the checked address, not a fresh DNS answer", async () => {
      const server = createServer((_request, response) => response.end("pinned"));
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const port = (server.address() as AddressInfo).port;
      try {
        // "rebind.invalid" never resolves in DNS, so reaching the server proves the socket
        // went to the address the resolver approved.
        const answer = await fetchPublic(`http://rebind.invalid:${port}/`, {
          timeoutMs: 5_000, maxBytes: 1024, resolve: async () => "127.0.0.1",
        });
        assert.equal(answer.body, "pinned");
        await assert.rejects(
          fetchPublic(`http://127.0.0.1:${port}/`, { timeoutMs: 5_000, maxBytes: 1024 }),
          BlockedAddressError,
        );
      } finally {
        server.close();
      }
    });

    test("a public address is allowed", async () => {
      assert.equal(await isWebUrlAllowed("https://1.1.1.1/", resolvePublicHost), true);
    });
  });

  describe("Browser", () => {
    const frames = (messages: unknown[]) => (messages as BrowserOutput[]).filter((message) => message.type === "frame");
    const lastState = (messages: unknown[]) =>
      (messages as BrowserOutput[]).filter((message) => message.type === "state").at(-1) as BrowserState | undefined;
    const pageUrl = (path = "/") => `http://public.test:${sitePort}${path}`;

    const start = async () => {
      const { result, error } = await rpc<BrowserSession>("browser.open");
      assert.equal(error, undefined);
      const connection = await open(`/v1/browser?id=${result.id}`);
      const send = (message: object) => connection.socket.send(JSON.stringify(message));
      return { ...connection, id: result.id, send };
    };

    test("loads a real page, streams frames, and takes clicks and typing", async () => {
      const { messages, send, id } = await start();
      send({ type: "navigate", url: pageUrl() });
      await until(() => lastState(messages)?.title === "Public page", "the page title");
      await until(() => frames(messages).length > 0, "a video frame");
      assert.ok((frames(messages)[0] as { data: string }).data.length > 100);

      send({ type: "mouse", x: 300, y: 300, button: "left", pressed: true });
      send({ type: "mouse", x: 300, y: 300, button: "left", pressed: false });
      await until(() => lastState(messages)?.url.endsWith("/two") === true, "the clicked link");
      send({ type: "back" });
      await until(() => !lastState(messages)?.url.endsWith("/two"), "going back");
      assert.equal(lastState(messages)?.canGoForward, true);
      await rpc("browser.close", { id });
    });

    test("scrollbars show, and dragging one scrolls the page", async () => {
      const { messages, send, id } = await start();
      send({ type: "navigate", url: pageUrl("/long") });
      await until(() => /^Long page \d/.test(lastState(messages)?.title ?? ""), "the long page");
      const width = Number(lastState(messages)?.title.split(" ").at(-1));
      assert.ok(width > 0, "the scrollbar takes up space");

      send({ type: "mouse", x: 1280 - width / 2, y: 20, button: "left", pressed: true });
      send({ type: "mouse", x: 1280 - width / 2, y: 700, button: "left" });
      send({ type: "mouse", x: 1280 - width / 2, y: 700, button: "left", pressed: false });
      send({ type: "text", text: "" });
      await until(() => lastState(messages)?.title === "Scrolled true", "the drag to scroll the page");
      await rpc("browser.close", { id });
    });

    test("a new tab is announced as blank and active", async () => {
      const { messages, send, id } = await start();
      send({ type: "navigate", url: pageUrl() });
      await until(() => lastState(messages)?.title === "Public page", "the page");
      send({ type: "newTab" });
      await until(() => lastState(messages)?.tabs.length === 2, "the second tab");
      const state = lastState(messages);
      assert.equal(state?.url, "");
      assert.equal(state?.activeTabId, state?.tabs[1]?.id);
      await rpc("browser.close", { id });
    });

    test("tabs open, switch and close", async () => {
      const { messages, send, id } = await start();
      send({ type: "newTab" });
      await until(() => lastState(messages)?.tabs.length === 2, "a second tab");
      const [first] = lastState(messages)?.tabs ?? [];
      send({ type: "activateTab", tabId: first?.id });
      await until(() => lastState(messages)?.activeTabId === first?.id, "switching tabs");
      send({ type: "closeTab", tabId: first?.id });
      await until(() => lastState(messages)?.tabs.length === 1, "closing a tab");
      await rpc("browser.close", { id });
    });

    test("private addresses, redirects and sub-requests never reach the network", async () => {
      const { messages, send, id } = await start();
      send({ type: "navigate", url: `http://127.0.0.1:${sitePort}/secret` });
      await until(() => (messages as BrowserOutput[]).some((message) => message.type === "error"), "a refusal");

      // public.test loads an image from private.test, then redirects to it.
      send({ type: "navigate", url: pageUrl() });
      await until(() => lastState(messages)?.title === "Public page", "the public page");
      send({ type: "navigate", url: pageUrl("/redirect") });
      await until(() => siteHits.some((hit) => hit.endsWith("/redirect")), "the redirect");
      await new Promise((resolve) => setTimeout(resolve, 500));
      assert.equal(siteHits.some((hit) => hit.includes("private.test") || hit.endsWith("/secret") || hit.endsWith("/image")), false, siteHits.join());
      assert.notEqual(lastState(messages)?.title, "Secret");
      await rpc("browser.close", { id });
    });

    test("website sign-ins and tabs come back after a browser is closed, until forgotten", async () => {
      const first = await start();
      first.send({ type: "navigate", url: pageUrl() });
      await until(() => lastState(first.messages)?.title === "Public page", "the first session");
      first.send({ type: "navigate", url: pageUrl("/sign-in") });
      await until(() => siteHits.some((hit) => hit.endsWith("/sign-in")), "the sign-in page");
      await new Promise((resolve) => setTimeout(resolve, 300));
      await rpc("browser.close", { id: first.id });

      const saved = readFileSync(join(root, "config", "browser-state.enc"), "utf8");
      assert.equal(saved.includes("sysmate-test-session"), false, "the saved cookie is encrypted");

      siteHits = [];
      const second = await start();
      await until(() => siteHits.some((hit) => hit.includes("/sign-in")), "the reopened tab");
      assert.ok(siteCookies.at(-1)?.includes("sysmate-test-session"), "the cookie came back");
      await rpc("browser.forgetSaved");
      await rpc("browser.close", { id: second.id });
      await rpc("browser.forgetSaved");
    });

    test("sessions do not share cookies", async () => {
      const first = await start();
      first.send({ type: "navigate", url: pageUrl() });
      await until(() => lastState(first.messages)?.title === "Public page", "the first session");
      const second = await start();
      assert.notEqual(first.id, second.id);
      await until(() => lastState(second.messages) !== undefined, "the second session's state");
      assert.deepEqual(lastState(second.messages)?.tabs.length, 1);
      assert.equal(lastState(second.messages)?.url, "");
      await rpc("browser.close", { id: first.id });
      await rpc("browser.close", { id: second.id });
    });

    test("the session limit is enforced, and closing frees a slot", async () => {
      const ids: string[] = [];
      let last;
      for (let count = 0; count < 5; count += 1) {
        last = await rpc<BrowserSession>("browser.open");
        if (last.error) break;
        ids.push(last.result.id);
      }
      assert.equal(last?.error?.code, "limit");
      for (const id of ids) await rpc("browser.close", { id });
      assert.deepEqual((await rpc<BrowserSession[]>("browser.list")).result, []);
    });

    test("a member cannot drive a browser of another profile", async () => {
      const memberPassword = "member-browser-password-0123456789";
      const created = await rpc<{ id: string }>("profile.create", { name: "Member land" });
      const memberProfile = created.result as { id: string };
      await rpc("user.create", {
        username: "browser-member",
        displayName: "Browser Member",
        password: memberPassword,
        profiles: [memberProfile.id],
      });
      const memberLogin = await fetch(`${ORIGIN}/v1/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN, [CSRF_HEADER]: await pendingCsrf() },
        body: JSON.stringify({ username: "browser-member", password: memberPassword }),
      });
      const memberCookie = (memberLogin.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
      const memberCsrf = ((await memberLogin.json()) as { csrfToken: string }).csrfToken;
      const memberRpc = async <T = unknown>(method: string, params?: unknown) => {
        const response = await fetch(`${ORIGIN}/v1/rpc`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: ORIGIN, cookie: memberCookie, [CSRF_HEADER]: memberCsrf },
          body: JSON.stringify({ method, params }),
        });
        return (await response.json()) as { result: T; error?: { code: string; message: string } };
      };

      const ownerBrowser = await rpc<BrowserSession>("browser.open");
      const ownerId = (ownerBrowser.result as BrowserSession).id;
      // The member knows the id but not the profile: every way of driving it must be refused.
      assert.equal((await memberRpc("browser.close", { id: ownerId })).error?.code, "not_found");
      assert.equal((await memberRpc("browser.takeControl", { id: ownerId })).error?.code, "not_found");
      assert.equal((await memberRpc("browser.done", { id: ownerId })).error?.code, "not_found");

      // The member's own browser still works for the member.
      const memberBrowser = await memberRpc<BrowserSession>("browser.open");
      const memberId = (memberBrowser.result as BrowserSession).id;
      assert.equal((await memberRpc("browser.close", { id: memberId })).error, undefined);

      await rpc("browser.close", { id: ownerId });
    });

    test("sockets need a session and the right origin", async () => {
      await assert.rejects(open("/v1/browser?id=x", { origin: ORIGIN }), /401/);
      await assert.rejects(open("/v1/browser?id=x", { origin: "https://evil.example", cookie }), /403/);
      const { socket } = await open("/v1/browser?id=missing");
      assert.equal(await new Promise((resolve) => socket.once("close", resolve)), 4404);
    });
  });
});

describe("WorkspaceFiles root safety", () => {
  const root = mkdtempSync(join(tmpdir(), "sysmate-workspace-root-"));
  after(() => rmSync(root, { recursive: true, force: true }));

  test("a configured workspace root that is a symlink is refused", async () => {
    const target = join(root, "target");
    mkdirSync(target);
    writeFileSync(join(target, "secret.txt"), "keep");
    const linkedRoot = join(root, "linked-workspace");
    symlinkSync(target, linkedRoot);
    const files = new WorkspaceFiles(`${linkedRoot}/`);

    await assert.rejects(files.ensureRoot(), /symbolic link/);
    await assert.rejects(files.list(""), /symbolic link/);
    await assert.rejects(files.read("secret.txt"), /symbolic link/);
    await assert.rejects(files.mkdir("new-folder"), /symbolic link/);
    await assert.rejects(files.put("new.txt", "x"), /symbolic link/);
    await assert.rejects(files.rootPath(), /symbolic link/);
    assert.equal(readFileSync(join(target, "secret.txt"), "utf8"), "keep");
    assert.equal(existsSync(join(target, "new-folder")), false);
    assert.equal(existsSync(join(target, "new.txt")), false);
  });

  test("a missing root is created as a real directory", async () => {
    const files = new WorkspaceFiles(join(root, "new-workspace"));
    await files.ensureRoot();
    assert.equal(statSync(join(root, "new-workspace")).isDirectory(), true);
    assert.equal(statSync(join(root, "new-workspace")).isSymbolicLink(), false);
  });
});
