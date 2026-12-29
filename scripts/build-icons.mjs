#!/usr/bin/env node
/* Builds apps/web/public/icons.svg from Lucide. The sprite is committed, so nothing loads from outside.
   Change an icon here, then run: node scripts/build-icons.mjs */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const FROM = "apps/web/node_modules/lucide-static/icons";
const MAP = {
  grid: "layout-grid", terminal: "square-terminal", folder: "folder", file: "file-text", plus: "plus", arrow: "arrow-right",
  chevron: "chevron-right", back: "chevron-left", bolt: "zap", spark: "sparkles", sun: "sun-medium", moon: "moon",
  refresh: "refresh-cw", menu: "menu", close: "x", play: "play", stop: "square", mail: "mail", calendar: "calendar",
  mic: "mic", send: "arrow-up", activity: "activity", cpu: "cpu", lock: "lock-keyhole", logout: "log-out", check: "check",
  alert: "triangle-alert", download: "download", edit: "pencil", clock: "alarm-clock", help: "circle-help", home: "house",
  chat: "message-circle", search: "search", globe: "globe", chart: "chart-column", users: "users-round", bot: "bot",
  book: "book-open", layers: "layers", eraser: "eraser", trash: "trash-2", gear: "settings-2", bell: "bell", plug: "plug",
  expand: "maximize-2", shrink: "minimize-2", work: "briefcase-business", memory: "brain", skills: "graduation-cap",
  mcp: "blocks", heartbeat: "heart-pulse", backup: "archive", keyboard: "keyboard", voice: "audio-lines", accounts: "user-round",
  summarizer: "scroll-text", models: "microchip", paint: "palette", telegram: "send", server: "server", copy: "copy",
};
const old = readFileSync("apps/web/public/icons.svg", "utf8");
const keep = old.match(/<symbol id="i-sysmate"[\s\S]*?<\/symbol>/)?.[0] ?? "";
const symbols = Object.entries(MAP).map(([id, name]) => {
  const body = readFileSync(join(FROM, `${name}.svg`), "utf8").replace(/<!--[\s\S]*?-->/g, "").match(/<svg[^>]*>([\s\S]*)<\/svg>/)[1].replace(/\s*\n\s*/g, "");
  return `  <symbol id="i-${id}" viewBox="0 0 24 24">${body}</symbol>`;
});
writeFileSync("apps/web/public/icons.svg", `<svg xmlns="http://www.w3.org/2000/svg">\n${symbols.join("\n")}\n  ${keep}\n</svg>\n`);
console.log(`${symbols.length} icons`);
