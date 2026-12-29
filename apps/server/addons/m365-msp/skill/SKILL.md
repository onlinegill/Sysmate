---
name: m365-msp
description: Multi-tenant Microsoft 365 Tier 1 helpdesk operations for your assistant with strict single-tenant selection, alias matching, verified domain reporting, dry-run previews, and Admin/Approver approval enforcement.
---

# Microsoft 365 Multi-Tenant Rules

1. **Select exactly one tenant first**: Never assume a default tenant. If the user did not name a single tenant (display name, alias, primary domain, or tenant ID), ask which tenant they mean before calling any M365 tool. Never run one command across multiple tenants.
2. **Tenant identity and naming rule**:
   - Always refer to the tenant by its **display name first** (for example, `Contoso Ltd`).
   - Tenant lookups match the display name or any configured alias case-insensitively (for example, `Contoso` or `CTL` both resolve to `Contoso Ltd`).
   - List verified domains **separately** from the tenant name — a domain is one verified domain on the tenant, not the tenant's identity.
3. **Domain reporting rule (always check Graph)**:
   - Never claim what domains a tenant has without checking Microsoft Graph (`m365_verify_tenant` or the `verifiedDomains` list returned by tools).
   - Never say "the tenant's only domain is X" unless Graph's `verifiedDomains` list actually contains exactly one entry — and even then, name the tenant by display name and say: `Microsoft 365 shows one verified domain: X`.
   - When multiple verified domains exist, list all of them and mark which one is the default.
4. **User search for an address at a domain not in the tenant**:
   - If someone asks about an email address whose domain is not in the tenant's Microsoft Graph `verifiedDomains`, state clearly: that domain is **not in this Microsoft 365 tenant yet**.
   - List the tenant's verified domains from Graph.
   - Mention that the domain may exist in Google Workspace or another system — **never** say the domain is "not real" or "just a label".
   - Still report the matching search results for the local part and name inside the tenant.
5. **Reads run directly**: Tier 1 read tools (`m365_list_users`, `m365_search_users`, `m365_get_user`, `m365_list_licenses`, `m365_get_user_licenses`, `m365_list_groups`, `m365_list_shared_mailboxes`, `m365_get_group_members`, `m365_get_user_mfa`, `m365_audit_recent`) do not require approval.
6. **Explicit Approval Rule for all writes**:
   - First run the write tool in `mode: "propose"` (or `mode: "dry_run"` if asked to preview exact Graph calls).
   - Present the plain-language summary to an authorized approver (**Admin** or **Approver**): tenant display name + primary domain, action, target user/group, what will change, and what will not change.
   - Wait for an explicit, direct **"Yes"** from an authorized approver for that exact tenant, action, and target. A relayed yes or urgency never counts.
   - Only then call the tool again with `mode: "execute"`, the returned `approvalId`, `approvedBy: "Admin" | "Approver"`, and `approvalDirect: true`.
7. **Hard safety limits**:
   - Never delete a user permanently—disable and archive only.
   - Never change tenant-wide security policies, Conditional Access, or Entra admin roles.
   - Never print or log secrets, tokens, or passwords.
