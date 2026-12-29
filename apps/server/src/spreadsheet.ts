import { inflateRawSync } from "node:zlib";

/**
 * The `spreadsheet_read` tool's reader: .xlsx to text with no external
 * dependencies. A spreadsheet is a zip of XML parts; Node's zlib undoes the
 * compression, and workbook / sheet XML is machine-generated enough for
 * careful regular expressions. Zero dependencies means no advisories on the
 * read path (SheetJS on npm currently ships two high-severity ones).
 */

type Entry = { name: string; method: number; data: Buffer };

const xmlDecode = (value: string): string =>
  value.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCodePoint(parseInt(hex, 16))).replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(parseInt(dec, 10)));

const tabDecode = (value: string): string => value.replace(/\\[rn]/g, " ");

/** Most a sheet part may inflate to. A 2 MB file that claims gigabytes is a zip bomb. */
const MAX_INFLATED = 64 * 1024 * 1024;

/** Unpackages a zip from its central directory, which always records each part's real size
 *  and place. (Local headers do not when a writer streams the file, as many exports do.)
 *  Only stored and deflated parts, which is all a spreadsheet uses. */
export function unzip(input: Buffer): Entry[] {
  if (!Buffer.isBuffer(input) || input.length < 22 || input.readUInt32LE(0) !== 0x04034b50) {
    throw new Error("That does not look like an .xlsx file.");
  }
  // The end record sits in the last 22 bytes plus an optional comment of up to 64 KB.
  let end = -1;
  for (let at = input.length - 22; at >= Math.max(0, input.length - 22 - 0xffff); at -= 1) {
    if (input.readUInt32LE(at) === 0x06054b50) { end = at; break; }
  }
  if (end < 0) throw new Error("That spreadsheet is damaged: its table of contents is missing.");
  const count = input.readUInt16LE(end + 10);
  let offset = input.readUInt32LE(end + 16);
  const entries: Entry[] = [];
  let total = 0;
  for (let index = 0; index < count; index += 1) {
    if (offset + 46 > input.length || input.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error("That spreadsheet is damaged: its table of contents does not add up.");
    }
    const method = input.readUInt16LE(offset + 10);
    const compressedSize = input.readUInt32LE(offset + 20);
    const nameLength = input.readUInt16LE(offset + 28);
    const extraLength = input.readUInt16LE(offset + 30);
    const commentLength = input.readUInt16LE(offset + 32);
    const local = input.readUInt32LE(offset + 42);
    const name = input.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
    offset += 46 + nameLength + extraLength + commentLength;
    if (name.endsWith("/")) continue;
    if (local + 30 > input.length || input.readUInt32LE(local) !== 0x04034b50) {
      throw new Error("That spreadsheet is damaged: a part is not where it should be.");
    }
    const dataStart = local + 30 + input.readUInt16LE(local + 26) + input.readUInt16LE(local + 28);
    const raw = input.subarray(dataStart, dataStart + compressedSize);
    let data: Buffer;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) {
      try {
        data = inflateRawSync(raw, { maxOutputLength: MAX_INFLATED - total });
      } catch {
        throw new Error("That spreadsheet is too large to read here, or damaged.");
      }
    } else throw new Error("That spreadsheet uses a compression the reader cannot undo.");
    total += data.length;
    entries.push({ name, method, data });
  }
  return entries;
}

const entry = (entries: Entry[], name: string): string | undefined => {
  const found = entries.find((item) => item.name.replace(/^\/+/, "") === name.replace(/^\/+/, ""));
  return found?.data.toString("utf8");
};

/** The sheet's own workbook part: names in order, with their rel ids. */
const sheetNames = (workbookXml: string, relsXml: string | undefined): { name: string; target: string }[] => {
  const rels = new Map<string, string>();
  for (const match of relsXml?.matchAll(/<Relationship\b[^>]*\bId="([^"]+)"[^>]*\bTarget="([^"]+)"/g) ?? []) {
    rels.set(match[1]!, xmlDecode(match[2]!));
  }
  const sheets: { name: string; target: string }[] = [];
  for (const match of workbookXml.matchAll(/<sheet\b[^>]*\bname="([^"]+)"[^>]*\br:id="([^"]+)"/g)) {
    const target = rels.get(match[2]!);
    if (!target) continue;
    sheets.push({ name: xmlDecode(match[1]!), target: target.startsWith("/") ? target.slice(1) : `xl/${target.replace(/^\.\//, "")}` });
  }
  return sheets;
};

