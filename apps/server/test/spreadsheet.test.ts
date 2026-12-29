import assert from "node:assert/strict";
import { deflateRawSync } from "node:zlib";
import { describe, test } from "node:test";
import { readSpreadsheet, unzip } from "../src/spreadsheet.js";

/** A minimal zip writer: local entries, then the central directory and its end record, as
 *  real files have. `streamed` writes sizes only in the directory (bit 3), as streaming
 *  writers do, so the local headers say 0. */
const zip = (parts: [string, string | Buffer][], { streamed = false, raw = false } = {}) => {
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of parts) {
    const plain = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
    const payload = raw && Buffer.isBuffer(content) ? content : deflateRawSync(plain);
    const nameBytes = Buffer.from(name, "utf8");
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(streamed ? 0x08 : 0, 6);
    header.writeUInt16LE(8, 8); // deflate
    header.writeUInt32LE(streamed ? 0 : payload.length, 18);
    header.writeUInt32LE(streamed ? 0 : plain.length, 22);
    header.writeUInt16LE(nameBytes.length, 26);
    header.writeUInt16LE(0, 28);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(payload.length, 20);
    entry.writeUInt32LE(plain.length, 24);
    entry.writeUInt16LE(nameBytes.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, nameBytes);
    chunks.push(header, nameBytes, payload);
    offset += 30 + nameBytes.length + payload.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(parts.length, 8);
  end.writeUInt16LE(parts.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, directory, end]);
};

const workbook = `<workbook><sheets><sheet name="Numbers" sheetId="1" r:id="rId1"/><sheet name="Notes" sheetId="2" r:id="rId2"/></sheets></workbook>`;
const rels = `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>`;
const sharedStrings = `<sst><si><t>Cobalt grades</t></si><si><t>2,341 units</t></si></sst>`;
const numbers = `<worksheet><sheetData><row><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1"><v>42</v></c></row><row><c r="A2" t="str"><v>pb &amp; co</v></c><c r="C2" t="b"><v>1</v></c><c r="D2"><f>1+1</f><v>2</v></c></row></sheetData></worksheet>`;
const notes = `<worksheet><sheetData><row><c><v>half</v></c></row></sheetData></worksheet>`;

describe("Spreadsheet reader", () => {
  const file = zip([
    ["[Content_Types].xml", "<Types/>"],
    ["xl/workbook.xml", workbook],
    ["xl/_rels/workbook.xml.rels", rels],
    ["xl/sharedStrings.xml", sharedStrings],
    ["xl/worksheets/sheet1.xml", numbers],
    ["xl/worksheets/sheet2.xml", notes],
  ]);

  test("unpackages and reads both sheets, with shared strings, formulas and booleans", () => {
    const sheet = readSpreadsheet(file);
    assert.deepEqual(sheet.sheets, ["Numbers", "Notes"]);
    assert.match(sheet.text, /Cobalt grades/);
    assert.match(sheet.text, /2,341 units/);
    assert.match(sheet.text, /42/);
    assert.match(sheet.text, /pb & co/);
    assert.match(sheet.text, /TRUE/);
    const notesSheet = readSpreadsheet(file, "Notes");
    assert.match(notesSheet.text, /half/);
    assert.throws(() => readSpreadsheet(file, "Missing"), /No sheet named "Missing"/);
  });

  test("rejects things that are not spreadsheets", () => {
    assert.throws(() => readSpreadsheet(Buffer.from("not a zip")), /does not look like an .xlsx/);
    const bad = zip([["xl/workbook.xml", "<workbook><sheets/></workbook>"]]);
    assert.throws(() => readSpreadsheet(bad), /no sheets/);
  });

  test("CSV reads as rows with quoted commas intact", () => {
    const sheet = readSpreadsheet(Buffer.from('name,note\n"a,b","say ""hi"""\nplain,2\n'), undefined, "plan.csv");
    assert.match(sheet.text, /a,b/);
    assert.match(sheet.text, /say "hi"/);
    assert.match(sheet.text, /plain/);
  });

  test("a streamed spreadsheet (sizes only in its directory) reads like any other", () => {
    const streamed = zip([
      ["xl/workbook.xml", workbook],
      ["xl/_rels/workbook.xml.rels", rels],
      ["xl/sharedStrings.xml", sharedStrings],
      ["xl/worksheets/sheet1.xml", numbers],
      ["xl/worksheets/sheet2.xml", notes],
    ], { streamed: true });
    assert.match(readSpreadsheet(streamed).text, /Cobalt grades/);
    assert.ok(unzip(streamed).every((entry) => entry.data.length > 0));
  });

  test("empty self-closing cells and rows keep every value in its own column and row", () => {
    const sheet = `<worksheet><sheetData><row r="1"><c r="A1" s="2"/><c r="B1" t="s"><v>0</v></c><c r="C1" s="3"/><c r="D1"><v>7</v></c></row><row r="2"/><row r="3"><c r="A3"><v>9</v></c></row></sheetData></worksheet>`;
    const file = zip([
      ["xl/workbook.xml", `<workbook><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>`],
      ["xl/_rels/workbook.xml.rels", `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`],
      ["xl/sharedStrings.xml", sharedStrings],
      ["xl/worksheets/sheet1.xml", sheet],
    ]);
    const lines = readSpreadsheet(file).text.split("\n").slice(1).map((line) => line.split("|").map((cell) => cell.trim()));
    assert.deepEqual(lines[0], ["", "Cobalt grades", "", "7"], "B holds the shared string, D the number");
    assert.deepEqual(lines[1], ["9"], "the empty row does not swallow row 3");
  });

  test("a sheet that inflates past the cap is refused, not read into memory", () => {
    const bomb = Buffer.alloc(80 * 1024 * 1024, 0x20); // 80 MB of spaces packs to under 100 KB
    const file = zip([["xl/workbook.xml", workbook], ["xl/worksheets/sheet1.xml", bomb]]);
    assert.ok(file.length < 1024 * 1024);
    assert.throws(() => unzip(file), /too large to read here, or damaged/);
  });

  test("a CSV's byte-order mark is not part of its first header", () => {
    const sheet = readSpreadsheet(Buffer.from("\uFEFFName,Units\nCobalt,4\n"), undefined, "export.csv");
    assert.match(sheet.text.split("\n")[1] ?? "", /^Name /);
  });
});
