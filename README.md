<div align="center">

<img src=".github/media/banner.png" alt="Sysmate on a laptop, a phone and two floating screens" width="100%">

# Sysmate

**The private AI workspace for sysadmins and MSPs.**

Bots that work your tickets, check your devices, use a real browser and run on a schedule.<br>
They run on your own machine, and ask before they change anything.

![Runs in Docker](https://img.shields.io/badge/runs_in-Docker-1d5fd1?style=flat-square&logo=docker&logoColor=white)
![Tailscale included](https://img.shields.io/badge/Tailscale-included-1f9d55?style=flat-square&logo=tailscale&logoColor=white)
![Private servers only](https://img.shields.io/badge/private_servers-only-d64545?style=flat-square)
![License](https://img.shields.io/badge/license-Apache_2.0_%2B_Commons_Clause-55606e?style=flat-square)

[Install](#install) · [Features](#features) · [Team roles](#your-team-and-what-each-person-can-do) · [Screenshots](#screenshots) · [Integrations](#integrations) · [Request an integration](#request-an-integration) · [Credits](#credits) · [License](#license)

<sub>From the maker of <a href="https://printmate.net"><b>Print Mate</b></a>, print management for MSPs without print servers</sub>

</div>

> [!WARNING]
> **Private servers only. Do not install Sysmate on a public server.** Its bots can run commands, change files and use your accounts. Keep it on a machine only you can reach: at home, in your office, or behind Tailscale or a VPN.
>
> Sysmate is provided "as is", without warranty. The developer is not responsible for any damage, data loss, cost or security problem from using it. You use it at your own risk.

## Built for IT work

- **Tickets.** Read, triage and draft replies in your PSA. Replies wait for your OK.
- **Devices.** Look up machines and alerts across your RMM.
- **Many clients.** Microsoft 365 for many tenants, with changes behind approval.
- **Your team.** Give each person their own sign-in, profiles and add-ons.
- **A record.** Every approval and automatic action is kept in the activity log.

## See it work

![A bot opens a web page inside chat, asks first, and hands over the browser](.github/media/sysmate-demo.gif)

<div align="center"><a href=".github/media/sysmate-demo.mp4">Watch the sharper video</a></div>

## Install

One line, on Linux or on a Mac with Docker running:

```bash
curl -fsSL https://raw.githubusercontent.com/onlinegill/Sysmate/main/install.sh | bash
```

It installs Docker on Linux if you don't have it, downloads Sysmate to `~/sysmate`, and walks you through the rest. The first build takes several minutes. Prefer to read the script first? Clone the repository and run `./install.sh`.

### What it asks

**0. The warning.** Type `yes` to confirm this is a private server.

**1. How will you open Sysmate?**

| Choice | What you get | What you need |
|---|---|---|
| **Tailscale** (recommended) | A private HTTPS address such as `https://sysmate.your-tailnet.ts.net`, for your own devices only | A free Tailscale account |
| **Your own domain** | HTTPS at an address like `https://sysmate.example.com` | A domain you can point at this machine |
| **Only this computer** | `http://127.0.0.1:9797` | Nothing |

**2. Your account and files.** The username you'll sign in with, and the folder the bots may work in.

At the end it prints your address, username and a temporary password.

### First sign-in

1. Open the address it printed.
2. Sign in with the username and temporary password.
3. Choose your own password, at least 16 characters. The temporary one stops working.
4. A short welcome shows your two spaces, **Personal** and **Work**. Pick the tools for each one, or look around first.
5. Click **Connect an AI** and pick one. Sysmate needs one to answer:
   - **API key:** paste a key from a provider listed under Settings → Models.
   - **Claude or Codex account:** open a terminal in Sysmate and run `claude` or `codex login --device-auth`.
   - **Your own model:** enter the address of any OpenAI-compatible server. From inside Docker, this machine is `http://host.docker.internal:PORT/v1`, and that server must accept connections from Docker, not only from `127.0.0.1`.

The temporary password is random and never appears in the browser. Until you change it, you can read it again from the Sysmate folder:

```bash
docker compose exec sysmate cat /data/config/password
```

## Features

<table>
<tr>
<td width="50%" valign="top">

### 🤖 Bots with real jobs

- Their own name, face, instructions, tools and conversation
- Teams of bots that reply in turn
- Memory and skills
- Personal and Work profiles, kept separate

</td>
<td width="50%" valign="top">

### 🌐 A browser inside chat

- Bots use a real Chrome, shown live in the conversation
- Take control at any moment, then hand it back
- Saved sign-ins stay encrypted, and bots never type passwords

</td>
</tr>
<tr>
<td valign="top">

### 💻 Your machine

- Your own files: make a folder inside `projects`, such as `projects/office`, then pick it with the folder button in a chat
- Terminal, Files, Documents and Dashboards
- Automations on a schedule, with a record of every run
- A heartbeat that speaks up only when something is wrong

</td>
<td valign="top">

### 🔒 You stay in control

- Commands, file changes and outside actions ask first
- "Always allow" for a bot, an automation or one chat. Secret files and saved sign-ins still ask
- Keys and passwords are encrypted on your host
- Backups you can download and restore

</td>
</tr>
</table>

## Your team, and what each person can do

Run it alone, or give your technicians their own sign-in. You stay the **owner**; everyone you add is a **member** with only what you tick. The server enforces it, not just the menus.

| | 👑 Owner (you) | 🛠️ Member (a technician) |
|---|---|---|
| Spaces | All | Only the ones you tick, such as Work |
| Connected tools (MCP servers) | All | Only the ones you tick |
| Chat with bots | ✅ | ✅ |
| Create and edit bots | ✅ | ✅ But never one that skips asking |
| Approve a bot's requests | ✅ | ❌ Waits for you |
| Settings, API keys, saved logins, backups | ✅ | ❌ |
| Add or edit automations | ✅ | ❌ |
| Terminal and scripts | ✅ | ❌ |
| Add people, reset passwords | ✅ | ❌ |

**Bots have limits too.** Each bot gets its own job, model and list of tools. A triage bot can read tickets and nothing else, while a server bot gets the terminal and still asks before each command. A bot can't use a tool you didn't give it.

Add people under **Settings → Accounts**, and choose a bot's tools when you create or edit it.

## Screenshots

<table>
<tr>
<td width="50%"><img src=".github/media/home.png" alt="Home"><br><b>Home.</b> What needs you, and what's next</td>
<td width="50%"><img src=".github/media/chat-browser.png" alt="A bot using a browser inside chat"><br><b>Chat.</b> A live browser in the conversation</td>
</tr>
<tr>
<td><img src=".github/media/take-control.png" alt="Taking control of the browser"><br><b>Take control.</b> Drive the browser yourself</td>
<td><img src=".github/media/chat-dark.png" alt="Dark theme"><br><b>Dark themes.</b> Four of them, and ten light ones</td>
</tr>
<tr>
<td><img src=".github/media/welcome.png" alt="Welcome"><br><b>First sign-in.</b> Separate tools for Personal and Work</td>
<td><img src=".github/media/settings-accounts.png" alt="Owner and technician accounts"><br><b>Your team.</b> A technician who only sees Work</td>
</tr>
<tr>
<td><img src=".github/media/bots.png" alt="Bots"><br><b>Bots.</b> Each with its own face and job</td>
<td><img src=".github/media/bot-editor.png" alt="Creating a bot"><br><b>New bot.</b> Name, instructions, model, tools</td>
</tr>
<tr>
<td><img src=".github/media/automations.png" alt="Automations"><br><b>Automations.</b> Routines, watches and hooks</td>
<td><img src=".github/media/terminal.png" alt="Terminal"><br><b>Terminal.</b> Live sessions on your machine</td>
</tr>
</table>

<div align="center">
<img src=".github/media/phone-home.png" width="260" alt="Home on a phone">
&nbsp;&nbsp;
<img src=".github/media/phone-chat.png" width="260" alt="Chat on a phone">
<br><b>On your phone too</b>
</div>

<details>
<summary><b>Settings screens</b></summary>
<br>

| | |
|---|---|
| ![Appearance](.github/media/settings-appearance.png) Appearance | ![Agents and permissions](.github/media/settings-agents.png) Agents and permissions |
| ![Models](.github/media/settings-models.png) Models | ![Connectors](.github/media/settings-connectors.png) Connectors |
| ![MCP servers](.github/media/settings-mcp.png) MCP servers | ![Skills](.github/media/settings-skills.png) Skills |
| ![Notifications](.github/media/settings-notifications.png) Notifications | ![Voice](.github/media/settings-voice.png) Voice |
| ![Heartbeat](.github/media/settings-heartbeat.png) Heartbeat | ![Add-ons](.github/media/settings-addons.png) Add-ons |

</details>

## Integrations

**Separate tools for Personal and Work.** IT add-ons such as tickets, RMM and Microsoft 365 start in Work only. Under Settings → Add-ons and Settings → MCP servers you pick Personal, Work or both for each tool. Everything is off until you turn it on.

| | Works with |
|---|---|
| **Models** | Local models, API providers such as DeepSeek, Claude Code and Codex |
| **Messages** | Telegram, IMAP, SMTP and Google |
| **Any tool** | MCP servers, given to each bot by you |
| **Tickets** | HaloPSA, Autotask, ConnectWise Manage, Syncro, SuperOps, Zendesk, Freshdesk, Jira Service Management, or your own REST API |
| **Devices** | Action1, Breeze RMM, Level, NinjaOne and UniFi Site Manager (read-only) |
| **Cloud** | Microsoft 365 for many tenants (changes need approval), Google Workspace and Cloudflare (read-only) |

Turn these on in **Settings → Connectors** and **Settings → Add-ons**.

## Request an integration

Are you a vendor, or do you want Sysmate to work with another product? **[Open an integration request](../../issues/new?template=integration-request.yml)**. Tell us what it should do and link the API documentation. We'll check if it can be done and reply on the issue.

Please don't post API keys, passwords or customer data: issues are public.

## Guide

<details>
<summary><b>Ways to open Sysmate: Tailscale, your own domain, or this computer</b></summary>
<br>

To change your choice later, run `./install.sh --setup` in the Sysmate folder. Your data stays.

### Tailscale

Tailscale is included as a small container, so there is nothing to install on the server.

1. Choose Tailscale. The installer prints a link: open it, sign in, and approve the machine.
2. If your account doesn't have them on yet, the installer asks you to turn on **MagicDNS** and **HTTPS Certificates** on the [DNS page](https://login.tailscale.com/admin/dns). It carries on by itself once they're on.
3. Install Tailscale on your phone and computers, with the same account, and open the address.

MagicDNS gives Sysmate its name. Nothing is opened to the internet, and Sysmate never uses Tailscale Funnel.

### Your own domain

Enter your domain, then pick a certificate. Caddy runs as a container and handles HTTPS.

- **Private certificate (recommended).** Nothing is opened to the internet. Point the domain at the machine's private address, then copy `sysmate-root.crt` from the Sysmate folder to each device and trust it as a certificate authority.
- **Let's Encrypt.** Trusted everywhere, but ports 80 and 443 must be reachable from the internet, which puts your sign-in page there too.
- **My own proxy.** Point it at `http://127.0.0.1:9797`. It must pass the original `Host` header and WebSockets.

Sysmate answers only at that exact address. If you see "This address is not allowed", the address in your browser doesn't match `SYSMATE_PUBLIC_ORIGIN` in `.env`.

### Only this computer

To reach it from elsewhere now and then, use the `ssh -L` command the installer prints on a server.

</details>

<details>
<summary><b>Everyday commands: start, stop, update, reset the password</b></summary>
<br>

Run these in the Sysmate folder (`~/sysmate` unless you changed it). On Linux, put `sudo` in front of `docker` if you get a permission error.

| To | Run |
|---|---|
| Stop | `docker compose stop` |
| Start | `docker compose start` |
| See what's happening | `docker compose logs -f sysmate` |
| Update | `git pull && ./install.sh` |
| Set a new password | `docker compose exec sysmate sysmate-passwd 'a-new-long-password' && docker compose restart sysmate` |
| Remove Sysmate, keep the data | `docker compose down` |

Setting a new password this way signs out all the owner's devices. `git pull` needs the folder to have been downloaded with git, which the installer uses when it's available.

</details>

<details>
<summary><b>Install without questions</b></summary>
<br>

```bash
curl -fsSL https://raw.githubusercontent.com/onlinegill/Sysmate/main/install.sh \
  | SYSMATE_ACCEPT_RISK=yes SYSMATE_ACCESS=tailscale TS_AUTHKEY=tskey-auth-... bash
```

`SYSMATE_ACCESS` is `tailscale`, `domain` (with `SYSMATE_DOMAIN` and `SYSMATE_CERTIFICATE=private`, `letsencrypt` or `proxy`) or `local`. `SYSMATE_ACCEPT_RISK=yes` means you have read the warning above. `SYSMATE_DIR` changes the folder.

</details>

<details>
<summary><b>Settings in .env</b></summary>
<br>

Copy `.env.example` to `.env` (or let `./install.sh` generate it) and customize:

- `POSTGRES_PASSWORD`: required database password (generated automatically by `./install.sh`).
- `SYSMATE_OWNER_USERNAME` / `SYSMATE_OWNER_NAME`: initial owner login and display name (default: `admin` / `Owner`).
- `SYSMATE_HTTP_PORT`: HTTP port inside the container and host bind (default: `9797`).
- `SYSMATE_PUBLIC_ORIGIN`: exact HTTPS origin when served behind TLS (e.g. `https://sysmate.example.com`).
- `SYSMATE_MODEL_BASE_URL`: OpenAI-compatible model endpoint (default: `http://host.docker.internal:8080/v1`).
- `SYSMATE_MEMBER_ADDONS`: comma-separated add-on IDs that non-owner members may access inside their allowed profiles.
- `ENGINES`: optional agent CLI packages to install into the container image, pinned to a version.
- `SYSMATE_GOOGLE_CLIENT_ID` / `SYSMATE_GOOGLE_CLIENT_SECRET` / `SYSMATE_GOOGLE_REDIRECT_URI`: optional Google sign-in for the Google connector.

`.env` holds your database password, so keep it private; git ignores it. Everything else you connect (API keys, SMTP/IMAP credentials, OAuth tokens and saved site logins) is entered in the UI and encrypted on the server volume.

Run with custom values, for example:

```bash
SYSMATE_HTTP_PORT=8080 SYSMATE_OWNER_USERNAME=owner ./install.sh
```

</details>

<details>
<summary><b>Development</b></summary>
<br>

```bash
pnpm install
pnpm test
```

Browser tests are in `tests/visual`. `deploy/qa.sh` starts a separate test copy. How it fits together: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

</details>

## Also from the maker: Print Mate

**[Print Mate](https://printmate.net)** is print management for MSPs. Deploy, monitor and manage printers across every customer site, without dedicated print servers.

- Printers deployed straight over TCP/IP
- Toner, page counts and online status for the whole fleet
- 50¢ per managed computer a month, unlimited printers

**[Try it free for 14 days →](https://printmate.net)**

Print Mate is a separate paid product. Sysmate is free and doesn't need it.

## Credits

Sysmate stands on other people's work. Thank you to:

| | Used for |
|---|---|
| [Humanizer](https://github.com/blader/humanizer) by Siqi Chen | The skill that makes bot replies sound human (MIT) |
| Otto by Max Mitcham and contributors | Colors of the Graphite and Daylight themes (Apache 2.0) |
| [Cactus](https://github.com/cactus-compute/cactus) and [Needle 3](https://huggingface.co/Cactus-Compute/needle3) | The optional on-device check for watches (Apache 2.0) |
| [Lucide](https://lucide.dev) and [Inter](https://rsms.me/inter/) | Icons (ISC) and typeface (OFL 1.1) |
| [Playwright](https://playwright.dev) and [Chromium](https://www.chromium.org) | The browser the bots use |
| [Fastify](https://fastify.dev), [PostgreSQL](https://www.postgresql.org) and [Preact](https://preactjs.com) | Server, database and interface |
| [xterm.js](https://xtermjs.org) and [node-pty](https://github.com/microsoft/node-pty) | The terminal |
| [ImapFlow](https://github.com/postalsys/imapflow) and [Nodemailer](https://nodemailer.com) | Email |
| [Model Context Protocol](https://modelcontextprotocol.io) | Connecting outside tools |
| [Tailscale](https://tailscale.com) and [Caddy](https://caddyserver.com) | Private access and HTTPS |

The optional [BladeBro](https://github.com/dondai44423/bladebro) and [DonSeTch](https://github.com/dondai44423/donsetch) add-ons connect to tools you download yourself; they are not included. Full notices are in [NOTICE](NOTICE). Sysmate is independent and not endorsed by any of these projects.

## License

Copyright 2026 Sukhpal Gill. Apache License 2.0 with the Commons Clause: see [LICENSE](LICENSE) and [NOTICE](NOTICE).

- You may use, change and share Sysmate for free, including at work. MSPs may use it to look after paying clients.
- Keep the license, the `NOTICE` file and the credit to **Sukhpal Gill** in every copy or modified version.
- You may not sell it, or sell hosting, support or a product that is mainly Sysmate.
- It comes "as is", with no warranty, and the developer is not liable for any damage.

<div align="center"><br>Made by <b>Sukhpal Gill</b>, maker of <a href="https://printmate.net">Print Mate</a></div>
