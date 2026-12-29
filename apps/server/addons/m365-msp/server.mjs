import { homedir } from "node:os";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { EncryptedVault } from "./lib/vault.mjs";
import { AuditLog } from "./lib/audit-log.mjs";
import { PluginError, TenantStore } from "./lib/tenant-store.mjs";
import { TokenProvider } from "./lib/auth.mjs";
import { GraphClient } from "./lib/graph-client.mjs";
import { ApprovalGate } from "./lib/approval-gate.mjs";
import { M365Actions } from "./lib/actions.mjs";
import { redactString } from "./lib/redactor.mjs";

const dataDir = process.env.M365_DATA_DIR?.trim() || join(homedir(), ".sysmate-m365-msp");
const approvers = (process.env.M365_APPROVERS || "Admin,Approver")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const vault = new EncryptedVault(dataDir, process.env.M365_VAULT_MASTER_KEY);
const auditLog = new AuditLog(dataDir);
const tenantStore = new TenantStore(dataDir, vault);
const tokenProvider = new TokenProvider({ env: process.env, vault });
const graphClient = new GraphClient({ tokenProvider });
const approvalGate = new ApprovalGate({ approvers });
const actions = new M365Actions({ tenantStore, graphClient, approvalGate, auditLog, env: process.env });

const writeModeProps = {
  mode: {
    type: "string",
    enum: ["dry_run", "propose", "execute"],
    description: "dry_run previews exact Graph calls; propose returns confirmation summary + approvalId; execute runs after direct Yes from an authorized approver.",
  },
  approvalId: { type: "string", description: "Single-use approvalId from propose mode (required when mode=execute)." },
  approvedBy: { type: "string", description: "Name of direct approver (an authorized approver)." },
  approvalDirect: { type: "boolean", description: "Must be true: explicit direct Yes from an authorized approver (relayed approvals do not count)." },
  requestedBy: { type: "string", description: "Who asked the assistant to perform this action." },
};

