import { randomBytes } from "node:crypto";
import type { ConnectorDefinition, ConnectorStatus } from "@sysmate/contracts";
import type { Db } from "./db.js";
import { UserError } from "./errors.js";
import type { SecretStore } from "./secrets.js";

const PENDING_LIFETIME_MS = 10 * 60 * 1000;
const MAX_PATH_LENGTH = 300;
const MAX_ANSWER_LENGTH = 4000;
const MAX_CREDENTIAL_LENGTH = 400;

/** Where a service's OAuth lives. Tests point these at a local stand-in. */
export type ConnectorEndpoints = { authorize: string; token: string; account: string; api: string };

type Definition = {
  id: string;
  label: string;
  blurb: string;
  scope: string;
  /** Fields to read off the account response, in the order to try them. */
  accountFields: string[];
  endpoints: ConnectorEndpoints;
};

/**
 * The services Sysmate can sign into besides Google. WhatsApp is deliberately absent: the
 * owner's WhatsApp stays on their own phone, and Sysmate has no business signing into it.
 */
const CATALOG: Definition[] = [
  {
    id: "github",
    label: "GitHub",
    blurb: "Read the owner's repositories, issues and pull requests.",
    scope: "read:user repo",
    accountFields: ["login", "name"],
    endpoints: {
      authorize: "https://github.com/login/oauth/authorize",
      token: "https://github.com/login/oauth/access_token",
      account: "https://api.github.com/user",
      api: "https://api.github.com",
    },
  },
  {
    id: "slack",
    label: "Slack",
    blurb: "Know who the owner is on their Slack workspace.",
    scope: "openid profile",
    accountFields: ["email", "name"],
    endpoints: {
      authorize: "https://slack.com/openid/connect/authorize",
      token: "https://slack.com/api/openid.connect.token",
      account: "https://slack.com/api/openid.connect.userInfo",
      api: "https://slack.com",
    },
  },
  {
    id: "microsoft",
    label: "Microsoft",
    blurb: "Read the owner's Microsoft account and what their calendar holds.",
    scope: "User.Read",
    accountFields: ["mail", "userPrincipalName", "displayName"],
    endpoints: {
      authorize: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
      token: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
      account: "https://graph.microsoft.com/v1.0/me",
      api: "https://graph.microsoft.com/v1.0",
    },
  },
];

type Row = { id: string; account: string; scopes: string; connected_at: number; refreshed_at: number };
type TokenResponse = { access_token?: string; expires_in?: number; refresh_token?: string };
type Accepted = Required<Pick<TokenResponse, "access_token">> & TokenResponse;

function keysFor(id: string) {
  return {
    clientId: `connector.${id}.clientId`,
    clientSecret: `connector.${id}.clientSecret`,
    access: `connector.${id}.accessToken`,
    refresh: `connector.${id}.refreshToken`,
    expiry: `connector.${id}.expiry`,
  };
}

/** Only a plain path on the service's own API — never a host, never a relative hop. */
function safePath(value: unknown): string {
  const path = typeof value === "string" ? value.trim() : "";
  if (!path.startsWith("/") || path.startsWith("//") || path.length > MAX_PATH_LENGTH) {
    throw new UserError("invalid_params", "Give a path on the service, like /user/repos.");
  }
  if (path.includes("..") || path.includes("\\")) throw new UserError("invalid_params", "That path is not allowed.");
  return path;
}

/**
 * Managed OAuth for the services beyond Google: this server holds the client credentials,
 * runs the sign-in, and keeps the tokens in the encrypted secret store. Each connector
 * stays inert until the owner puts a client id and secret in Settings.
 */
export class Connectors {
  private readonly pending = new Map<string, { id: string; until: number }>();

  constructor(
    private readonly db: Db,
    private readonly secrets: SecretStore,
    private readonly redirect: (id: string) => string,
    private readonly overrides: Record<string, Partial<ConnectorEndpoints>> = {},
    private readonly now = () => Date.now(),
  ) {}

  definitions(): ConnectorDefinition[] {
    return CATALOG.map(({ id, label, blurb, scope }) => ({ id, label, blurb, scope }));
  }

