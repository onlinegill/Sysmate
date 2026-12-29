import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { decodeWords, htmlToText, messageText } from "../src/mail-text.js";

describe("mail text", () => {
  test("an HTML-only message reads as text, not markup or MIME source", () => {
    const raw = [
      "From: Shop <shop@example.com>",
      "Subject: Your order",
      "MIME-Version: 1.0",
      'Content-Type: multipart/alternative; boundary="b1"',
      "",
      "--b1",
      "Content-Type: text/html; charset=utf-8",
      "Content-Transfer-Encoding: quoted-printable",
      "",
      "<html><head><style>p{color:red}</style></head><body><p>Thanks for your order=",
      " &amp; welcome!</p><p><a href=3D\"https://example.com/track\">Track it</a></p></body></html>",
      "--b1--",
      "",
    ].join("\r\n");
    const text = messageText(raw);
    assert.match(text, /Thanks for your order & welcome!/);
    assert.match(text, /Track it \(https:\/\/example\.com\/track\)/);
    assert.doesNotMatch(text, /<|Content-Type|--b1|color:red|Subject:/);
  });

  test("text/plain wins over HTML, and base64 UTF-8 is decoded", () => {
    const body = Buffer.from("ਸਤ ਸ੍ਰੀ ਅਕਾਲ — hello", "utf8").toString("base64");
    const raw = [
      'Content-Type: multipart/mixed; boundary="outer"',
      "",
      "--outer",
      'Content-Type: multipart/alternative; boundary="inner"',
      "",
      "--inner",
      "Content-Type: text/plain; charset=UTF-8",
      "Content-Transfer-Encoding: base64",
      "",
      body,
      "--inner",
      "Content-Type: text/html",
      "",
      "<p>html version</p>",
      "--inner--",
      "--outer",
      "Content-Type: text/plain",
      "Content-Disposition: attachment; filename=notes.txt",
      "",
      "attachment text",
      "--outer--",
    ].join("\r\n");
    assert.equal(messageText(raw), "ਸਤ ਸ੍ਰੀ ਅਕਾਲ — hello");
  });

  test("a single-part message drops its headers", () => {
    assert.equal(messageText("Subject: Hi\r\nContent-Type: text/plain\r\n\r\nJust the body\r\n"), "Just the body");
  });

  test("encoded words and entities are decoded", () => {
    assert.equal(decodeWords("=?UTF-8?B?Q2Fmw6k=?= =?UTF-8?Q?_menu?="), "Café menu");
    assert.equal(htmlToText("Fish&nbsp;&amp;&#32;chips&#x21;<br>Next"), "Fish & chips!\nNext");
  });
});
