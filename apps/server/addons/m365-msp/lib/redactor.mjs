const SENSITIVE_KEY_RE =
  /(password|secret|token|authorization|cookie|credential|client_secret|refresh_token|access_token|temporarypassword|newpassword|vault_key|master_key)/i;

const BEARER_RE = /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;

export function redactString(input) {
  if (typeof input !== "string") return input;
  return input
    .replace(BEARER_RE, "Bearer [REDACTED]")
    .replace(JWT_RE, "[REDACTED_JWT]");
}

export function redactValue(value, depth = 0) {
  if (depth > 8 || value === null || value === undefined) return value;
  if (typeof value === "string") return redactString(value);
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => redactValue(item, depth + 1));

  const out = {};
  for (const [key, val] of Object.entries(value)) {
    if (SENSITIVE_KEY_RE.test(key) && typeof val !== "boolean") {
      out[key] = "[REDACTED]";
    } else {
      out[key] = redactValue(val, depth + 1);
    }
  }
  return out;
}