  async statuses(): Promise<ConnectorStatus[]> {
    const rows = (await this.db.prepare("SELECT * FROM connectors").all()) as Row[];
    const connected = new Map(rows.map((row) => [row.id, row]));
    return CATALOG.map((entry) => this.view(entry, connected.get(entry.id)));
  }

  async status(id: string): Promise<ConnectorStatus> {
    const entry = this.entry(id);
    return this.view(entry, await this.row(entry.id));
  }

  /** Stores the client credentials this server will sign in with. */
  async configure(id: string, clientId: unknown, clientSecret: unknown): Promise<ConnectorStatus> {
    const entry = this.entry(id);
    const client = typeof clientId === "string" ? clientId.trim() : "";
    const secret = typeof clientSecret === "string" ? clientSecret.trim() : "";
    if (!client || !secret) throw new UserError("invalid_params", `${entry.label} needs both a client id and a client secret.`);
    if (client.length > MAX_CREDENTIAL_LENGTH || secret.length > MAX_CREDENTIAL_LENGTH) {
      throw new UserError("limit", "Those credentials are too long.");
    }
    const keys = keysFor(entry.id);
    this.secrets.set(keys.clientId, client);
    this.secrets.set(keys.clientSecret, secret);
    return this.view(entry, await this.row(entry.id));
  }

