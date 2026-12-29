import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { Icon } from "./icon";

// Code, bold, a [label](link), a bare link, then *italic*. A bare link stops before the
// punctuation that usually ends the sentence it sits in.
const INLINE = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>"']*[^\s<>"'.,;:!?)\]])|(?<![\w*])\*([^*\s][^*\n]*?)\*(?![\w*])/g;

function inline(text: string): ComponentChildren[] {
  const parts: ComponentChildren[] = [];
  let position = 0;
  for (const match of text.matchAll(INLINE)) {
    parts.push(text.slice(position, match.index));
    if (match[1]) parts.push(<code>{match[1].slice(1, -1)}</code>);
    else if (match[2]) parts.push(<strong>{match[2].slice(2, -2)}</strong>);
    else if (match[4]) parts.push(<a href={match[4]} target="_blank" rel="noreferrer noopener">{match[3]}</a>);
    else if (match[5]) parts.push(<a href={match[5]} target="_blank" rel="noreferrer noopener">{match[5]}</a>);
    else parts.push(<em>{match[6]}</em>);
    position = match.index + match[0].length;
  }
  parts.push(text.slice(position));
  return parts;
}

const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const HR_LINE = /^\s*(-{3,}|\*{3,}|_{3,})\s*$/;
const UNORDERED_ITEM = /^\s*[-*] /;
const ORDERED_ITEM = /^\s*\d+\. /;
const cells = (line: string) => line.trim().replace(/^\||\|$/g, "").split("|").map((cell) => cell.trim());

function CodeBlock({ code, lang }: { code: string; lang: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number>();
  useEffect(() => () => clearTimeout(timer.current), []);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard blocked in insecure context.
    }
  };

  return (
    <div class="chat-code-wrap">
      <div class="chat-code-head">
        <span class="chat-code-lang">{lang || "code"}</span>
        <button
          type="button"
          class="chat-code-copy"
          aria-label={copied ? "Copied code" : "Copy code"}
          onClick={() => void copy()}
        >
          <Icon name={copied ? "check" : "copy"} />
          <span>{copied ? "Copied" : "Copy"}</span>
        </button>
      </div>
      <pre class="chat-code-block"><code>{code}</code></pre>
    </div>
  );
}

/** Renders text through Preact only, so model output can never become live HTML. */
export function Markdown({ text }: { text: string }) {
  const blocks: ComponentChildren[] = [];
  const lines = text.split("\n");
  let index = 0;

  while (index < lines.length) {
    const line = lines[index] as string;
    if (line.startsWith("```")) {
      const lang = line.slice(3).trim().split(/\s+/)[0] ?? "";
      const code: string[] = [];
      index += 1;
      while (index < lines.length && !lines[index]?.startsWith("```")) {
        code.push(lines[index] as string);
        index += 1;
      }
      index += 1;
      blocks.push(<CodeBlock code={code.join("\n")} lang={lang} />);
    } else if (TABLE_ROW.test(line) && TABLE_RULE.test(lines[index + 1] ?? "")) {
      // A table: header, rule, rows. It sits in a box that scrolls sideways, so a wide one
      // never pushes the message off a phone screen.
      const head = cells(line);
      const rows: string[][] = [];
      index += 2;
      while (index < lines.length && TABLE_ROW.test(lines[index] as string)) {
        rows.push(cells(lines[index] as string));
        index += 1;
      }
      blocks.push(
        <div class="chat-table-wrap">
          <table>
            <thead><tr>{head.map((cell) => <th>{inline(cell)}</th>)}</tr></thead>
            <tbody>{rows.map((row) => <tr>{head.map((_, column) => <td>{inline(row[column] ?? "")}</td>)}</tr>)}</tbody>
          </table>
        </div>,
      );
    } else if (HR_LINE.test(line)) {
      blocks.push(<hr />);
      index += 1;
    } else if (/^#{1,4} /.test(line)) {
      blocks.push(<h3>{inline(line.replace(/^#+ /, ""))}</h3>);
      index += 1;
    } else if (UNORDERED_ITEM.test(line) || ORDERED_ITEM.test(line)) {
      const ordered = ORDERED_ITEM.test(line);
      const matcher = ordered ? ORDERED_ITEM : UNORDERED_ITEM;
      const items: string[] = [];
      while (index < lines.length && matcher.test(lines[index] as string)) {
        items.push((lines[index] as string).replace(matcher, ""));
        index += 1;
      }
      const list = items.map((item) => <li>{inline(item)}</li>);
      blocks.push(ordered ? <ol>{list}</ol> : <ul>{list}</ul>);
    } else if (line.startsWith("> ")) {
      const quoteLines: string[] = [];
      while (index < lines.length && (lines[index] as string).startsWith("> ")) {
        quoteLines.push((lines[index] as string).slice(2));
        index += 1;
      }
      blocks.push(<blockquote>{inline(quoteLines.join("\n"))}</blockquote>);
    } else if (!line.trim()) {
      index += 1;
    } else {
      const paragraph: string[] = [];
      while (
        index < lines.length
        && lines[index]?.trim()
        && !/^(```|#{1,4} |> )/.test(lines[index] as string)
        && !UNORDERED_ITEM.test(lines[index] as string)
        && !ORDERED_ITEM.test(lines[index] as string)
        && !HR_LINE.test(lines[index] as string)
        && !(paragraph.length > 0 && TABLE_ROW.test(lines[index] as string) && TABLE_RULE.test(lines[index + 1] ?? ""))
      ) {
        paragraph.push(lines[index] as string);
        index += 1;
      }
      blocks.push(<p>{inline(paragraph.join("\n"))}</p>);
    }
  }
  return <>{blocks}</>;
}
