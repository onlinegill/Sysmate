import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { assertOwnerOnly, writePrivateFile } from "./files.js";

type Sealed = { iv: string; tag: string; data: string };

/** Provider and connector credentials, encrypted at rest. Values never leave the server. */
export class SecretStore {
  private readonly key: Buffer;
  private readonly path: string;

  constructor(configDir: string, fileName = "secrets.enc") {
    const keyPath = join(configDir, "secrets.key");
    this.path = join(configDir, fileName);
    if (!existsSync(keyPath)) writePrivateFile(keyPath, randomBytes(32));
    assertOwnerOnly(keyPath);
    this.key = readFileSync(keyPath);
  }

  names(): string[] {
    return Object.keys(this.read()).sort();
  }

  get(name: string): string | undefined {
    return this.read()[name];
  }

  set(name: string, value: string): void {
    this.write({ ...this.read(), [name]: value });
  }

  delete(name: string): void {
    const { [name]: _removed, ...rest } = this.read();
    this.write(rest);
  }

  private read(): Record<string, string> {
    if (!existsSync(this.path)) return {};
    assertOwnerOnly(this.path);
    const sealed = JSON.parse(readFileSync(this.path, "utf8")) as Sealed;
    const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(sealed.iv, "base64"));
    decipher.setAuthTag(Buffer.from(sealed.tag, "base64"));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(sealed.data, "base64")),
      decipher.final(),
    ]);
    return JSON.parse(plain.toString("utf8")) as Record<string, string>;
  }

  private write(values: Record<string, string>): void {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const data = Buffer.concat([cipher.update(JSON.stringify(values), "utf8"), cipher.final()]);
    const sealed: Sealed = {
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: data.toString("base64"),
    };
    writePrivateFile(this.path, JSON.stringify(sealed));
  }
}