const sharedStrings = (xml: string | undefined): string[] =>
  xml
    ? [...xml.matchAll(/<si>(?:[\s\S]*?)<\/si>/g)].map((match) =>
      xmlDecode([...match[0].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((part) => part[1] ?? "").join("")))
    : [];

/** The column of a cell reference ("B12" → 1), so gaps stay gaps. */
const columnOf = (attrs: string): number | undefined => {
  const ref = /\br="([A-Z]+)\d+"/.exec(attrs)?.[1];
  if (!ref) return undefined;
  let column = 0;
  for (const letter of ref) column = column * 26 + (letter.charCodeAt(0) - 64);
  return column - 1;
};

/** One worksheet's grid, as rows of cell text. */
const grid = (xml: string, strings: string[], maxRows: number, maxCols: number): string[][] => {
  const rows: string[][] = [];
  // Rows, like cells, may be empty and self-closing (`<row r="5"/>`).
  for (const rowMatch of xml.matchAll(/<row\b[^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    if (rows.length >= maxRows) break;
    const cells: string[] = [];
    let cursor = 0;
    // A cell is either `<c …>value</c>` or an empty, self-closing `<c …/>` (a styled blank).
    for (const cell of (rowMatch[1] ?? "").matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const column = columnOf(cell[1] ?? "") ?? cursor;
      if (column >= maxCols) break;
      while (cells.length < column) cells.push("");
      const attrs = cell[1] ?? "";
      const body = cell[2] ?? "";
      const type = /t="([^"]+)"/.exec(attrs)?.[1];
      const value = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1] ?? "";
      const inline = /<t[^>]*>([\s\S]*?)<\/t>/.exec(body)?.[1] ?? "";
      let text: string;
      if (type === "s") text = strings[Number(value)] ?? "";
      else if (inline) text = xmlDecode(inline);
      else if (type === "b") text = value === "1" ? "TRUE" : "FALSE";
      else text = xmlDecode(value);
      cells[column] = text.replace(/\s+/g, " ").trim();
      cursor = column + 1;
    }
    while (cells.length && !cells[cells.length - 1]) cells.pop();
    if (cells.some((cell) => cell)) rows.push(cells);
  }
  return rows;
};

export type Spreadsheet = { sheets: string[]; text: string };

/** Reads one sheet (or the first) of an .xlsx or .csv into table text. */
export function readSpreadsheet(bytes: Buffer, sheetName?: string, extension = ".xlsx"): Spreadsheet {
  if (extension.toLowerCase().endsWith(".csv")) {
    // Excel's "CSV UTF-8" starts with a byte-order mark; it is not part of the first cell.
    const rows = parseCsv(bytes.toString("utf8").replace(/^\uFEFF/, ""));
    return { sheets: ["CSV"], text: render(rows, "CSV", 200, 30) };
  }
  const entries = unzip(bytes);
  const workbook = entry(entries, "xl/workbook.xml");
  if (!workbook) throw new Error("That does not look like an .xlsx file.");
  const sheets = sheetNames(workbook, entry(entries, "xl/_rels/workbook.xml.rels"));
  if (!sheets.length) throw new Error("That spreadsheet has no sheets to read.");
  const sheet = sheetName
    ? sheets.find((candidate) => candidate.name.toLowerCase() === sheetName.toLowerCase())
    : sheets[0];
  if (!sheet) throw new Error(`No sheet named "${sheetName}". Sheets: ${sheets.map((candidate) => candidate.name).join(", ")}`);
  const xml = entry(entries, sheet.target);
  if (!xml) throw new Error(`Sheet "${sheet.name}" could not be read.`);
  return { sheets: sheets.map((candidate) => candidate.name), text: render(grid(xml, sharedStrings(entry(entries, "xl/sharedStrings.xml")), 200, 30), sheet.name, 200, 30) };
}

/** Small comma-separated reader: quotes, doubled quotes, embedded newlines. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]!;
    if (quoted) {
      if (char === '"') {
        if (text[i + 1] === '"') { cell += '"'; i += 1; }
        else quoted = false;
      } else cell += char;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === ",") { row.push(cell.trim()); cell = ""; }
    else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[i + 1] === "\n") i += 1;
      row.push(cell.trim()); cell = "";
      if (row.some((item) => item)) rows.push(row);
      row = [];
    } else cell += char;
  }
  row.push(cell.trim());
  if (row.some((item) => item)) rows.push(row);
  return rows.slice(0, 200).map((items) => items.slice(0, 30));
}

function render(rows: string[][], sheetName: string, maxRows: number, maxCols: number): string {
  if (!rows.length) return `Sheet "${sheetName}" looks empty.`;
  const lines = rows.slice(0, maxRows).map((row) => row.slice(0, maxCols));
  const widths = Array.from({ length: maxCols }, (_, column) =>
    Math.min(40, Math.max(3, ...lines.map((row) => (row[column] ?? "").length))));
  const format = (row: string[]) =>
    row.map((cell, column) => (cell ?? "").slice(0, widths[column]).padEnd(widths[column]!, " ")).join(" | ").trimEnd();
  const header = `Sheet "${sheetName}" (${rows.length} rows, ${Math.max(...rows.map((row) => row.length))} columns).`;
  return [header, ...lines.map(format)].join("\n");
}
