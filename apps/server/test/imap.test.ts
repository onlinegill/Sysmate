import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { createServer, type Server, type TLSSocket } from "node:tls";
import type { AddressInfo } from "node:net";
import { ImapConnector } from "../src/imap.js";
import { SecretStore } from "../src/secrets.js";

const RAW = "From: Ann <ann@example.com>\r\nSubject: Hello\r\nDate: Sat, 31 Oct 2026 10:00:00 +0000\r\n\r\nThe body text\r\n";

/** Just enough of an IMAP server, over real TLS, to prove what the connector sends. */
function serve(socket: TLSSocket, log: string[]) {
  socket.write("* OK ready\r\n");
  let buffer = "";
  socket.on("error", () => undefined);
  socket.on("data", (chunk) => {
    buffer += chunk.toString();
    for (let end = buffer.indexOf("\r\n"); end >= 0; end = buffer.indexOf("\r\n")) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const [tag, rawCommand] = line.split(" ");
      const command = rawCommand?.toUpperCase();
      log.push(line.replace(/LOGIN .*/, "LOGIN"));
      const done = (text = "done") => socket.write(`${tag} OK ${text}\r\n`);
      if (command === "CAPABILITY") { socket.write("* CAPABILITY IMAP4rev1\r\n"); done(); }
      else if (command === "LOGIN") {
        if (line.includes('"good"')) done("[CAPABILITY IMAP4rev1] in");
        else socket.write(`${tag} NO bad password\r\n`);
      } else if (command === "LIST") { socket.write('* LIST () "/" INBOX\r\n'); done(); }
      else if (command === "EXAMINE") {
        socket.write("* 1 EXISTS\r\n* OK [UIDVALIDITY 1] v\r\n* OK [UIDNEXT 8] n\r\n");
        done("[READ-ONLY] open");
      } else if (command === "UID" || command === "FETCH") {
        if (/BODY/i.test(line)) socket.write(`* 1 FETCH (UID 7 BODY[] {${RAW.length}}\r\n${RAW})\r\n`);
        else socket.write('* 1 FETCH (UID 7 ENVELOPE ("Sat, 31 Oct 2026 10:00:00 +0000" "Hello" (("Ann" NIL "ann" "example.com")) NIL NIL NIL NIL NIL NIL NIL))\r\n');
        done();
      } else if (command === "LOGOUT") { socket.write("* BYE\r\n"); done(); socket.end(); }
      else done();
    }
  });
}

describe("IMAP inbox", () => {
  let root: string;
  let server: Server;
  let imap: ImapConnector;
  const log: string[] = [];

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "sysmate-imap-"));
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(root, "key"), "-out", join(root, "cert"), "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"], { stdio: "ignore" });
    const cert = readFileSync(join(root, "cert"), "utf8");
    server = createServer({ key: readFileSync(join(root, "key")), cert }, (socket) => serve(socket, log));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    imap = new ImapConnector(new SecretStore(root), { ca: cert });
  });
  after(async () => {
    server.close();
    rmSync(root, { recursive: true, force: true });
  });

  const save = (password: string) =>
    imap.save({ host: "localhost", port: (server.address() as AddressInfo).port, username: "me", password });

  test("lists and reads mail, opening the inbox read-only", async () => {
    save("good");
    await imap.test();
    assert.match(await imap.recent(5), /uid 7 .*ann@example\.com \| Hello/);
    const read = await imap.read(7);
    // Only the decoded body follows the summary head; the raw MIME headers never leak through.
    assert.equal(read.split("\n\n").slice(1).join("\n\n"), "The body text");
    assert.ok(log.some((line) => /EXAMINE/i.test(line)));
    assert.ok(!log.some((line) => /\b(SELECT|STORE|EXPUNGE)\b/i.test(line)));
  });

  test("a wrong password is refused, and no password appears in status", async () => {
    const status = save("wrong");
    assert.equal(JSON.stringify(status).includes("wrong"), false);
    await assert.rejects(imap.test(), /did not accept/);
  });

  test("an untrusted certificate is refused", async () => {
    const stranger = new ImapConnector(new SecretStore(root));
    await assert.rejects(stranger.test(), /did not accept/);
  });
});
