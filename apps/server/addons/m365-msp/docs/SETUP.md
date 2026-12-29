# Microsoft 365 Multi-Tenant Sysmate Add-on — Setup Guide

All examples below use placeholder values (`contoso.com`, `fabrikam.com`, placeholder GUIDs). Never commit real client names, domains, tenant IDs, or secrets into code or docs.

## 1. Entra App Registrations (Multi-Tenant, Read/Write Separation)

Create **two** multi-tenant app registrations in your MSP home Entra tenant (Microsoft Entra admin center -> **Identity** -> **Applications** -> **App registrations** -> **New registration**):

1. **`Sysmate-M365-Read`** (Read-Only)
   - **Supported account types**: *Accounts in any organizational directory (Any Microsoft Entra ID tenant - Multitenant)*
   - **Redirect URI**: Leave blank (or use your standard admin-consent redirect URI).
   - **API permissions -> Microsoft Graph -> Application permissions**:
     - `Organization.Read.All`
     - `User.Read.All`
     - `Group.Read.All`
     - `UserAuthenticationMethod.Read.All`
     - `MailboxSettings.Read`
   - **Certificates & secrets**: Create a client secret and save its value securely for Sysmate's encrypted Add-on settings.

2. **`Sysmate-M365-Write`** (Least-Privilege Phase 1 Writes)
   - **Supported account types**: *Accounts in any organizational directory (Any Microsoft Entra ID tenant - Multitenant)*
   - **API permissions -> Microsoft Graph -> Application permissions**:
     - `User.ReadWrite.All`
     - `GroupMember.ReadWrite.All`
     - `MailboxSettings.ReadWrite` *(optional, only if setting Out-of-Office replies during offboarding)*
   - **Explicitly excluded (do NOT grant)**: `Directory.ReadWrite.All`, `RoleManagement.ReadWrite.Directory`, `Policy.ReadWrite.ConditionalAccess`, `Application.ReadWrite.All`, `Mail.Read`, `Mail.ReadWrite`, `User.DeleteRestore.All`.
   - **Certificates & secrets**: Create a client secret and save its value securely.

## 2. Per-Tenant Admin Consent (Client Credentials Flow)

For each client tenant (example: `Contoso Ltd`, tenant ID `11111111-1111-1111-1111-111111111111`, domain `contoso.com`), have a Global Administrator in the client tenant approve admin consent for **both** apps using Microsoft's standard admin consent endpoint (generated automatically in the **M365 Tenants** UI under **Admin consent helper**):

```text
Host: login.microsoftonline.com
Path (Read-Only App): /11111111-1111-1111-1111-111111111111/adminconsent?client_id=00000000-0000-0000-0000-000000000001
Path (Write App):     /11111111-1111-1111-1111-111111111111/adminconsent?client_id=00000000-0000-0000-0000-000000000002
```

### Required Entra Role for Password Resets
Microsoft Graph blocks app-only password resets (`PATCH /v1.0/users/{id}` with `passwordProfile`) unless the Write App's Enterprise Application (Service Principal) inside the client tenant holds **Helpdesk Administrator** or **User Administrator**:
1. In the client tenant's Entra admin center, go to **Roles and admins**.
2. Open **Helpdesk Administrator** (preferred least privilege) or **User Administrator**.
3. Click **Add assignments** and select the `Sysmate-M365-Write` service principal.
4. Microsoft Entra still prevents the app from resetting passwords for higher-privileged admin accounts.

## 3. GDAP Delegated Access Notes (Optional Auth Method B)

Where a client is onboarded via Microsoft Partner Center **GDAP** instead of per-tenant app consent:
1. Create a GDAP relationship with the customer requesting least-privilege roles only:
   - **Helpdesk Administrator** (or **User Administrator**)
   - **License Administrator**
   - **Directory Readers**
2. Map the GDAP relationship to a dedicated partner security group containing your delegated automation account.
3. Register a partner-tenant app (`M365_GDAP_CLIENT_ID` / `M365_GDAP_CLIENT_SECRET`) with the equivalent **Delegated** Microsoft Graph permissions (`Organization.Read.All`, `User.Read.All`, `Group.Read.All`, `UserAuthenticationMethod.Read.All`, `User.ReadWrite.All`, `GroupMember.ReadWrite.All`, `offline_access`).
4. When registering the tenant in Sysmate (via the **Add tenant** form in the **M365 Tenants** UI or `m365_tenant_add`), set auth method to `gdap_delegated` and supply the GDAP refresh token once. The plugin encrypts it immediately with AES-256-GCM in `secrets.enc` (`0600`) and rotates it automatically when Microsoft issues a new refresh token.

## 4. Enable and Configure in Sysmate (Multi-Tenant UI Flow)

1. Deploy `apps/server/addons/m365-msp/` (and the updated `apps/web/src/settings-view.tsx` when rebuilding the web UI) to your Sysmate server.
   - When copying into the live data directory, preserve existing `tenants.json`, `secrets.enc`, and `audit.jsonl` — never overwrite or delete existing tenant data.
2. In Sysmate UI -> **Settings** -> **Add-ons** -> **Microsoft 365 Multi-Tenant**:
   - Switch the add-on **On** and click **Open M365 Tenants** (or open `#/addon/m365-msp`).
3. On the **M365 Tenants** page:
   - **Global app credentials**: Expand the collapsed **Global app credentials** section once and enter the shared multi-tenant app values (`M365_READ_CLIENT_ID/SECRET`, `M365_WRITE_CLIENT_ID/SECRET`, and optional `M365_GDAP_CLIENT_ID/SECRET`, `M365_VAULT_MASTER_KEY`, `M365_APPROVERS`, `M365_DATA_DIR`). Saved credentials are encrypted on the host and shown as masked only; type a new value to replace.
   - **Add tenant**: Open **Add tenant**, enter the display name (e.g. `Contoso Ltd`), optional comma-separated aliases (e.g. `Contoso, CTL`), tenant ID (GUID), primary domain (e.g. `contoso.com`), and auth method (`app_client_credentials` or `gdap_delegated`). For `gdap_delegated`, enter the refresh token once; it is encrypted immediately.
   - **Send consent links**: Select the tenant from the top dropdown (defaults to `Select a tenant` — nothing is pre-selected). In **Admin consent helper**, copy or open both generated consent links (Read-Only app and Write app) and send them to the client tenant's Global Administrator.
   - **Verify tenant**: After admin consent is granted, click **Verify tenant**. Sysmate confirms the live tenant ID matches Microsoft Graph, fetches **all** `verifiedDomains` (`name`, `isDefault`, `isInitial`), and stores them on the tenant record.
   - **Domains & aliases**: Edit lookup aliases next to Display name (tenant lookups match display name or any alias case-insensitively). View all verified domains under **Domains** (default marked) and select the **Primary domain** used for new user UPNs from the verified list.
   - **Inspect / manage**: Use **List users** (read-only count and names), rename the display name, **Enable/Disable**, or **Remove** (with a confirmation dialog naming the tenant).
4. Assign the `Microsoft 365 MSP` MCP tools and `m365-msp` skill to your assistant bot.
   - The UI and MCP tools share the exact same tenant registry (`tenants.json`, `secrets.enc`, and `audit.jsonl`): a tenant added in the UI immediately appears in `m365_tenant_list`, and a tenant added by the bot immediately appears in the dropdown.
   - Selecting a tenant in the UI **never** sets a default tenant for your assistant. Every bot command still requires naming exactly one tenant, runs dry-run first for writes, verifies tenant ID and domain before writes, and requires an explicit **Yes** from an authorized approver.
