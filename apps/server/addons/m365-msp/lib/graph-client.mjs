import { PluginError } from "./tenant-store.mjs";

const GRAPH_BASE = "https://graph.microsoft.com/v1.0";
const GRAPH_ORIGIN = "https://graph.microsoft.com";
const REQUEST_TIMEOUT_MS = 30_000;
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);

function resolveGraphUrl(path) {
  const raw = String(path || "");
  if (/^https?:\/\//i.test(raw)) {
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      throw new PluginError("INVALID_REQUEST", "Invalid Microsoft Graph URL.");
    }
    if (parsed.origin !== GRAPH_ORIGIN || parsed.username || parsed.password) {
      throw new PluginError("INVALID_REQUEST", "Refused non-Microsoft Graph URL.");
    }
    return parsed.toString();
  }
  return `${GRAPH_BASE}${raw.startsWith("/") ? raw : `/${raw}`}`;
}

export function mapGraphError(status, errorBody, tenantLabel) {
  const graphCode = errorBody?.error?.code || "";
  const graphMsg = String(errorBody?.error?.message || "");

  if (status === 401) {
    return new PluginError(
      "UNAUTHORIZED",
      `Authentication to ${tenantLabel} was rejected. Check that the Entra app secret has not expired and admin consent is granted.`,
    );
  }
  if (status === 403) {
    if (/password/i.test(graphMsg) || graphCode === "Authorization_RequestDenied") {
      return new PluginError(
        "FORBIDDEN",
        `Permission denied in ${tenantLabel}. Verify least-privilege Graph permissions are consented, and for password resets confirm the Write app holds Helpdesk Administrator or User Administrator in this tenant (higher-privileged admins cannot be reset by the bot).`,
      );
    }
    return new PluginError(
      "FORBIDDEN",
      `Permission denied in ${tenantLabel}. Confirm admin consent was granted for the required Graph permission.`,
    );
  }
  if (status === 404 || graphCode === "Request_ResourceNotFound") {
    return new PluginError(
      "NOT_FOUND",
      `The requested user, group, or license was not found in ${tenantLabel}.`,
    );
  }
  if (status === 409 || graphCode === "Request_BadRequest") {
    if (/userPrincipalName.*exists|already exists/i.test(graphMsg)) {
      return new PluginError(
        "CONFLICT",
        `That user principal name or membership already exists in ${tenantLabel}.`,
      );
    }
    if (/license/i.test(graphMsg)) {
      return new PluginError(
        "LICENSE_ERROR",
        `Microsoft 365 rejected the license change in ${tenantLabel} (for example, no available seats, missing usage location, or conflicting service plans).`,
      );
    }
    return new PluginError(
      "INVALID_REQUEST",
      `Microsoft 365 rejected the request in ${tenantLabel}. Verify the target user, domain, and parameters.`,
    );
  }
  if (status === 429) {
    return new PluginError(
      "THROTTLED",
      `Microsoft Graph is rate-limiting requests for ${tenantLabel}. Retry again in a moment.`,
    );
  }
  if (status >= 500) {
    return new PluginError(
      "UPSTREAM_ERROR",
      `Microsoft 365 returned a temporary service error (${status}) for ${tenantLabel}. Try again shortly.`,
    );
  }
  return new PluginError(
    "GRAPH_ERROR",
    `Microsoft 365 could not complete the request in ${tenantLabel} (HTTP ${status}).`,
  );
}

/**
 * Microsoft Graph v1.0 client with:
 * - Exponential backoff + jitter on 429/5xx (respecting Retry-After)
 * - Automatic @odata.nextLink pagination
 * - Plain-language error mapping
 */
export class GraphClient {
  constructor({ tokenProvider, fetchImpl = fetch, maxRetries = 4, baseDelayMs = 400, sleepImpl = null }) {
    this.tokenProvider = tokenProvider;
    this.fetch = fetchImpl;
    this.maxRetries = maxRetries;
    this.baseDelayMs = baseDelayMs;
    this.sleep = sleepImpl || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async request({ tenant, accessLevel = "read", method = "GET", path, body = undefined, extraHeaders = {} }) {
    const url = resolveGraphUrl(path);
    const tenantLabel = `${tenant.displayName} (${tenant.primaryDomain})`;
    const token = await this.tokenProvider.getAccessToken(tenant, accessLevel);

    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      let resp;
      try {
        resp = await this.fetch(url, {
          method,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
            ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
            ...extraHeaders,
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
      } catch {
        if (attempt < this.maxRetries) {
          await this.sleep(this.#backoffMs(attempt));
          continue;
        }
        throw new PluginError(
          "NETWORK_ERROR",
          `Could not reach Microsoft Graph for ${tenantLabel}. Check network connectivity and retry.`,
        );
      }

      if (RETRYABLE_STATUSES.has(resp.status) && attempt < this.maxRetries) {
        const retryAfterHeader = resp.headers?.get?.("retry-after");
        const retryAfterSec = retryAfterHeader ? Number(retryAfterHeader) : NaN;
        const delayMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0
          ? Math.min(retryAfterSec * 1000, 30_000)
          : this.#backoffMs(attempt);
        await this.sleep(delayMs);
        continue;
      }

      if (resp.status === 204) return null;
      const text = await resp.text();
      let parsed = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = null;
      }

      if (!resp.ok) {
        throw mapGraphError(resp.status, parsed, tenantLabel);
      }
      return parsed;
    }

    throw new PluginError("THROTTLED", `Microsoft Graph throttled requests for ${tenantLabel} after retries.`);
  }

  async paginate({ tenant, accessLevel = "read", path, maxItems = 500, extraHeaders = {} }) {
    const items = [];
    let nextUrl = path;
    let pages = 0;
    const maxPages = 25;

    while (nextUrl && items.length < maxItems && pages < maxPages) {
      const page = await this.request({
        tenant,
        accessLevel,
        method: "GET",
        path: nextUrl,
        extraHeaders,
      });
      pages += 1;
      if (Array.isArray(page?.value)) {
        items.push(...page.value);
      }
      nextUrl = typeof page?.["@odata.nextLink"] === "string" ? page["@odata.nextLink"] : null;
    }

    return {
      items: items.slice(0, maxItems),
      truncated: Boolean(nextUrl) || items.length > maxItems,
      pagesFetched: pages,
    };
  }

  #backoffMs(attempt) {
    const exp = this.baseDelayMs * 2 ** attempt;
    const jitter = Math.floor(Math.random() * Math.min(250, this.baseDelayMs));
    return Math.min(exp + jitter, 15_000);
  }
}
