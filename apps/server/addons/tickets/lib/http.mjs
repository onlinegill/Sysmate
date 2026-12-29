// Clean-room HTTP helper for Sysmate's universal Tickets add-on (Apache-2.0).

const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_RETRIES = 2;

export function normalizeBaseUrl(raw) {
  let url;
  try {
    url = new URL((raw ?? "").trim());
  } catch {
    throw new Error(`Invalid TICKETS_BASE_URL: ${raw || "(empty)"}`);
  }
  if (url.protocol !== "https:") {
    throw new Error(`Refusing non-HTTPS URL (${url.protocol}). Use https://.`);
  }
  if (url.username || url.password) {
    throw new Error("TICKETS_BASE_URL must not embed credentials.");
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
        headers: { Accept: "application/json", ...headers },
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
        const safe = text.replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [redacted]").slice(0, 300);
        throw new Error(`HTTP ${res.status} from ${new URL(url).origin}: ${safe || res.statusText}`);
      }
      if (!text) return null;
      try { return JSON.parse(text); } catch { return { text: text.slice(0, 10_000) }; }
    } finally {
      clearTimeout(timer);
    }
  }
}

export function basicAuth(user, pass) {
  return `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;
}

export function normalizeTicket(partial) {
  return {
    id: String(partial.id ?? ""),
    number: String(partial.number ?? partial.id ?? ""),
    title: String(partial.title ?? "(Untitled ticket)"),
    status: String(partial.status ?? "unknown"),
    priority: String(partial.priority ?? ""),
    customer: String(partial.customer ?? ""),
    contact: String(partial.contact ?? ""),
    email: String(partial.email ?? ""),
    updatedAt: partial.updatedAt ? String(partial.updatedAt) : "",
    url: partial.url ? String(partial.url) : "",
  };
}