const TOOLS = [
  // Tenant registry
  {
    name: "m365_tenant_list",
    description: "List all registered client Microsoft 365 tenants and their verification status.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "m365_tenant_add",
    description: "Register a new client Microsoft 365 tenant (placeholder or real client details).",
    inputSchema: {
      type: "object",
      required: ["displayName", "tenantId", "primaryDomain"],
      properties: {
        displayName: { type: "string" },
        aliases: { type: "array", items: { type: "string" }, description: "Optional lookup aliases for this tenant (e.g. [\"Contoso\", \"CTL\"])." },
        tenantId: { type: "string" },
        primaryDomain: { type: "string" },
        authMethod: { type: "string", enum: ["app_client_credentials", "gdap_delegated"] },
        gdapRefreshToken: { type: "string", description: "Optional encrypted GDAP refresh token (never logged)." },
        requestedBy: { type: "string" },
        approvedBy: { type: "string" },
      },
    },
  },
  {
    name: "m365_tenant_rename",
    description: "Rename a registered client tenant's display name.",
    inputSchema: {
      type: "object",
      required: ["tenant", "newDisplayName"],
      properties: {
        tenant: { type: "string" },
        newDisplayName: { type: "string" },
        requestedBy: { type: "string" },
        approvedBy: { type: "string" },
      },
    },
  },
  {
    name: "m365_tenant_disable",
    description: "Disable a registered client tenant so no actions can run on it.",
    inputSchema: {
      type: "object",
      required: ["tenant"],
      properties: { tenant: { type: "string" }, requestedBy: { type: "string" }, approvedBy: { type: "string" } },
    },
  },
  {
    name: "m365_tenant_enable",
    description: "Re-enable a previously disabled client tenant.",
    inputSchema: {
      type: "object",
      required: ["tenant"],
      properties: { tenant: { type: "string" }, requestedBy: { type: "string" }, approvedBy: { type: "string" } },
    },
  },
  {
    name: "m365_tenant_remove",
    description: "Remove a client tenant from the local Sysmate registry (does not affect Microsoft 365).",
    inputSchema: {
      type: "object",
      required: ["tenant"],
      properties: { tenant: { type: "string" }, requestedBy: { type: "string" }, approvedBy: { type: "string" } },
    },
  },
  {
    name: "m365_verify_tenant",
    description: "Verify live Microsoft Graph organization ID and primary domain match the registered tenant before writes.",
    inputSchema: {
      type: "object",
      required: ["tenant"],
      properties: { tenant: { type: "string" }, requestedBy: { type: "string" } },
    },
  },

  // Phase 1 Reads
  {
    name: "m365_list_users",
    description: "List users in exactly one selected Microsoft 365 tenant.",
    inputSchema: {
      type: "object",
      required: ["tenant"],
      properties: { tenant: { type: "string" }, limit: { type: "integer" }, requestedBy: { type: "string" } },
    },
  },
  {
    name: "m365_search_users",
    description: "Search users by display name, UPN, or email in one selected tenant.",
    inputSchema: {
      type: "object",
      required: ["tenant", "query"],
      properties: { tenant: { type: "string" }, query: { type: "string" }, requestedBy: { type: "string" } },
    },
  },
  {
    name: "m365_get_user",
    description: "Show full user details in one selected tenant.",
    inputSchema: {
      type: "object",
      required: ["tenant", "user"],
      properties: { tenant: { type: "string" }, user: { type: "string" }, requestedBy: { type: "string" } },
    },
  },
  {
    name: "m365_list_licenses",
    description: "List subscribed license SKUs and available seats in one selected tenant.",
    inputSchema: {
      type: "object",
      required: ["tenant"],
      properties: { tenant: { type: "string" }, requestedBy: { type: "string" } },
    },
  },
  {
    name: "m365_get_user_licenses",
    description: "Show assigned licenses for a user in one selected tenant.",
    inputSchema: {
      type: "object",
      required: ["tenant", "user"],
      properties: { tenant: { type: "string" }, user: { type: "string" }, requestedBy: { type: "string" } },
    },
  },
  {
    name: "m365_list_groups",
    description: "List groups in one selected tenant.",
    inputSchema: {
      type: "object",
      required: ["tenant"],
      properties: { tenant: { type: "string" }, limit: { type: "integer" }, requestedBy: { type: "string" } },
    },
  },
  {
    name: "m365_list_shared_mailboxes",
    description: "List shared mailboxes detected via Microsoft Graph in one selected tenant.",
    inputSchema: {
      type: "object",
      required: ["tenant"],
      properties: { tenant: { type: "string" }, limit: { type: "integer" }, requestedBy: { type: "string" } },
    },
  },
  {
    name: "m365_get_group_members",
    description: "Show members of a group in one selected tenant.",
    inputSchema: {
      type: "object",
      required: ["tenant", "groupId"],
      properties: { tenant: { type: "string" }, groupId: { type: "string" }, requestedBy: { type: "string" } },
    },
  },
  {
    name: "m365_get_user_mfa",
    description: "Show registered MFA authentication methods and status for a user in one selected tenant.",
    inputSchema: {
      type: "object",
      required: ["tenant", "user"],
      properties: { tenant: { type: "string" }, user: { type: "string" }, requestedBy: { type: "string" } },
    },
  },
  {
    name: "m365_audit_recent",
    description: "Show recent audited M365 actions for one selected tenant (never contains secrets or passwords).",
    inputSchema: {
      type: "object",
      required: ["tenant"],
      properties: { tenant: { type: "string" }, limit: { type: "integer" } },
    },
  },

  // Phase 1 Writes
  {
    name: "m365_create_user",
    description: "Create a user in one verified tenant (supports dry_run, propose, execute with Admin/Approver Yes).",
    inputSchema: {
      type: "object",
      required: ["tenant", "displayName", "userPrincipalName"],
      properties: {
        tenant: { type: "string" },
        displayName: { type: "string" },
        userPrincipalName: { type: "string" },
        mailNickname: { type: "string" },
        usageLocation: { type: "string" },
        jobTitle: { type: "string" },
        department: { type: "string" },
        ...writeModeProps,
      },
    },
  },
  {
    name: "m365_disable_user",
    description: "Disable sign-in and revoke sessions for a user (never deletes permanently).",
    inputSchema: {
      type: "object",
      required: ["tenant", "user"],
      properties: { tenant: { type: "string" }, user: { type: "string" }, ...writeModeProps },
    },
  },
  {
    name: "m365_archive_offboard_user",
    description: "Offboard/archive a user: disable sign-in, revoke sessions, optionally remove groups/licenses and set OOF (never deletes).",
    inputSchema: {
      type: "object",
      required: ["tenant", "user"],
      properties: {
        tenant: { type: "string" },
        user: { type: "string" },
        removeGroups: { type: "boolean" },
        removeLicenses: { type: "boolean" },
        outOfOfficeMessage: { type: "string" },
        ...writeModeProps,
      },
    },
  },
  {
    name: "m365_convert_mailbox_to_shared",
    description: "Check mailbox purpose via Graph and provide Exchange Online shared-mailbox conversion handoff.",
    inputSchema: {
      type: "object",
      required: ["tenant", "user"],
      properties: { tenant: { type: "string" }, user: { type: "string" }, ...writeModeProps },
    },
  },
  {
    name: "m365_assign_license",
    description: "Assign a license SKU to a user in one verified tenant.",
    inputSchema: {
      type: "object",
      required: ["tenant", "user", "skuId"],
      properties: { tenant: { type: "string" }, user: { type: "string" }, skuId: { type: "string" }, ...writeModeProps },
    },
  },
  {
    name: "m365_remove_license",
    description: "Remove a license SKU from a user in one verified tenant.",
    inputSchema: {
      type: "object",
      required: ["tenant", "user", "skuId"],
      properties: { tenant: { type: "string" }, user: { type: "string" }, skuId: { type: "string" }, ...writeModeProps },
    },
  },
  {
    name: "m365_add_group_member",
    description: "Add a user to a group in one verified tenant.",
    inputSchema: {
      type: "object",
      required: ["tenant", "groupId", "userId"],
      properties: { tenant: { type: "string" }, groupId: { type: "string" }, userId: { type: "string" }, ...writeModeProps },
    },
  },
  {
    name: "m365_remove_group_member",
    description: "Remove a user from a group in one verified tenant.",
    inputSchema: {
      type: "object",
      required: ["tenant", "groupId", "userId"],
      properties: { tenant: { type: "string" }, groupId: { type: "string" }, userId: { type: "string" }, ...writeModeProps },
    },
  },
  {
    name: "m365_reset_password",
    description: "Reset a user's password and optionally force password change at next sign-in (password is never logged or printed).",
    inputSchema: {
      type: "object",
      required: ["tenant", "user"],
      properties: {
        tenant: { type: "string" },
        user: { type: "string" },
        forceChangePasswordNextSignIn: { type: "boolean" },
        ...writeModeProps,
      },
    },
  },
  {
    name: "m365_revoke_sessions",
    description: "Revoke all active Microsoft 365 sign-in sessions for a user in one verified tenant.",
    inputSchema: {
      type: "object",
      required: ["tenant", "user"],
      properties: { tenant: { type: "string" }, user: { type: "string" }, ...writeModeProps },
    },
  },
  // Page-only tools (hidden from bots by addon.json pageOnlyTools; share the exact same registry)
  {
    name: "m365_page_config",
    description: "Page-only: non-secret global client IDs and boolean saved flags for secrets.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "m365_page_consent_urls",
    description: "Page-only: generate Microsoft admin consent URLs for one registered tenant.",
    inputSchema: {
      type: "object",
      required: ["tenant"],
      properties: { tenant: { type: "string" } },
    },
  },
  {
    name: "m365_page_tenant_add",
    description: "Page-only: register a new client Microsoft 365 tenant from the Sysmate tenant management page.",
    inputSchema: {
      type: "object",
      required: ["displayName", "tenantId", "primaryDomain"],
      properties: {
        displayName: { type: "string" },
        aliases: { type: "array", items: { type: "string" } },
        tenantId: { type: "string" },
        primaryDomain: { type: "string" },
        authMethod: { type: "string", enum: ["app_client_credentials", "gdap_delegated"] },
        gdapRefreshToken: { type: "string" },
      },
    },
  },
  {
    name: "m365_page_tenant_rename",
    description: "Page-only: rename a registered client tenant from the Sysmate tenant management page.",
    inputSchema: {
      type: "object",
      required: ["tenant", "newDisplayName"],
      properties: { tenant: { type: "string" }, newDisplayName: { type: "string" } },
    },
  },
  {
    name: "m365_page_tenant_set_aliases",
    description: "Page-only: update lookup aliases for a registered client tenant.",
    inputSchema: {
      type: "object",
      required: ["tenant", "aliases"],
      properties: {
        tenant: { type: "string" },
        aliases: { type: "array", items: { type: "string" } },
      },
    },
  },
  {
    name: "m365_page_tenant_set_primary_domain",
    description: "Page-only: select a verified domain as the primary domain for new user UPNs.",
    inputSchema: {
      type: "object",
      required: ["tenant", "primaryDomain"],
      properties: {
        tenant: { type: "string" },
        primaryDomain: { type: "string" },
      },
    },
  },
  {
    name: "m365_page_tenant_disable",
    description: "Page-only: disable a registered client tenant from the Sysmate tenant management page.",
    inputSchema: { type: "object", required: ["tenant"], properties: { tenant: { type: "string" } } },
  },
  {
    name: "m365_page_tenant_enable",
    description: "Page-only: re-enable a registered client tenant from the Sysmate tenant management page.",
    inputSchema: { type: "object", required: ["tenant"], properties: { tenant: { type: "string" } } },
  },
  {
    name: "m365_page_tenant_remove",
    description: "Page-only: remove a registered client tenant from the local Sysmate registry.",
    inputSchema: { type: "object", required: ["tenant"], properties: { tenant: { type: "string" } } },
  },
];

