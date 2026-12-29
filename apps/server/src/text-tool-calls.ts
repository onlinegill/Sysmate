export type TextToolCall = { name: string; arguments: string };

type Value = string | number | boolean;

// Stops at the nearest opening tag, so a broken block can't swallow a good one after it.
const BLOCK = /<tool_call>((?:(?!<tool_call>)[\s\S])*?)<\/tool_call>/g;
const FUNCTION_OPEN = /\s*<function=([\w.-]+)>\s*/y;
const PARAMETER = /<parameter=([\w.-]+)>([\s\S]*?)<\/parameter>\s*/y;
const FUNCTION_CLOSE = /<\/function>\s*$/y;

/** Digits and booleans become JSON values. Digits that a number can't hold exactly stay text. */
const toValue = (raw: string): Value => {
  const value = raw.trim();
  if (value === "true") return true;
  if (value === "false") return false;
  if (!/^\d+$/.test(value) || (value.length > 1 && value.startsWith("0"))) return value;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : value;
};

const parseBlock = (block: string): TextToolCall | undefined => {
  FUNCTION_OPEN.lastIndex = 0;
  const name = FUNCTION_OPEN.exec(block)?.[1];
  if (!name) return undefined;

  const entries: [string, Value][] = [];
  let index = FUNCTION_OPEN.lastIndex;
  for (;;) {
    PARAMETER.lastIndex = index;
    const match = PARAMETER.exec(block);
    if (!match) break;
    const [, key, value] = match as unknown as [string, string, string];
    // A second opening tag means this parameter was never closed.
    if (value.includes("<parameter=")) return undefined;
    entries.push([key, toValue(value)]);
    index = PARAMETER.lastIndex;
  }

  FUNCTION_CLOSE.lastIndex = index;
  if (!FUNCTION_CLOSE.test(block)) return undefined;
  // fromEntries keeps a key like __proto__ as plain data.
  return { name, arguments: JSON.stringify(Object.fromEntries(entries)) };
};

/** Recovers tool calls a model wrote as text. This only parses, callers must still check each call. */
export function extractTextToolCalls(content: string): { text: string; calls: TextToolCall[] } {
  const calls: TextToolCall[] = [];
  const text = content.replace(BLOCK, (whole: string, block: string) => {
    const call = parseBlock(block);
    if (!call) return whole;
    calls.push(call);
    return "";
  });
  return { text: calls.length ? text.trim() : content, calls };
}
