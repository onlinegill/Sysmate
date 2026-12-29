import type { EmailStatus } from "@sysmate/contracts";
import nodemailer from "nodemailer";
import { UserError } from "./errors.js";
import type { SecretStore } from "./secrets.js";

const SETTINGS_SECRET = "email.settings";
const PASSWORD_SECRET = "email.password";
const ADDRESS = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;

type Saved = Omit<EmailStatus, "configured">;

const NOT_CONFIGURED: EmailStatus = { configured: false, host: "", port: 587, implicitTls: false, username: "", from: "" };

export class EmailConnector {
  constructor(private readonly secrets: SecretStore) {}

  status(): EmailStatus {
    const saved = this.secrets.get(SETTINGS_SECRET);
    return saved ? { configured: true, ...(JSON.parse(saved) as Saved) } : NOT_CONFIGURED;
  }

  save(input: Record<string, unknown>): EmailStatus {
    const { host, port, implicitTls, username, from, password } = input;
    if (typeof host !== "string" || !/^[\w.-]{1,253}$/.test(host)) throw new UserError("invalid_params", "Enter a mail server name.");
    if (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535) throw new UserError("invalid_params", "Enter a port from 1 to 65535.");
    if (typeof username !== "string" || !username || username.length > 254) throw new UserError("invalid_params", "Enter a username.");
    if (typeof from !== "string" || !ADDRESS.test(from)) throw new UserError("invalid_params", "Enter a valid from address.");
    if (password !== undefined && password !== "") {
      if (typeof password !== "string" || password.length > 512) throw new UserError("invalid_params", "That password is too long.");
      this.secrets.set(PASSWORD_SECRET, password);
    }
    if (!this.secrets.get(PASSWORD_SECRET)) throw new UserError("invalid_params", "Enter a password or app password.");
    this.secrets.set(SETTINGS_SECRET, JSON.stringify({ host, port, implicitTls: implicitTls === true, username, from }));
    return this.status();
  }

  disconnect(): void {
    this.secrets.delete(SETTINGS_SECRET);
    this.secrets.delete(PASSWORD_SECRET);
  }

  private transport() {
    const status = this.status();
    if (!status.configured) throw new UserError("unavailable", "Connect a mail account in Settings first.");
    return {
      from: status.from,
      mailer: nodemailer.createTransport({
        host: status.host,
        port: status.port,
        secure: status.implicitTls,
        // Plain text is never allowed, on any port.
        requireTLS: !status.implicitTls,
        auth: { user: status.username, pass: this.secrets.get(PASSWORD_SECRET) },
        connectionTimeout: 15_000,
      }),
    };
  }

  async test(): Promise<void> {
    await this.transport().mailer.verify().catch(() => {
      throw new UserError("unavailable", "The mail server did not accept this connection.");
    });
  }

  async send(to: string, subject: string, body: string): Promise<void> {
    if (!ADDRESS.test(to)) throw new UserError("invalid_params", "That address is not valid.");
    if (/[\r\n]/.test(subject)) throw new UserError("invalid_params", "The subject cannot have line breaks.");
    const { mailer, from } = this.transport();
    await mailer.sendMail({ from, to, subject, text: body }).catch(() => {
      throw new UserError("unavailable", "The mail server did not send this message.");
    });
  }
}
