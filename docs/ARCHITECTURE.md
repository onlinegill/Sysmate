# Architecture

Sysmate is a self-hosted AI workspace. It runs as a small set of services in one Docker pack and keeps all data on your own host.

## Components

| Part | Stack | Purpose |
|------|-------|---------|
| `apps/server` | TypeScript, Node 22, Fastify | HTTP/WebSocket API, chat engine, tools, auth, connectors, schedulers |
| `apps/web` | TypeScript, Preact, Vite | Single-page web client, built and served by the server |
| `packages/contracts` | TypeScript | Shared request/response and event types |
| PostgreSQL 17 | — | Chats, users, memory, settings, and other persistent state |

The web client talks to the server on the same origin; the server talks to PostgreSQL over a private Docker network that is never published off the host.

## Request flow

A browser loads the single-page client from the server, authenticates against `/v1/auth/*`, then drives the workspace through `/v1/*` JSON endpoints and WebSocket streams (`/v1/events`, `/v1/terminal`, `/v1/browser`). The chat engine runs model requests and tool calls and publishes updates to connected clients through an event hub.

## Model and tools

Sysmate calls an OpenAI-compatible model endpoint (`SYSMATE_MODEL_BASE_URL`), typically a local model server. Tools include a terminal inside the container, a Chrome browser, file access within a configured projects folder, email (SMTP/IMAP), scheduled watches and routines, and optional MCP add-ons.

## Security model

- Sign-in uses scrypt password hashing and hashed, HTTP-only, `SameSite=Strict` session cookies, with a CSRF token checked on every unsafe request and exact Origin/Host checks.
- Owner and member roles; members are fenced to specific profiles, add-ons, and servers, and sensitive tool calls require owner approval.
- Outbound requests pass an SSRF guard that blocks private and loopback addresses and re-checks across redirects. Secrets (API keys, OAuth tokens, saved logins) are encrypted at rest on the server volume.
- The container drops all Linux capabilities except `NET_RAW` (for `ping`), runs with `no-new-privileges`, and loads a seccomp profile.

## Data

All state lives in the `sysmate_data` and `sysmate_db` Docker volumes on your host. Nothing leaves the machine except requests to the model endpoint and to the services you explicitly connect.