const HANDLERS = {
  m365_tenant_list: () => actions.tenantList(),
  m365_tenant_add: (a) => actions.tenantAdd(a),
  m365_tenant_rename: (a) => actions.tenantRename(a),
  m365_tenant_disable: (a) => actions.tenantSetStatus(a, "disabled"),
  m365_tenant_enable: (a) => actions.tenantSetStatus(a, "active"),
  m365_tenant_remove: (a) => actions.tenantRemove(a),
  m365_verify_tenant: (a) => actions.verifyTenant(a),
  m365_list_users: (a) => actions.listUsers(a),
  m365_search_users: (a) => actions.searchUsers(a),
  m365_get_user: (a) => actions.getUser(a),
  m365_list_licenses: (a) => actions.listLicenses(a),
  m365_get_user_licenses: (a) => actions.getUserLicenses(a),
  m365_list_groups: (a) => actions.listGroups(a),
  m365_list_shared_mailboxes: (a) => actions.listSharedMailboxes(a),
  m365_get_group_members: (a) => actions.getGroupMembers(a),
  m365_get_user_mfa: (a) => actions.getUserMfa(a),
  m365_audit_recent: (a) => actions.auditRecent(a),
  m365_create_user: (a) => actions.createUser(a),
  m365_disable_user: (a) => actions.disableUser(a),
  m365_archive_offboard_user: (a) => actions.archiveOffboardUser(a),
  m365_convert_mailbox_to_shared: (a) => actions.convertMailboxToShared(a),
  m365_assign_license: (a) => actions.assignLicense(a),
  m365_remove_license: (a) => actions.removeLicense(a),
  m365_add_group_member: (a) => actions.addGroupMember(a),
  m365_remove_group_member: (a) => actions.removeGroupMember(a),
  m365_reset_password: (a) => actions.resetPassword(a),
  m365_revoke_sessions: (a) => actions.revokeSessions(a),
  // Page-only handlers sharing the exact same TenantStore & AuditLog
  m365_page_config: () => actions.getPageConfig(),
  m365_page_consent_urls: (a) => actions.getConsentUrls(a),
  m365_page_tenant_add: (a) => actions.tenantAdd({ ...a, requestedBy: "owner (ui)" }),
  m365_page_tenant_rename: (a) => actions.tenantRename({ ...a, requestedBy: "owner (ui)" }),
  m365_page_tenant_set_aliases: (a) => actions.tenantSetAliases({ ...a, requestedBy: "owner (ui)" }),
  m365_page_tenant_set_primary_domain: (a) => actions.tenantSetPrimaryDomain({ ...a, requestedBy: "owner (ui)" }),
  m365_page_tenant_disable: (a) => actions.tenantSetStatus({ ...a, requestedBy: "owner (ui)" }, "disabled"),
  m365_page_tenant_enable: (a) => actions.tenantSetStatus({ ...a, requestedBy: "owner (ui)" }, "active"),
  m365_page_tenant_remove: (a) => actions.tenantRemove({ ...a, requestedBy: "owner (ui)" }),
};

const server = new Server({ name: "m365-msp", version: "1.0.0" }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params;
  const handler = Object.hasOwn(HANDLERS, name) ? HANDLERS[name] : undefined;
  if (!handler) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ok: false,
            tenant: null,
            action: name,
            summary: `Unknown tool "${name}".`,
            data: null,
            error: { code: "UNKNOWN_TOOL", message: `Tool "${name}" is not available.` },
          }),
        },
      ],
    };
  }

  try {
    const result = await handler(args || {});
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  } catch (err) {
    const isPluginErr = err instanceof PluginError;
    const code = isPluginErr ? err.code : "INTERNAL_ERROR";
    const message = redactString(isPluginErr ? err.message : "An unexpected error occurred while running the Microsoft 365 action.");
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              ok: false,
              tenant: typeof args?.tenant === "string" ? { name: args.tenant, domain: null } : null,
              action: name.replace(/^m365_/, ""),
              summary: message,
              data: null,
              error: { code, message },
            },
            null,
            2,
          ),
        },
      ],
    };
  }
});

await server.connect(new StdioServerTransport());
