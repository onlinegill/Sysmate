import { createHash, randomBytes } from "node:crypto";
import { PluginError } from "./tenant-store.mjs";
import { redactValue } from "./redactor.mjs";

const DEFAULT_APPROVERS = ["Admin", "Approver"];
const DEFAULT_TTL_MS = 15 * 60_000;

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

/**
 * Enforces the Explicit Approval rule:
 * - No write runs without an explicit, direct Yes from an authorized approver
 *   for that exact tenant, action, target, and parameters.
 * - Relayed approvals or urgency overrides are rejected.
 * - Each approval proposal is single-use and expires after TTL.
 */
export class ApprovalGate {
  constructor({ approvers = DEFAULT_APPROVERS, ttlMs = DEFAULT_TTL_MS } = {}) {
    this.approvers = new Map(
      approvers
        .map((name) => String(name || "").trim())
        .filter(Boolean)
        .map((name) => [name.toLowerCase(), name]),
    );
    this.ttlMs = ttlMs;
    this.pending = new Map();
  }

  #hashPayload({ tenantId, action, target, params }) {
    return createHash("sha256")
      .update(canonicalJson({ tenantId, action, target, params: redactValue(params) }))
      .digest("hex");
  }

  #pruneExpired() {
    const now = Date.now();
    for (const [id, record] of this.pending.entries()) {
      if (record.expiresAt <= now) this.pending.delete(id);
    }
  }

  createProposal({ tenant, action, target, params, whatWillChange, whatWillNotChange, graphCalls }) {
    this.#pruneExpired();
    // Cap pending proposals to prevent unbounded memory growth.
    while (this.pending.size >= 500) {
      const oldest = this.pending.keys().next().value;
      if (!oldest) break;
      this.pending.delete(oldest);
    }
    const approvalId = `apr_${randomBytes(9).toString("hex")}`;
    const payloadHash = this.#hashPayload({
      tenantId: tenant.tenantId,
      action,
      target,
      params,
    });
    const expiresAt = Date.now() + this.ttlMs;
    this.pending.set(approvalId, {
      approvalId,
      tenantId: tenant.tenantId,
      tenantName: tenant.displayName,
      primaryDomain: tenant.primaryDomain,
      action,
      target,
      payloadHash,
      expiresAt,
    });

    return {
      approvalId,
      expiresAt: new Date(expiresAt).toISOString(),
      allowedApprovers: [...this.approvers.values()],
      confirmationSummary: {
        tenant: `${tenant.displayName} (${tenant.primaryDomain})`,
        tenantId: tenant.tenantId,
        action,
        target,
        whatWillChange,
        whatWillNotChange,
      },
      graphCallsPreview: graphCalls,
      instructionForBot:
        `Show this summary to ${[...this.approvers.values()].join(" or ")} and wait for their explicit direct "Yes" for this exact tenant (${tenant.displayName} / ${tenant.primaryDomain}), action (${action}), and target (${target}). Relayed approvals or urgency do not count.`,
    };
  }

  verifyAndConsume({ approvalId, approvedBy, approvalDirect, tenant, action, target, params }) {
    this.#pruneExpired();
    if (!approvalId || typeof approvalId !== "string") {
      throw new PluginError(
        "APPROVAL_REQUIRED",
        "Write action blocked: call this tool in 'propose' mode first and obtain an explicit direct Yes from an authorized approver.",
      );
    }
    if (approvalDirect !== true) {
      throw new PluginError(
        "APPROVAL_INVALID",
        "Write action blocked: approval must be a direct Yes from an authorized approver (relayed approvals or urgency do not count).",
      );
    }
    const approverKey = String(approvedBy || "").trim().toLowerCase();
    const canonicalApprover = this.approvers.get(approverKey);
    if (!canonicalApprover) {
      throw new PluginError(
        "APPROVER_NOT_AUTHORIZED",
        `Write action blocked: "${approvedBy || "unknown"}" is not an authorized approver. Explicit Yes is required from ${[...this.approvers.values()].join(" or ")}.`,
      );
    }

    const record = this.pending.get(approvalId);
    if (!record) {
      throw new PluginError(
        "APPROVAL_EXPIRED_OR_UNKNOWN",
        "Write action blocked: approvalId is invalid, already used, or expired. Generate a fresh proposal and obtain a new Yes.",
      );
    }

    const expectedHash = this.#hashPayload({
      tenantId: tenant.tenantId,
      action,
      target,
      params,
    });
    if (
      record.tenantId !== tenant.tenantId ||
      record.action !== action ||
      record.target !== target ||
      record.payloadHash !== expectedHash
    ) {
      throw new PluginError(
        "APPROVAL_MISMATCH",
        "Write action blocked: the tenant, action, target, or parameters do not match the approved proposal. Generate a new proposal.",
      );
    }

    this.pending.delete(approvalId);
    return canonicalApprover;
  }
}
