import { randomBytes } from "node:crypto";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import { UserError } from "./errors.js";
import type { SecretStore } from "./secrets.js";

export type GoogleStatus = { configured: boolean; connected: boolean; email?: string };

const SCOPES =
  "openid email profile https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/gmail.send";

const KEYS = {
  refresh: "google.refreshToken",
  access: "google.accessToken",
  expiry: "google.expiry",
  email: "google.email",
} as const;

type OAuthConfig = { clientId: string; clientSecret: string; redirectUri: string };
type TokenResponse = { access_token?: string; expires_in?: number; refresh_token?: string; id_token?: string };

function jwtPayload(token: string): Record<string, unknown> {
  const part = token.split(".")[1];
  if (!part) return {};
  try {
    return JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/**
 * Google OAuth 2.0 (authorization code) for Calendar + Gmail. Tokens are kept in the
 * encrypted secret store and never leave the server. When the owner has not configured
 * a Google OAuth client, the connector reports `configured: false` and stays inert.
 */
export class GoogleOAuth {
  private readonly pending = new Map<string, number>();

  constructor(
    private readonly secrets: SecretStore,
    private readonly oauth?: OAuthConfig,
    private readonly tokenUrl = "https://oauth2.googleapis.com/token",
    private readonly apiBase = "https://www.googleapis.com",
    private readonly now = () => Date.now(),
  ) {}

  configured(): boolean {
    return Boolean(this.oauth);
  }

  status(): GoogleStatus {
    if (!this.oauth) return { configured: false, connected: false };
    const connected = Boolean(this.secrets.get(KEYS.refresh));
    return { configured: true, connected, email: this.secrets.get(KEYS.email) ?? undefined };
  }

  /** Builds the Google authorization URL for a fresh, one-time state. */
  authUrl(): string {
    this.requireConfig();
    const now = this.now();
    // Abandoned consent pages never reach finish(), so sweep their states here the way the
    // connectors do; otherwise the map grows for the life of the process.
    for (const [stale, until] of this.pending) if (until < now) this.pending.delete(stale);
    const state = randomBytes(18).toString("base64url");
    this.pending.set(state, now + 10 * 60 * 1000);
    const params = new URLSearchParams({
      client_id: this.oauth!.clientId,
      redirect_uri: this.oauth!.redirectUri,
      response_type: "code",
      scope: SCOPES,
      access_type: "offline",
      prompt: "consent",
      state,
    });
    return `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
  }

  /** Finishes the redirect: verifies state, exchanges the code, stores the tokens. */
  async finish(code: string, state: string): Promise<void> {
    this.requireConfig();
    const until = this.pending.get(state);
    if (!until || until < this.now()) throw new UserError("invalid_params", "That sign-in link has expired. Try again.");
    this.pending.delete(state);

    const form = new URLSearchParams({
      code,
      client_id: this.oauth!.clientId,
      client_secret: this.oauth!.clientSecret,
      redirect_uri: this.oauth!.redirectUri,
      grant_type: "authorization_code",
    });
    const data = await this.tokenRequest(form);
    this.secrets.set(KEYS.access, data.access_token);
    this.secrets.set(KEYS.expiry, String(this.now() + (data.expires_in ?? 3600) * 1000));
    if (data.refresh_token) this.secrets.set(KEYS.refresh, data.refresh_token);
    const email = data.id_token ? jwtPayload(data.id_token).email : undefined;
    if (typeof email === "string") this.secrets.set(KEYS.email, email);
  }

  /** A valid access token, refreshing it when near expiry or missing. */
  async accessToken(): Promise<string> {
    this.requireConfig();
    const existing = this.secrets.get(KEYS.access);
    const expiry = Number(this.secrets.get(KEYS.expiry) ?? 0);
    if (existing && this.now() < expiry - 60_000) return existing;

    const refresh = this.secrets.get(KEYS.refresh);
    if (!refresh) throw new UserError("unavailable", "Connect Google in Settings first.");
    const form = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refresh,
      client_id: this.oauth!.clientId,
      client_secret: this.oauth!.clientSecret,
    });
    const data = await this.tokenRequest(form);
    this.secrets.set(KEYS.access, data.access_token);
    this.secrets.set(KEYS.expiry, String(this.now() + (data.expires_in ?? 3600) * 1000));
    return data.access_token;
  }

  async listEvents(limit = 8): Promise<string> {
    const token = await this.accessToken();
    const timeMin = encodeURIComponent(new Date().toISOString());
    const url = `${this.apiBase}/calendar/v3/calendars/primary/events?maxResults=${limit}&singleEvents=true&orderBy=startTime&timeMin=${timeMin}`;
    const response = await fetch(url, { headers: { authorization: `Bearer ${token}` } }).catch(() => {
      throw new UserError("unavailable", "Google Calendar could not be reached.");
    });
    if (!response.ok) throw new UserError("unavailable", "Google Calendar refused the request.");
    const data = (await response.json()) as {
      items?: Array<{ summary?: string; start?: { dateTime?: string; date?: string } }>;
    };
    const items = data.items ?? [];
    if (!items.length) return "No upcoming events.";
    return items
      .map((item) => `${item.summary ?? "(untitled)"} — ${item.start?.dateTime ?? item.start?.date ?? "?"}`)
      .join("\n");
  }

  async sendGmail(to: string, subject: string, body: string): Promise<void> {
    if (!/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(to)) throw new UserError("invalid_params", "That address is not valid.");
    if (/[\r\n]/.test(subject)) throw new UserError("invalid_params", "The subject cannot have line breaks.");
    const token = await this.accessToken();
    // A proper MIME message: UTF-8 charset and an encoded subject, so non-ASCII text is not garbled.
    const message = await new MailComposer({ to, subject, text: body }).compile().build();
    const raw = message.toString("base64url");
    const response = await fetch(`${this.apiBase}/gmail/v1/users/me/messages/send`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ raw }),
    }).catch(() => {
      throw new UserError("unavailable", "Gmail could not be reached.");
    });
    if (!response.ok) throw new UserError("unavailable", "Gmail refused the message.");
  }

  disconnect(): void {
    for (const key of Object.values(KEYS)) this.secrets.delete(key);
  }

  private async tokenRequest(form: URLSearchParams): Promise<Required<Pick<TokenResponse, "access_token">> & TokenResponse> {
    const response = await fetch(this.tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form,
    }).catch(() => {
      throw new UserError("unavailable", "Google did not accept the sign-in.");
    });
    if (!response.ok) throw new UserError("unavailable", "Google did not accept the sign-in.");
    const data = (await response.json()) as TokenResponse;
    if (!data.access_token) throw new UserError("unavailable", "Google did not accept the sign-in.");
    return data as Required<Pick<TokenResponse, "access_token">> & TokenResponse;
  }

  private requireConfig(): void {
    if (!this.oauth) throw new UserError("unavailable", "Google is not configured on this server.");
  }
}
