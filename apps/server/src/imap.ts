import type { ImapStatus } from "@sysmate/contracts";
import { ImapFlow } from "imapflow";
import { UserError } from "./errors.js";
import { decodeWords, htmlToText, messageText } from "./mail-text.js";
import type { SecretStore } from "./secrets.js";

const SETTINGS_SECRET = "imap.settings";
const PASSWORD_SECRET = "imap.password";
const TIMEOUT_MS = 15_000;
const MAX_MESSAGE = 20_000;
// HTML carries far more markup than text, so read more of it before converting.
const MAX_HTML = 512_000;
const NOT_CONFIGURED: ImapStatus = { configured: false, host: "", port: 993, username: "" };

type Saved = Omit<ImapStatus, "configured"> & { allowedBots?: string[] };

/** Reads one inbox. It opens mail read-only and always uses TLS. */
export class ImapConnector {
  constructor(private readonly secrets: SecretStore, private readonly tls?: { ca: string }) {}

  status(): ImapStatus {
    const saved = this.secrets.get(SETTINGS_SECRET);
    return saved ? { configured: true, ...(JSON.parse(saved) as Saved) } : NOT_CONFIGURED;
  }

  save(input: Record<string, unknown>): ImapStatus {
    const { host, port, username, password } = input;
    if (typeof host !== "string" || !/^[\w.-]{1,253}$/.test(host)) throw new UserError("invalid_params", "Enter a valid server name.");
    if (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535) throw new UserError("invalid_params", "Enter a valid port.");
    if (typeof username !== "string" || !username || username.length > 254) throw new UserError("invalid_params", "Enter a username.");
    if (password !== undefined && password !== "") {
      if (typeof password !== "string" || password.length > 512) throw new UserError("invalid_params", "That password is too long.");
      this.secrets.set(PASSWORD_SECRET, password);
    }
    if (!this.secrets.get(PASSWORD_SECRET)) throw new UserError("invalid_params", "Enter a password or app password.");
    // Which bots may access the inbox. Empty / missing = every bot.
    let allowedBots: string[] | undefined;
    if (Array.isArray(input.allowedBots)) {
      allowedBots = input.allowedBots.filter((id): id is string => typeof id === "string" && id.length <= 64);
      if (!allowedBots.length) allowedBots = undefined;
    }
    this.secrets.set(SETTINGS_SECRET, JSON.stringify({ host, port, username, allowedBots }));
    return this.status();
  }

  disconnect(): void {
    this.secrets.delete(SETTINGS_SECRET);
    this.secrets.delete(PASSWORD_SECRET);
  }

  /** Whether a bot may use the inbox. Empty/absent allowedBots = every bot. */
  accessAllowed(botId: string | undefined): boolean {
    const status = this.status();
    if (!status.configured) return botId !== undefined;
    const allowed = status.allowedBots;
    if (!allowed || !allowed.length) return true;
    return botId !== undefined && allowed.includes(botId);
  }

  private async withInbox<T>(work: (client: ImapFlow) => Promise<T>): Promise<T> {
    const status = this.status();
    if (!status.configured) throw new UserError("unavailable", "Connect an inbox in Settings first.");
    const client = new ImapFlow({
      host: status.host,
      port: status.port,
      secure: true,
      auth: { user: status.username, pass: this.secrets.get(PASSWORD_SECRET) as string },
      logger: false,
      tls: this.tls,
      connectionTimeout: TIMEOUT_MS,
      greetingTimeout: TIMEOUT_MS,
      socketTimeout: TIMEOUT_MS,
    });
    client.on("error", () => undefined);
    try {
      await client.connect();
      await client.mailboxOpen("INBOX", { readOnly: true });
      return await work(client);
    } catch (failure) {
      if (failure instanceof UserError) throw failure;
      throw new UserError("unavailable", "The mail server did not accept this connection.");
    } finally {
      await client.logout().catch(() => client.close());
    }
  }

  async test(): Promise<void> {
    await this.withInbox(async () => undefined);
  }

  /** List the newest `count` messages, compact: uid | date | from | subject. */
  async recent(count: number): Promise<string> {
    const wanted = Math.min(50, Math.max(1, Math.round(count)));
    return this.withInbox(async (client) => {
      const total = client.mailbox ? client.mailbox.exists : 0;
      if (total === 0) return "The inbox is empty.";
      const lines: string[] = [];
      for await (const mail of client.fetch(`${Math.max(1, total - wanted + 1)}:*`, { uid: true, envelope: true })) {
        const sender = mail.envelope?.from?.[0];
        // Compact: no bodies, just the essentials. Keeps the server and context light.
        lines.push(`uid ${mail.uid} | ${String(mail.envelope?.date ?? "")} | ${sender?.address ?? ""} | ${mail.envelope?.subject ?? ""}`);
      }
      return lines.slice(0, wanted).reverse().join("\n") || "The inbox is empty.";
    });
  }

