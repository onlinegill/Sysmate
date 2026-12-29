# Microsoft 365 Multi-Tenant Add-on — Test Plan & Dry-Run Examples

All examples use placeholder tenant `Contoso Ltd` (`contoso.com`, tenant ID `11111111-1111-1111-1111-111111111111`).

## 1. Automated Verification Suite

Run the offline unit and safety test suite from the repo root:

```bash
node --test "apps/server/addons/m365-msp/test/m365-msp.test.mjs"
```

Verified behaviors:
- Tenant CRUD (add, list, rename, disable, enable, remove)
- AES-256-GCM encryption at rest (`secrets.enc` never contains plaintext secrets)
- Strict single-tenant enforcement (rejects empty tenant, arrays, wildcards, disabled tenants)
- Live tenant ID + domain verification gate (blocks writes on tenant mismatch)
- Separate Read vs. Write Entra app credentials
- Graph throttling (`429` + `Retry-After`) retry/backoff and `@odata.nextLink` pagination
- Plain-language Graph error mapping
- Explicit Approval rule (rejects missing `approvalId`, unauthorized approver, relayed approval `approvalDirect: false`, tampered parameters, and replayed `approvalId`)
- Secret/password redaction in responses and `audit.jsonl`

## 2. Dry-Run Examples for Every Phase 1 Write Action

Pass `"mode": "dry_run"` to preview the exact Microsoft Graph v1.0 API calls without executing any change.

### 2.1 Create User (`m365_create_user`)
```json
{
  "tenant": "Contoso Ltd",
  "displayName": "Alex Rivera",
  "userPrincipalName": "alex.rivera@contoso.com",
  "usageLocation": "US",
  "jobTitle": "Account Manager",
  "mode": "dry_run"
}
```
Expected Graph preview: `POST /v1.0/users` with `forceChangePasswordNextSignIn: true` and redacted password placeholder.

### 2.2 Disable User (`m365_disable_user`)
```json
{
  "tenant": "Contoso Ltd",
  "user": "alex.rivera@contoso.com",
  "mode": "dry_run"
}
```
Expected Graph preview:
1. `PATCH /v1.0/users/{user}` (`{ "accountEnabled": false }`)
2. `POST /v1.0/users/{user}/revokeSignInSessions`

### 2.3 Archive / Offboard User (`m365_archive_offboard_user`)
```json
{
  "tenant": "Contoso Ltd",
  "user": "alex.rivera@contoso.com",
  "removeGroups": true,
  "removeLicenses": true,
  "outOfOfficeMessage": "Alex is no longer with Contoso Ltd. Please contact support@contoso.com.",
  "mode": "dry_run"
}
```
Expected Graph preview: disable account, revoke sessions, set automatic replies via `/mailboxSettings`, enumerate `/memberOf` for removal, and `POST /assignLicense` with `removeLicenses`. Never deletes the user.

### 2.4 Convert Mailbox to Shared (`m365_convert_mailbox_to_shared`)
```json
{
  "tenant": "Contoso Ltd",
  "user": "alex.rivera@contoso.com",
  "mode": "dry_run"
}
```
Expected Graph preview: `GET /v1.0/users/{user}/mailboxSettings?$select=userPurpose` plus Exchange Online handoff note (`Set-Mailbox -Identity "alex.rivera@contoso.com" -Type Shared`).

### 2.5 Assign License (`m365_assign_license`)
```json
{
  "tenant": "Contoso Ltd",
  "user": "alex.rivera@contoso.com",
  "skuId": "cbdc14ab-d96c-4c30-b9f4-6ada7cdc1d46",
  "mode": "dry_run"
}
```
Expected Graph preview: `POST /v1.0/users/{user}/assignLicense` with `addLicenses: [{ skuId, disabledPlans: [] }]`.

### 2.6 Remove License (`m365_remove_license`)
```json
{
  "tenant": "Contoso Ltd",
  "user": "alex.rivera@contoso.com",
  "skuId": "cbdc14ab-d96c-4c30-b9f4-6ada7cdc1d46",
  "mode": "dry_run"
}
```
Expected Graph preview: `POST /v1.0/users/{user}/assignLicense` with `removeLicenses: ["cbdc14ab-d96c-4c30-b9f4-6ada7cdc1d46"]`.

### 2.7 Add Group Member (`m365_add_group_member`)
```json
{
  "tenant": "Contoso Ltd",
  "groupId": "33333333-3333-3333-3333-333333333333",
  "userId": "44444444-4444-4444-4444-444444444444",
  "mode": "dry_run"
}
```
Expected Graph preview: `POST /v1.0/groups/{groupId}/members/$ref`.

### 2.8 Remove Group Member (`m365_remove_group_member`)
```json
{
  "tenant": "Contoso Ltd",
  "groupId": "33333333-3333-3333-3333-333333333333",
  "userId": "44444444-4444-4444-4444-444444444444",
  "mode": "dry_run"
}
```
Expected Graph preview: `DELETE /v1.0/groups/{groupId}/members/{userId}/$ref`.

### 2.9 Reset Password (`m365_reset_password`)
```json
{
  "tenant": "Contoso Ltd",
  "user": "alex.rivera@contoso.com",
  "forceChangePasswordNextSignIn": true,
  "mode": "dry_run"
}
```
Expected Graph preview: `PATCH /v1.0/users/{user}` with `forceChangePasswordNextSignIn: true` and redacted password placeholder.

### 2.10 Revoke Sign-In Sessions (`m365_revoke_sessions`)
```json
{
  "tenant": "Contoso Ltd",
  "user": "alex.rivera@contoso.com",
  "mode": "dry_run"
}
```
Expected Graph preview: `POST /v1.0/users/{user}/revokeSignInSessions`.
