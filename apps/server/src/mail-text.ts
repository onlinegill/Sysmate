/** Turns mail bodies into readable plain text: decodes MIME, strips HTML. */

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", copy: "©", reg: "®", hellip: "…", mdash: "—", ndash: "–", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", bull: "•", zwnj: "", zwj: "" };

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] === "#") {
      const code = name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

/** Readable text from an HTML mail body. Keeps link targets, drops markup, styles and scripts. */
export function htmlToText(html: string): string {
  const text = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(head|style|script|title|noscript)\b[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<a\b[^>]*?href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a\s*>/gi, (_, href: string, label: string) => {
      const inner = label.replace(/<[^>]+>/g, "").trim();
      return !inner || /^(mailto:|#)/i.test(href) || inner === href ? inner : `${inner} (${href})`;
    })
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n• ")
    .replace(/<\/(p|div|tr|h[1-6]|table|ul|ol|blockquote|section|article|header|footer)\s*>/gi, "\n\n")
    .replace(/<\/t[dh]\s*>/gi, " ")
    .replace(/<[^>]+>/g, "");
  return decodeEntities(text)
    .replace(/[ \t ]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function decodeBytes(bytes: Buffer, charset: string): string {
  try {
    return new TextDecoder(charset || "utf-8").decode(bytes);
  } catch {
    return bytes.toString("utf8");
  }
}

function quotedPrintable(body: string): Buffer {
  const soft = body.replace(/=\r?\n/g, "");
  const out: number[] = [];
  for (let i = 0; i < soft.length; i++) {
    const hex = soft[i] === "=" ? soft.slice(i + 1, i + 3) : "";
    if (/^[0-9A-Fa-f]{2}$/.test(hex)) { out.push(parseInt(hex, 16)); i += 2; }
    else out.push(...Buffer.from(soft[i] as string, "latin1"));
  }
  return Buffer.from(out);
}

/** Decodes RFC 2047 encoded words ("=?utf-8?B?...?="), as used in subjects and names. */
export function decodeWords(value: string): string {
  return value
    .replace(/(=\?[^?]+\?[bq]\?[^?]*\?=)\s+(?==\?)/gi, "$1")
    .replace(/=\?([^?*]+)(?:\*[^?]*)?\?([bq])\?([^?]*)\?=/gi, (_, charset: string, kind: string, data: string) => {
      const bytes = kind.toLowerCase() === "b" ? Buffer.from(data, "base64") : quotedPrintable(data.replace(/_/g, " "));
      return decodeBytes(bytes, charset);
    });
}

type Part = { type: string; charset: string; encoding: string; boundary: string; disposition: string; body: string };

function parsePart(source: string): Part {
  const split = source.search(/\r?\n\r?\n/);
  const rawHead = split >= 0 ? source.slice(0, split) : "";
  const body = split >= 0 ? source.slice(split).replace(/^\r?\n\r?\n/, "") : source;
  const head = rawHead.replace(/\r?\n[ \t]+/g, " ");
  const header = (name: string) => new RegExp(`^${name}:\\s*(.*)$`, "im").exec(head)?.[1] ?? "";
  const param = (value: string, name: string) => new RegExp(`;\\s*${name}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, "i").exec(value)?.slice(1).find(Boolean) ?? "";
  const contentType = header("Content-Type");
  return {
    type: (contentType.split(";")[0] || "text/plain").trim().toLowerCase(),
    charset: param(contentType, "charset"),
    encoding: header("Content-Transfer-Encoding").trim().toLowerCase(),
    boundary: param(contentType, "boundary"),
    disposition: header("Content-Disposition").split(";")[0]?.trim().toLowerCase() ?? "",
    body,
  };
}

function decodeBody(part: Part): string {
  const bytes = part.encoding === "base64"
    ? Buffer.from(part.body.replace(/\s+/g, ""), "base64")
    : part.encoding === "quoted-printable" ? quotedPrintable(part.body) : Buffer.from(part.body, "latin1");
  return decodeBytes(bytes, part.charset);
}

/** Finds the best text part in a raw message: text/plain first, else text/html converted to text. */
function bestText(source: string, depth = 0): { plain?: string; html?: string } {
  const part = parsePart(source);
  if (part.disposition === "attachment") return {};
  if (part.type.startsWith("multipart/") && part.boundary && depth < 8) {
    const found: { plain?: string; html?: string } = {};
    const marker = `--${part.boundary}`;
    for (const child of part.body.split(marker).slice(1)) {
      if (child.startsWith("--")) break;
      const inner = bestText(child.replace(/^[ \t]*\r?\n/, ""), depth + 1);
      found.plain ??= inner.plain;
      found.html ??= inner.html;
    }
    return found;
  }
  if (part.type === "text/plain") return { plain: decodeBody(part) };
  if (part.type === "text/html") return { html: decodeBody(part) };
  return {};
}

/** Readable body text from a whole raw message (headers and all). */
export function messageText(source: string): string {
  const { plain, html } = bestText(source);
  if (plain?.trim()) return plain.trim();
  return html ? htmlToText(html) : "";
}