  /** Builds the service's authorization URL for a fresh, one-time state. */
  authUrl(id: string): string {
    const entry = this.entry(id);
    const keys = keysFor(entry.id);
    const clientId = this.secrets.get(keys.clientId);
    if (!clientId || !this.secrets.get(keys.clientSecret)) {
      throw new UserError("unavailable", `${entry.label} is not set up on this server.`);
    }
    const state = randomBytes(18).toString("base64url");
    const now = this.now();
    // Sign-in links nobody finished would otherwise sit in memory for the life of the server.
    for (const [stale, entry] of this.pending) if (entry.until < now) this.pending.delete(stale);
    this.pending.set(state, { id: entry.id, until: now + PENDING_LIFETIME_MS });
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: this.redirect(entry.id),
      response_type: "code",
      scope: entry.scope,
      state,
    });
    return `${this.endpoints(entry).authorize}?${params}`;
  }

  /** Finishes the redirect: checks the state, trades the code, remembers the account. */
  async finish(id: string, code: string, state: string): Promise<ConnectorStatus> {
    const entry = this.entry(id);
    const pending = this.pending.get(state);
    if (!pending || pending.id !== entry.id || pending.until < this.now()) {
      throw new UserError("invalid_params", "That sign-in link has expired. Try again.");
    }
    this.pending.delete(state);
    const keys = keysFor(entry.id);
    const clientId = this.secrets.get(keys.clientId);
    const clientSecret = this.secrets.get(keys.clientSecret);
    if (!clientId || !clientSecret) throw new UserError("unavailable", `${entry.label} is not set up on this server.`);
    if (!code) throw new UserError("invalid_params", "The service did not send a sign-in code.");

    const token = await this.tokenRequest(entry, new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: this.redirect(entry.id),
      grant_type: "authorization_code",
    }));
    const account = await this.accountName(entry, token.access_token);
    this.secrets.set(keys.access, token.access_token);
    this.secrets.set(keys.expiry, String(this.now() + (token.expires_in ?? 3600) * 1000));
    if (token.refresh_token) this.secrets.set(keys.refresh, token.refresh_token);
    await this.db.prepare(`
      INSERT INTO connectors (id, account, scopes, connected_at, refreshed_at) VALUES (?,?,?,?,?)
      ON CONFLICT (id) DO UPDATE SET account = EXCLUDED.account, scopes = EXCLUDED.scopes, refreshed_at = EXCLUDED.refreshed_at
    `).run(entry.id, account, entry.scope, this.now(), this.now());
    return this.view(entry, await this.row(entry.id));
  }

  /** Drops the connection but keeps the client credentials, so reconnecting is one click. */
  async disconnect(id: string): Promise<ConnectorStatus> {
    const entry = this.entry(id);
    await this.db.prepare("DELETE FROM connectors WHERE id = ?").run(entry.id);
    const keys = keysFor(entry.id);
    for (const key of [keys.access, keys.refresh, keys.expiry]) this.secrets.delete(key);
    return this.view(entry, undefined);
  }

  /** Drops the connection and the client credentials this server was given. */
  async forget(id: string): Promise<ConnectorStatus> {
    const entry = this.entry(id);
    await this.disconnect(entry.id);
    const keys = keysFor(entry.id);
    this.secrets.delete(keys.clientId);
    this.secrets.delete(keys.clientSecret);
    return this.view(entry, undefined);
  }

  /** A live access token, refreshed when it is missing or near expiry. */
  async accessToken(id: string): Promise<string> {
    const entry = this.entry(id);
    const keys = keysFor(entry.id);
    const existing = this.secrets.get(keys.access);
    const expiry = Number(this.secrets.get(keys.expiry) ?? 0);
    if (existing && this.now() < expiry - 60_000) return existing;

    const refresh = this.secrets.get(keys.refresh);
    const clientId = this.secrets.get(keys.clientId);
    const clientSecret = this.secrets.get(keys.clientSecret);
    if (!refresh || !clientId || !clientSecret) throw new UserError("unavailable", `Connect ${entry.label} in Settings first.`);
    const token = await this.tokenRequest(entry, new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refresh,
      client_id: clientId,
      client_secret: clientSecret,
    }));
    this.secrets.set(keys.access, token.access_token);
    this.secrets.set(keys.expiry, String(this.now() + (token.expires_in ?? 3600) * 1000));
    return token.access_token;
  }

  /** One read-only GET on the service's own API, for a bot that was given the tool. */
  async read(id: string, path: unknown): Promise<string> {
    const entry = this.entry(id);
    const wanted = safePath(path);
    const token = await this.accessToken(entry.id);
    const response = await fetch(`${this.endpoints(entry).api}${wanted}`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    }).catch(() => undefined);
    if (!response) throw new UserError("unavailable", `${entry.label} could not be reached.`);
    if (!response.ok) throw new UserError("unavailable", `${entry.label} refused the request.`);
    const body = (await response.text().catch(() => "")).trim();
    if (!body) return `${entry.label} answered with nothing.`;
    return body.length > MAX_ANSWER_LENGTH ? `${body.slice(0, MAX_ANSWER_LENGTH)}…` : body;
  }

  private entry(id: string): Definition {
    const wanted = typeof id === "string" ? id.trim().toLowerCase() : "";
    const found = CATALOG.find((entry) => entry.id === wanted);
    if (!found) throw new UserError("not_found", "There is no connector by that name.");
    return found;
  }

  private endpoints(entry: Definition): ConnectorEndpoints {
    return { ...entry.endpoints, ...(this.overrides[entry.id] ?? {}) };
  }

  private async row(id: string): Promise<Row | undefined> {
    return (await this.db.prepare("SELECT * FROM connectors WHERE id = ?").get(id)) as Row | undefined;
  }

  private view(entry: Definition, row: Row | undefined): ConnectorStatus {
    const keys = keysFor(entry.id);
    return {
      id: entry.id,
      label: entry.label,
      blurb: entry.blurb,
      configured: Boolean(this.secrets.get(keys.clientId) && this.secrets.get(keys.clientSecret)),
      connected: Boolean(row),
      account: row?.account ?? null,
      connectedAt: row?.connected_at ?? null,
    };
  }

  private async accountName(entry: Definition, token: string): Promise<string> {
    const response = await fetch(this.endpoints(entry).account, {
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    }).catch(() => undefined);
    if (!response || !response.ok) return entry.label;
    const body = (await response.json().catch(() => undefined)) as Record<string, unknown> | undefined;
    for (const field of entry.accountFields) {
      const value = body?.[field];
      if (typeof value === "string" && value.trim()) return value.trim().slice(0, 200);
    }
    return entry.label;
  }

  private async tokenRequest(entry: Definition, form: URLSearchParams): Promise<Accepted> {
    const response = await fetch(this.endpoints(entry).token, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: form.toString(),
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    }).catch(() => undefined);
    if (!response || !response.ok) throw new UserError("unavailable", `${entry.label} did not accept the sign-in.`);
    const data = (await response.json().catch(() => undefined)) as TokenResponse | undefined;
    if (!data?.access_token) throw new UserError("unavailable", `${entry.label} did not accept the sign-in.`);
    return data as Accepted;
  }
}
