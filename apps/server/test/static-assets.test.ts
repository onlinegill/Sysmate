import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, test } from "node:test";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createTestDatabase } from "./test-database.js";

const PORT = 19895;
const HOST = `127.0.0.1:${PORT}`;

describe("web static assets", () => {
  let root: string;
  let app: Awaited<ReturnType<typeof buildApp>>;

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "sysmate-static-assets-"));
    const webDir = join(root, "web");
    mkdirSync(join(webDir, "assets"), { recursive: true });
    writeFileSync(join(webDir, "index.html"), "<!doctype html><div id=\"app\"></div>");
    writeFileSync(join(root, "password"), "synthetic-test-password-0123456789", { mode: 0o600 });

    app = await buildApp(loadConfig({
      SYSMATE_PORT: String(PORT),
      SYSMATE_DATA_DIR: join(root, "data"),
      SYSMATE_CONFIG_DIR: join(root, "config"),
      SYSMATE_WEB_DIR: webDir,
      SYSMATE_PASSWORD_FILE: join(root, "password"),
      SYSMATE_DATABASE_URL: await createTestDatabase(),
    }));
    await app.ready();
  });

  after(async () => {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  });

  test("serves Vite assets added after the server starts", async () => {
    const asset = "window.__sysmateAssetLoaded = true;";
    writeFileSync(join(root, "web", "assets", "index-created-after-boot.js"), asset);

    const response = await app.inject({
      method: "GET",
      url: "/assets/index-created-after-boot.js",
      headers: { host: HOST },
    });

    assert.equal(response.statusCode, 200);
    assert.equal(response.body, asset);
    assert.match(response.headers["content-type"] ?? "", /javascript/);
  });

  test("the page's policy allows exactly the pre-paint theme script in index.html", async () => {
    // Editing that script changes its hash; without this the browser blocks it and the page
    // flashes the wrong theme on load, with nothing but a console error to show for it.
    const html = readFileSync(fileURLToPath(new URL("../../web/index.html", import.meta.url)), "utf8");
    const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
    const hash = `'sha256-${createHash("sha256").update(script).digest("base64")}'`;
    const response = await app.inject({ method: "GET", url: "/", headers: { host: HOST } });
    assert.ok(String(response.headers["content-security-policy"]).includes(hash), `the policy should list ${hash}`);
  });

  test("serves the SPA entry point for client-side routes", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/settings",
      headers: { host: HOST },
    });

    assert.equal(response.statusCode, 200);
    assert.match(response.body, /id="app"/);
  });
});
