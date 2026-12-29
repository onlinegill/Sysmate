import { PluginError } from "./tenant-store.mjs";

const TOKEN_BUFFER_MS = 120_000;

/**
 * Acquires Microsoft Graph OAuth2 access tokens for either:
 *   1. app_client_credentials (multi-tenant Entra app with per-tenant admin consent)
 *      - Strictly separates Read App credentials vs. Write App credentials.
 *   2. gdap_delegated (partner-tenant app + encrypted per-tenant refresh token)
 *
 * Tokens are cached in memory only and never written to disk or logs.
 */
export class TokenProvider {
  constructor({ env = process.env, vault, fetchImpl = fetch }) {
    this.env = env;
    this.vault = vault;
    this.fetch = fetchImpl;
    this.cache = new Map();
  }

  #resolveAppCreds(accessLevel) {
    if (accessLevel === "write") {
      const clientId = this.env.M365_WRITE_CLIENT_ID?.trim();
      const clientSecret = this.env.M365_WRITE_CLIENT_SECRET?.trim();
      if (clientId && clientSecret) return { clientId, clientSecret };
      throw new PluginError(
        "AUTH_NOT_CONFIGURED",
        "Write Entra app credentials (M365_WRITE_CLIENT_ID / M365_WRITE_CLIENT_SECRET) are not configured in Sysmate Add-on settings.",
      );
    }

    const readClientId = this.env.M365_READ_CLIENT_ID?.trim();
    const readClientSecret = this.env.M365_READ_CLIENT_SECRET?.trim();
    if (readClientId && readClientSecret) {
      return { clientId: readClientId, clientSecret: readClientSecret };
    }

    throw new PluginError(
      "AUTH_NOT_CONFIGURED",
      "Read-Only Entra app credentials (M365_READ_CLIENT_ID / M365_READ_CLIENT_SECRET) are not configured in Sysmate Add-on settings.",
    );
  }

  async getAccessToken(tenant, accessLevel = "read") {
    const level = accessLevel === "write" ? "write" : "read";
    const cacheKey = `${tenant.tenantId}:${tenant.authMethod}:${level}`;
    const cached = this.cache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now() + TOKEN_BUFFER_MS) {
      return cached.accessToken;
    }

    if (tenant.authMethod === "gdap_delegated") {
      return this.#acquireGdapToken(tenant, cacheKey);
    }
    return this.#acquireClientCredentialsToken(tenant, level, cacheKey);
  }

  async #acquireClientCredentialsToken(tenant, level, cacheKey) {
    const { clientId, clientSecret } = this.#resolveAppCreds(level);
    const tokenUrl = `https://login.microsoftonline.com/${encodeURIComponent(tenant.tenantId)}/oauth2/v2.0/token`;
    const body = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: clientId,
      client_secret: clientSecret,
      scope: "https://graph.microsoft.com/.default",
    });

    const resp = await this.fetch(tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      signal: AbortSignal.timeout(20_000),
    });

    const json = await resp.json().catch(() => ({}));
    if (!resp.ok || !json.access_token) {
      const code = json.error || `HTTP_${resp.status}`;
      const hint =
        code === "unauthorized_client" || code === "invalid_grant"
          ? `Admin consent may be missing for the ${level} app in ${tenant.displayName} (${tenant.primaryDomain}).`
          : `Could not authenticate to ${tenant.displayName} (${tenant.primaryDomain}) (${code}). Check Entra app credentials and admin consent.`;
      throw new PluginError("AUTH_FAILED", hint);
    }

    const expiresInMs = Math.max(60, Number(json.expires_in) || 3599) * 1000;
    this.cache.set(cacheKey, {
      accessToken: json.access_token,
      expiresAt: Date.now() + expiresInMs,
    });
    return json.access_token;
  }

  async #acquireGdapToken(tenant, cacheKey) {
    const clientId = this.env.M365_GDAP_CLIENT_ID?.trim();
    const clientSecret = this.env.M365_GDAP_CLIENT_SECRET?.trim();
    const refreshToken = this.vault.get(`gdap.refresh.${tenant.tenantId}`);
    if (!clientId || !clientSecret || !refreshToken) {
      throw new PluginError(
        "AUTH_NOT_CONFIGURED",
        `GDAP delegated credentials or per-tenant refresh token are missing for ${tenant.displayName} (${tenant.primaryDomain}).`,
      );
    }

    const tokenUrl = `https://login.microsoftonline.com/${encodeURIComponent(tenant.tenantId)}/oauth2/v2.0/token`;
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      scope: "https://graph.microsoft.com/.default offline_access",
    });

    const resp = await this.fetch(tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      signal: AbortSignal.timeout(20_000),
    });

    const json = await resp.json().catch(() => ({}));
    if (!resp.ok || !json.access_token) {
      throw new PluginError(
        "AUTH_FAILED",
        `GDAP delegated token refresh failed for ${tenant.displayName} (${tenant.primaryDomain}). Verify the GDAP relationship is active and re-authorize the delegated refresh token.`,
      );
    }

    if (typeof json.refresh_token === "string" && json.refresh_token.trim()) {
      this.vault.set(`gdap.refresh.${tenant.tenantId}`, json.refresh_token.trim());
    }

    const expiresInMs = Math.max(60, Number(json.expires_in) || 3599) * 1000;
    this.cache.set(cacheKey, {
      accessToken: json.access_token,
      expiresAt: Date.now() + expiresInMs,
    });
    return json.access_token;
  }

  clearCache() {
    this.cache.clear();
  }
}
