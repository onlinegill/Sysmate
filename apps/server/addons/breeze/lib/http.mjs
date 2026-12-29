// Clean-room read-only HTTP helper for Sysmate integration add-ons (Apache-2.0).
// Enforces HTTPS (unless explicitly allowed for localhost), blocks credential-leaking
// redirects, applies timeouts, and honors HTTP 429 Retry-After backoff.

const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_RETRIES = 2;

export function requireEnv(env, name, hint) {
  const val = (env[name] ?? "").trim();
  if (!val) {
    throw new Error(`Missing required setting ${name}.${hint ? " " + hint : ""}`);
  }
  return val;
}

export function normalizeBaseUrl(raw, { allowHttpLocal = false } = {}) {
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error(`Invalid base URL: ${raw}`);
  }
  const isLocal = url.hostname === "127.0.0.1" || url.hostname === "localhost";
  if (url.protocol !== "https:" && !(allowHttpLocal && isLocal && url.protocol === "http:")) {
    throw new Error(`Refusing non-HTTPS URL (${url.protocol}). Use https://.`);
  }
  if (url.username || url.password) {
    throw new Error("Base URL must not embed credentials.");
  }
  return url.origin + url.pathname.replace(/\/+$/, "");
}

export function withQuery(path, params = {}) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") q.set(k, String(v));
  }
  const qs = q.toString();
  return qs ? `${path}${path.includes("?") ? "&" : "?"}${qs}` : path;
}

export async function safeFetchJson(url, { method = "GET", headers = {}, body, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = fetch } = {}) {
  let attempt = 0;
  while (true) {
    attempt += 1;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, {
        method,
        headers: {
          Accept: "application/json",
          ...headers,
        },
        body,
        redirect: "manual",
        signal: controller.signal,
      });

      if (res.status >= 300 && res.status < 400) {
        throw new Error(`Refusing redirect (${res.status}) from ${new URL(url).origin} to protect credentials.`);
      }

      if (res.status === 429 && attempt <= MAX_RETRIES) {
        const retryAfter = Number(res.headers.get("retry-after"));
        const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 10_000) : 1000 * attempt;
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }

      const text = await res.text();
      if (!res.ok) {
        const preview = text.replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [redacted]").slice(0, 300);
        throw new Error(`HTTP ${res.status} from ${new URL(url).origin}: ${preview || res.statusText}`);
      }
      if (!text) return null;
      try {
        return JSON.parse(text);
      } catch {
        return { text: text.slice(0, 10_000) };
      }
    } finally {
      clearTimeout(timer);
    }
  }
}

export function createTokenCache(fetcher) {
  let cached = null;
  let expiresAt = 0;
  return async function getToken(forceRefresh = false) {
    if (!forceRefresh && cached && Date.now() < expiresAt - 30_000) {
      return cached;
    }
    const { token, expiresInSeconds = 300 } = await fetcher();
    if (!token) throw new Error("OAuth token endpoint returned no access_token.");
    cached = token;
    expiresAt = Date.now() + expiresInSeconds * 1000;
    return cached;
  };
}

export function jsonText(data) {
  return JSON.stringify(data, null, 2);
}

export function ok(data) {
  return { content: [{ type: "text", text: typeof data === "string" ? data : jsonText(data) }] };
}

export function fail(err) {
  const message = err instanceof Error ? err.message : String(err);
  return { content: [{ type: "text", text: message }], isError: true };
}
