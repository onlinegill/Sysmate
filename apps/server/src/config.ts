import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type Config = {
  host: string;
  port: number;
  dataDir: string;
  configDir: string;
  webDir: string;
  passwordFile: string;
  /** The only folder Files and agent tools can touch. */
  workspaceDir: string;
  chromePath: string;
  databaseUrl: string;
  /** Where project folders may live. */
  projectRoot: string;
  /** Folder holding the `claude` and `codex` commands, if installed. */
  cliDir?: string;
  /** Pinned local runtime for extraction-shaped watch checks. Missing files simply disable it. */
  needle?: { cli: string; weights: string };
  publicOrigin?: string;
  /** OpenAI-compatible endpoint. Set by the owner only, never from a request. */
  modelBaseUrl: string;
  /** Exact origins allowed to make browser requests. */
  allowedOrigins: string[];
  /** Exact Host header values this server answers to. */
  allowedHosts: string[];
  secureCookies: boolean;
  /** When on, a default password must be changed before the workspace can be used. */
  forcePasswordChange: boolean;
  /** Running inside the Docker pack, where the container's own port mapping decides who can reach it. */
  inContainer: boolean;
  /** The host-side address the container port is published on, when running in the Docker pack. */
  bindAddress: string;
  /** Google OAuth credentials, when configured on the host. */
  googleOAuth?: { clientId: string; clientSecret: string; redirectUri: string };
};

const CHROME_PATHS = [
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
];

const here = dirname(fileURLToPath(import.meta.url));
// src/ (tsx dev) and dist/ (built) both sit one level under apps/server.
const defaultWebDir = () => {
  const candidate = resolve(here, "..", "..", "..", "apps", "web", "dist");
  return existsSync(candidate) ? candidate : resolve("apps/web/dist");
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // In the Docker pack, the container's own port mapping decides who can reach it.
  const inContainer = env.SYSMATE_IN_CONTAINER === "1";
  const host = env.SYSMATE_HOST ?? "127.0.0.1";
  if (host !== "127.0.0.1" && !(host === "0.0.0.0" && inContainer)) {
    throw new Error("SYSMATE_HOST must be exactly 127.0.0.1");
  }

  const port = Number(env.SYSMATE_PORT ?? 9897);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error("SYSMATE_PORT must be between 1024 and 65535");
  }

  const publicOrigin = parsePublicOrigin(env.SYSMATE_PUBLIC_ORIGIN);
  const home = homedir();
  const configDir = resolve(env.SYSMATE_CONFIG_DIR ?? join(home, ".config/sysmate"));
  const localOrigin = `http://127.0.0.1:${port}`;
  const dataDir = resolve(env.SYSMATE_DATA_DIR ?? join(home, ".local/share/sysmate"));

  return {
    host,
    port,
    dataDir,
    configDir,
    // Default relative to this file (apps/server/src → repo root), not to the cwd:
    // a `pnpm dev:server` run from apps/server still found its web build.
    webDir: resolve(env.SYSMATE_WEB_DIR ?? defaultWebDir()),
    passwordFile: resolve(env.SYSMATE_PASSWORD_FILE ?? join(configDir, "password")),
    workspaceDir: resolve(env.SYSMATE_WORKSPACE ?? join(dataDir, "workspace")),
    chromePath: env.SYSMATE_CHROME ?? CHROME_PATHS.find((path) => existsSync(path)) ?? "",
    cliDir: env.SYSMATE_CLI_DIR,
    needle: {
      cli: resolve(env.SYSMATE_NEEDLE_CLI ?? "/opt/sysmate/vendor/cactus/cactus"),
      weights: resolve(env.SYSMATE_NEEDLE_WEIGHTS ?? "/opt/sysmate/vendor/cactus/needle3.cact"),
    },
    databaseUrl: requireDatabaseUrl(env.SYSMATE_DATABASE_URL),
    projectRoot: resolve(env.SYSMATE_PROJECT_ROOT ?? home),
    publicOrigin,
    modelBaseUrl: parseModelUrl(env.SYSMATE_MODEL_BASE_URL ?? "http://127.0.0.1:8080/v1"),
    allowedOrigins: publicOrigin ? [publicOrigin] : [localOrigin, `http://localhost:${port}`],
    allowedHosts: publicOrigin
      ? [new URL(publicOrigin).host, `127.0.0.1:${port}`]
      : [`127.0.0.1:${port}`, `localhost:${port}`],
    secureCookies: Boolean(publicOrigin),
    forcePasswordChange: env.SYSMATE_FORCE_PASSWORD_CHANGE === "1",
    inContainer: env.SYSMATE_IN_CONTAINER === "1",
    bindAddress: env.SYSMATE_BIND_ADDRESS ?? "127.0.0.1",
    googleOAuth: (() => {
      const clientId = env.SYSMATE_GOOGLE_CLIENT_ID?.trim();
      const clientSecret = env.SYSMATE_GOOGLE_CLIENT_SECRET?.trim();
      const redirectUri = env.SYSMATE_GOOGLE_REDIRECT_URI?.trim();
      return clientId && clientSecret && redirectUri ? { clientId, clientSecret, redirectUri } : undefined;
    })(),
  };
}

function requireDatabaseUrl(value: string | undefined): string {
  if (!value || !/^postgres(ql)?:\/\//.test(value)) throw new Error("SYSMATE_DATABASE_URL must be a postgres:// address");
  return value;
}

function parseModelUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("SYSMATE_MODEL_BASE_URL must be an HTTP or HTTPS URL");
  }
  return value.replace(/\/$/, "");
}

function parsePublicOrigin(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const url = new URL(value);
  if (url.protocol !== "https:" || url.origin !== value) {
    throw new Error("SYSMATE_PUBLIC_ORIGIN must be an exact HTTPS origin");
  }
  return value;
}
