import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { redactString, redactValue } from "./redactor.mjs";

/**
 * Append-only, secret-redacted JSONL audit log.
 * Records: who asked, who approved, tenant, action, target, result, timestamp.
 */
export class AuditLog {
  constructor(dataDir) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.filePath = join(dataDir, "audit.jsonl");
  }

  record(entry) {
    const clean = {
      timestamp: new Date().toISOString(),
      requestedBy: redactString(String(entry.requestedBy || "unknown")),
      approvedBy: entry.approvedBy ? redactString(String(entry.approvedBy)) : null,
      tenantName: entry.tenantName ? String(entry.tenantName) : null,
      tenantId: entry.tenantId ? String(entry.tenantId) : null,
      primaryDomain: entry.primaryDomain ? String(entry.primaryDomain) : null,
      action: String(entry.action || "unknown"),
      mode: String(entry.mode || "read"),
      target: entry.target ? redactString(String(entry.target)) : null,
      result: String(entry.result || "unknown"),
      summary: redactString(String(entry.summary || "")),
      ...(entry.details ? { details: redactValue(entry.details) } : {}),
    };
    const existed = existsSync(this.filePath);
    appendFileSync(this.filePath, `${JSON.stringify(clean)}\n`, { mode: 0o600 });
    if (!existed) chmodSync(this.filePath, 0o600);
    return clean;
  }

  recentForTenant(tenantId, limit = 25) {
    if (!existsSync(this.filePath)) return [];
    const safeLimit = Math.max(1, Math.min(100, Number(limit) || 25));
    const lines = readFileSync(this.filePath, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0);
    const matched = [];
    for (let i = lines.length - 1; i >= 0 && matched.length < safeLimit; i -= 1) {
      try {
        const parsed = JSON.parse(lines[i]);
        if (parsed.tenantId === tenantId) matched.push(parsed);
      } catch {
        // Ignore malformed lines without breaking audit reads.
      }
    }
    return matched;
  }
}
