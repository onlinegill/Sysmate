# Tickets (Universal PSA Add-on)

Vendor-agnostic ticketing hub for Sysmate. Pick any supported provider in **Settings → Add-ons → Tickets** — no code changes required.

## Supported Providers (`TICKETS_PROVIDER`)

| Provider ID | Platform | Required Settings |
|---|---|---|
| `halopsa` | HaloPSA | `TICKETS_BASE_URL`, `TICKETS_USERNAME` (client ID), `TICKETS_API_KEY` (client secret), optional `TICKETS_INTEGRATION_CODE` (tenant) |
| `autotask` | Autotask PSA (Datto/Kaseya) | `TICKETS_BASE_URL` (zone URL), `TICKETS_USERNAME` (API user), `TICKETS_API_KEY` (secret), `TICKETS_INTEGRATION_CODE` (ApiIntegrationCode) |
| `connectwise` | ConnectWise Manage / PSA | `TICKETS_BASE_URL`, `TICKETS_USERNAME` (`company+publicKey`), `TICKETS_API_KEY` (privateKey), `TICKETS_INTEGRATION_CODE` (clientId) |
| `syncro` | Syncro MSP | `TICKETS_BASE_URL`, `TICKETS_API_KEY` |
| `superops` | SuperOps | `TICKETS_BASE_URL`, `TICKETS_API_KEY`, `TICKETS_INTEGRATION_CODE` (`CustomerSubDomain`) |
| `zendesk` | Zendesk | `TICKETS_BASE_URL`, `TICKETS_USERNAME` (email), `TICKETS_API_KEY` (API token) |
| `freshdesk` | Freshdesk | `TICKETS_BASE_URL`, `TICKETS_API_KEY` |
| `jira` | Jira Service Management | `TICKETS_BASE_URL`, `TICKETS_USERNAME` (email), `TICKETS_API_KEY` (API token) |
| `custom` | Any REST Ticket API | `TICKETS_BASE_URL`, `TICKETS_API_KEY`, optional `TICKETS_AUTH_HEADER`, `TICKETS_CUSTOM_LIST_PATH`, `TICKETS_CUSTOM_REPLY_PATH` |

## Unified Tools
- **Read-only:** `tickets_status`, `tickets_providers`, `tickets_list`, `tickets_search`, `tickets_get`
- **Approval-gated (`alwaysAskTools`):** `ticket_reply`, `ticket_note`, `ticket_set_status`

Public replies sent via `ticket_reply` automatically support Sysmate's owner-controlled bot signatures and Humanizer polishing (configured via `SYSMATE_SIGNATURE_ADDON=tickets` and `SYSMATE_SIGNATURE_TOOL=ticket_reply`).
