import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { extractTextToolCalls } from "../src/text-tool-calls.js";

const args = (content: string, index = 0) =>
  JSON.parse(extractTextToolCalls(content).calls[index]?.arguments ?? "null") as unknown;

describe("extractTextToolCalls", () => {
  test("recovers the form qwen wrote on staging", () => {
    const { text, calls } = extractTextToolCalls(
      "<tool_call>\n<function=browser_read>\n<parameter=url>\nhttps://news.google.com/rss/articles/a?x=1&y=2\n</parameter>\n</function>\n</tool_call>\n"
      + "<tool_call>\n<function=browser_read>\n<parameter=url>\nhttps://example.com/b\n</parameter>\n</function>\n</tool_call>",
    );
    assert.equal(text, "");
    assert.deepEqual(calls, [
      { name: "browser_read", arguments: JSON.stringify({ url: "https://news.google.com/rss/articles/a?x=1&y=2" }) },
      { name: "browser_read", arguments: JSON.stringify({ url: "https://example.com/b" }) },
    ]);
  });

  test("tolerates a single line and spaces between tags", () => {
    const { text, calls } = extractTextToolCalls(
      "<tool_call> <function=browser_read> <parameter=url> https://example.com </parameter> </function> </tool_call>",
    );
    assert.equal(text, "");
    assert.deepEqual(calls, [{ name: "browser_read", arguments: '{"url":"https://example.com"}' }]);
  });

  test("reads several parameters and a call with none", () => {
    assert.deepEqual(
      args("<tool_call><function=write_file><parameter=path>a.txt</parameter><parameter=content>line 1\nline 2</parameter></function></tool_call>"),
      { path: "a.txt", content: "line 1\nline 2" },
    );
    assert.deepEqual(extractTextToolCalls("<tool_call><function=browser_tabs></function></tool_call>").calls, [
      { name: "browser_tabs", arguments: "{}" },
    ]);
  });

  test("keeps the text around a call", () => {
    const { text, calls } = extractTextToolCalls(
      "Let me look.\n<tool_call><function=f></function></tool_call>\nBack soon.",
    );
    assert.equal(calls.length, 1);
    assert.equal(text, "Let me look.\n\nBack soon.");
  });

  test("converts digits and booleans", () => {
    assert.deepEqual(
      args("<tool_call><function=f><parameter=ref>12</parameter><parameter=pixels> 0 </parameter><parameter=a>true</parameter><parameter=b>false</parameter></function></tool_call>"),
      { ref: 12, pixels: 0, a: true, b: false },
    );
  });

  test("leaves anything else as text", () => {
    assert.deepEqual(
      args("<tool_call><function=f><parameter=a>-1</parameter><parameter=b>1.5</parameter><parameter=c>12px</parameter><parameter=d>True</parameter><parameter=e></parameter></function></tool_call>"),
      { a: "-1", b: "1.5", c: "12px", d: "True", e: "" },
    );
  });

  test("keeps digits a number would change", () => {
    assert.deepEqual(
      args("<tool_call><function=f><parameter=a>12345678901234567890</parameter><parameter=b>007</parameter></function></tool_call>"),
      { a: "12345678901234567890", b: "007" },
    );
  });

  test("escapes values into valid JSON", () => {
    const value = 'say "hi"\\ <b>\ttab';
    assert.deepEqual(args(`<tool_call><function=f><parameter=a>${value}</parameter></function></tool_call>`), { a: value });
  });

  test("keeps a __proto__ parameter as plain data", () => {
    const { calls } = extractTextToolCalls(
      "<tool_call><function=f><parameter=__proto__>x</parameter></function></tool_call>",
    );
    assert.equal(calls[0]?.arguments, '{"__proto__":"x"}');
    assert.equal(({} as { polluted?: string }).polluted, undefined);
  });

  test("leaves plain text alone, exact spacing included", () => {
    const content = "  Nothing to do here.\n\n";
    assert.deepEqual(extractTextToolCalls(content), { text: content, calls: [] });
    assert.deepEqual(extractTextToolCalls(""), { text: "", calls: [] });
  });

  for (const [name, content] of [
    ["unterminated block", "<tool_call><function=f><parameter=a>1</parameter></function>"],
    ["missing function close", "<tool_call><function=f><parameter=a>1</parameter></tool_call>"],
    ["unclosed parameter", "<tool_call><function=f><parameter=a>1</function></tool_call>"],
    ["parameter run into the next", "<tool_call><function=f><parameter=a>1<parameter=b>2</parameter></function></tool_call>"],
    ["no function", "<tool_call>hello</tool_call>"],
    ["empty block", "<tool_call></tool_call>"],
    ["bad function name", "<tool_call><function=a b></function></tool_call>"],
    ["stray text inside", "<tool_call><function=f>oops<parameter=a>1</parameter></function></tool_call>"],
    ["text after the function", "<tool_call><function=f></function>oops</tool_call>"],
    ["JSON body form", '<tool_call>{"name":"f","arguments":{}}</tool_call>'],
    ["stray close", "</tool_call>"],
  ] as const) {
    test(`leaves a malformed block in the text: ${name}`, () => {
      assert.deepEqual(extractTextToolCalls(content), { text: content, calls: [] });
    });
  }

  test("a broken block does not cost the good one beside it", () => {
    const broken = "<tool_call><function=a><parameter=x>1";
    const good = "<tool_call><function=b></function></tool_call>";
    assert.deepEqual(extractTextToolCalls(`${broken}\n${good}`), {
      text: broken,
      calls: [{ name: "b", arguments: "{}" }],
    });
    assert.deepEqual(extractTextToolCalls(`${good}\n<tool_call>oops</tool_call>`), {
      text: "<tool_call>oops</tool_call>",
      calls: [{ name: "b", arguments: "{}" }],
    });
  });

  test("gives the same result on repeated calls and stays fast on hostile input", () => {
    const content = "<tool_call><function=f></function></tool_call>";
    assert.equal(extractTextToolCalls(content).calls.length, 1);
    assert.equal(extractTextToolCalls(content).calls.length, 1);

    const started = Date.now();
    const hostile = `${"<tool_call>".repeat(50_000)}${"<parameter=a>".repeat(50_000)}`;
    assert.equal(extractTextToolCalls(hostile).text, hostile);
    assert.ok(Date.now() - started < 2000);
  });
});
