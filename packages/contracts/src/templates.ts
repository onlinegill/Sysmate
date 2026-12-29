/**
 * Bot and watch templates: a small JSON file the owner can download, keep, or hand to a friend.
 *
 * Two rules matter. Only an explicit allow-list of fields leaves the machine (never ids,
 * profile ids, timestamps, or an "always allow" grant), and every string is scrubbed for
 * contact details and credentials before it is written. An imported template never grants
 * approvals: those stay off until the owner turns them on for the new bot or watch.
 */

export type TemplateKind = "bot" | "watch";

export type TemplateFile = {
  format: "sysmate-template";
  version: 1;
  kind: TemplateKind;
  name: string;
  exportedAt: string;
  data: Record<string, unknown>;
};

/** Fields a template may carry. Approval-granting flags and identity are deliberately absent. */
const BOT_FIELDS = ["name", "jobTitle", "signature", "instructions", "model", "tools", "icon", "color"] as const;
const WATCH_FIELDS = [
  "name", "condition", "action", "fireWhen", "checkModel", "notifyTelegram",
  "intervalMinutes", "maxChecks", "stopOnFire", "source", "confirmations",
] as const;

/** Patterns replaced before anything is written to disk. Order matters: URL credentials first. */
const RULES: { pattern: RegExp; replacement: string }[] = [
  { pattern: /(https?:\/\/)[^\s/@]+:[^\s/@]+@/g, replacement: "$1[credentials removed]@" },
  { pattern: /([\?&](?:token|key|api_key|apikey|secret|password|passwd|auth|access_token|bearer)=)[^&\s"']+/gi, replacement: "$1[removed]" },
  { pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, replacement: "[email removed]" },
  { pattern: /\+\d[\d\s().-]{6,}\d/g, replacement: "[phone removed]" },
  { pattern: /\b(?:sk-|ghp_|gho_|ghu_|ghs_|ghr_|xox[baprs]-|AIza)[A-Za-z0-9_-]{12,}\b/g, replacement: "[key removed]" },
  { pattern: /\bBearer\s+[A-Za-z0-9._-]{12,}/g, replacement: "Bearer [removed]" },
  { pattern: /\b[A-Fa-f0-9]{32,}\b/g, replacement: "[value removed]" },
];

/** Redacts contact details and credentials in one string. Returns how many were removed. */
export const scrubText = (value: string): { text: string; redactions: number } => {
  let text = value;
  let redactions = 0;
  for (const rule of RULES) {
    const matches = text.match(rule.pattern);
    redactions += matches?.length ?? 0;
    text = text.replace(rule.pattern, rule.replacement);
  }
  return { text, redactions };
};

const scrubValue = (value: unknown): { value: unknown; redactions: number } => {
  if (typeof value === "string") {
    const result = scrubText(value);
    return { value: result.text, redactions: result.redactions };
  }
  if (Array.isArray(value)) {
    let redactions = 0;
    const items = value.map((entry) => {
      const result = scrubValue(entry);
      redactions += result.redactions;
      return result.value;
    });
    return { value: items, redactions };
  }
  if (value && typeof value === "object") {
    let redactions = 0;
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      const result = scrubValue(entry);
      redactions += result.redactions;
      out[key] = result.value;
    }
    return { value: out, redactions };
  }
  return { value, redactions: 0 };
};

/** Builds a shareable template from a bot or watch. */
export const buildTemplate = (kind: TemplateKind, item: Record<string, unknown>): { file: TemplateFile; redactions: number } => {
  const fields = kind === "bot" ? BOT_FIELDS : WATCH_FIELDS;
  const picked: Record<string, unknown> = {};
  for (const field of fields) if (Object.hasOwn(item, field)) picked[field] = item[field];
  const scrubbed = scrubValue(picked);
  return {
    file: {
      format: "sysmate-template",
      version: 1,
      kind,
      name: typeof item.name === "string" ? item.name : kind,
      exportedAt: new Date().toISOString(),
      data: scrubbed.value as Record<string, unknown>,
    },
    redactions: scrubbed.redactions,
  };
};

/** Reads and validates a template, returning only the allow-listed fields. Throws in plain words. */
export const parseTemplate = (text: string, kind: TemplateKind): Record<string, unknown> => {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("That file is not a Sysmate template (it is not JSON).");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("That file is not a Sysmate template.");
  const file = raw as Partial<TemplateFile>;
  if (file.format !== "sysmate-template" || file.version !== 1) {
    throw new Error("That file is not a Sysmate template, or it was made by a newer version of Sysmate.");
  }
  if (file.kind !== kind) throw new Error(`That template is for a ${file.kind}, not a ${kind}.`);
  if (!file.data || typeof file.data !== "object" || Array.isArray(file.data)) throw new Error("That template has no data.");
  const fields = kind === "bot" ? BOT_FIELDS : WATCH_FIELDS;
  const out: Record<string, unknown> = {};
  for (const field of fields) if (Object.hasOwn(file.data, field)) out[field] = file.data[field];
  const name = typeof out.name === "string" && out.name.trim() ? out.name.trim().slice(0, 100) : `Imported ${kind}`;
  out.name = `${name} (imported)`;
  return out;
};

/** A safe filename for the download. */
export const templateFilename = (kind: TemplateKind, name: string): string =>
  `sysmate-${kind}-${name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 60) || kind}.json`;