  /** List available mailboxes (folders), e.g. INBOX, Sent. */
  async mailboxes(): Promise<string> {
    return this.withInbox(async (client) => {
      const list = await client.list();
      const names = list.map((m) => m.path).filter((p): p is string => Boolean(p));
      return names.join("\n") || "(none)";
    });
  }

  /** Open a mailbox and list its newest `count` messages, compact. */
  async recentFolder(folder: string, count: number): Promise<string> {
    const wanted = Math.min(50, Math.max(1, Math.round(count)));
    return this.withInbox(async (client) => {
      const path = folder && folder.trim() ? folder.trim() : "INBOX";
      await client.mailboxOpen(path, { readOnly: true });
      const total = client.mailbox ? client.mailbox.exists : 0;
      if (total === 0) return `"${path}" is empty.`;
      const lines: string[] = [];
      for await (const mail of client.fetch(`${Math.max(1, total - wanted + 1)}:*`, { uid: true, envelope: true })) {
        const sender = mail.envelope?.from?.[0];
        lines.push(`uid ${mail.uid} | ${String(mail.envelope?.date ?? "")} | ${sender?.address ?? ""} | ${mail.envelope?.subject ?? ""}`);
      }
      return lines.slice(0, wanted).reverse().join("\n") || `"${path}" is empty.`;
    });
  }

  /** Read one message's readable body from a chosen folder: text/plain, else HTML as text. No raw headers. */
  async readFolder(uid: number, folder: string): Promise<string> {
    return this.withInbox(async (client) => {
      const path = folder && folder.trim() ? folder.trim() : "INBOX";
      if (path !== "INBOX") await client.mailboxOpen(path, { readOnly: true });
      return readMessage(client, uid, path === "INBOX" ? "the inbox" : `"${path}"`);
    });
  }

  /** Read one message's readable body from the inbox. */
  async read(uid: number): Promise<string> {
    return this.readFolder(uid, "INBOX");
  }
}

type BodyNode = { part?: string; type?: string; disposition?: string; childNodes?: BodyNode[] };

/** The first text/plain and text/html parts that are not attachments. */
function textParts(root: BodyNode | undefined): { plain?: string; html?: string } {
  const found: { plain?: string; html?: string } = {};
  const walk = (node: BodyNode | undefined, isRoot: boolean): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node.childNodes) && node.childNodes.length) {
      for (const child of node.childNodes) walk(child, false);
      return;
    }
    if (String(node.disposition ?? "").toLowerCase() === "attachment") return;
    // A single-part message has no part number; its body is part 1.
    const part = node.part ?? (isRoot ? "1" : "");
    const type = String(node.type ?? "").toLowerCase();
    if (!part) return;
    if (type === "text/plain") found.plain ??= part;
    else if (type === "text/html") found.html ??= part;
  };
  walk(root, true);
  return found;
}

/** Downloads one part. imapflow decodes base64/quoted-printable and the charset. */
async function downloadPart(client: ImapFlow, uid: number, part: string, maxBytes: number): Promise<string> {
  try {
    const download = await client.download(String(uid), part, { uid: true, maxBytes });
    if (!download?.content) return "";
    const chunks: Buffer[] = [];
    for await (const chunk of download.content) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return Buffer.concat(chunks).toString("utf8");
  } catch {
    return "";
  }
}

async function readMessage(client: ImapFlow, uid: number, where: string): Promise<string> {
  const mail = await client.fetchOne(String(uid), { envelope: true, bodyStructure: true }, { uid: true });
  if (!mail) throw new UserError("not_found", `That message is not in ${where}.`);
  const sender = mail.envelope?.from?.[0];
  const head = [
    `From: ${decodeWords([sender?.name, sender?.address].filter(Boolean).join(" <"))}${sender?.address ? ">" : ""}`,
    `Date: ${String(mail.envelope?.date ?? "")}`,
    `Subject: ${decodeWords(mail.envelope?.subject ?? "") || "(no subject)"}`,
  ].join("\n");

  const parts = textParts(mail.bodyStructure as BodyNode | undefined);
  let text = parts.plain ? (await downloadPart(client, uid, parts.plain, MAX_MESSAGE)).trim() : "";
  if (!text && parts.html) text = htmlToText(await downloadPart(client, uid, parts.html, MAX_HTML));
  if (!text) {
    // No usable structure: decode the raw message ourselves instead of showing MIME source.
    const raw = await client.fetchOne(String(uid), { source: { maxLength: MAX_HTML } }, { uid: true });
    if (raw && raw.source) text = messageText(raw.source.toString("latin1"));
  }

  const clean = text.trim().slice(0, MAX_MESSAGE);
  if (!clean) throw new UserError("not_found", `That message has no readable text body in ${where}.`);
  return `${head}\n\n${clean}`;
}
