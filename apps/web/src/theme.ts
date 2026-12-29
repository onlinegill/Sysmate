import type { BackgroundId, ThemeId } from "@sysmate/contracts";

const STORAGE_KEY = "sysmate.theme";
const BACKGROUND_STORAGE_KEY = "sysmate.background";

export const THEMES: { id: ThemeId; name: string; swatch: string }[] = [
  { id: "dark", name: "Violet Dark", swatch: "#ac9cf4" },
  { id: "light", name: "Violet Light", swatch: "#7462c1" },
  { id: "graphite", name: "Graphite", swatch: "#1f1f21" },
  { id: "daylight", name: "Daylight", swatch: "#ffffff" },
  { id: "midnight", name: "Midnight", swatch: "#1b2a4a" },
  { id: "aurora", name: "Aurora", swatch: "#123c2e" },
  { id: "rose", name: "Rose", swatch: "#f4d4dd" },
  { id: "paper", name: "Paper", swatch: "#f1e7d5" },
  { id: "dispatch", name: "Dispatch", swatch: "#1d4ed8" },
  { id: "orchard", name: "Orchard", swatch: "#f5a524" },
  { id: "coast", name: "Coast", swatch: "#0e7d7b" },
  { id: "sage", name: "Sage", swatch: "#5f7d4f" },
  { id: "lilac", name: "Lilac", swatch: "#8a6fd6" },
  { id: "studio", name: "Studio", swatch: "#c98a2e" },
];

/** The background washes offered in Appearance, keyed by the setting value. */
export const BACKGROUNDS: { id: BackgroundId; name: string; swatch: string }[] = [
  { id: "plain", name: "Plain", swatch: "linear-gradient(135deg, #ccc, #aaa)" },
  { id: "aurora", name: "Aurora", swatch: "linear-gradient(135deg, #b6a6ff, #79d6ff)" },
  { id: "dusk", name: "Dusk", swatch: "linear-gradient(135deg, #f5b98a, #e086a8)" },
  { id: "mint", name: "Mint", swatch: "linear-gradient(135deg, #9ce8d2, #7fd0e8)" },
  { id: "peach", name: "Peach", swatch: "linear-gradient(135deg, #ffd9b0, #ffb3a5)" },
  { id: "indigo", name: "Indigo", swatch: "linear-gradient(135deg, #8aa0e8, #b59ae8)" },
  { id: "speckle", name: "Speckle", swatch: "repeating-radial-gradient(#999 0 1px, transparent 1px 4px)" },
];

const isTheme = (value: unknown): value is ThemeId =>
  THEMES.some((theme) => theme.id === value);

export const LIGHT_THEMES = new Set<ThemeId>(["light", "daylight", "rose", "paper", "dispatch", "orchard", "coast", "sage", "lilac", "studio"]);
/** These two are the base light/dark looks; the rest carry their own palette. */
const NO_PALETTE = new Set<ThemeId>(["dark", "light"]);

export function applyTheme(theme: ThemeId) {
  const root = document.documentElement;
  root.dataset.theme = LIGHT_THEMES.has(theme) ? "light" : "dark";
  if (NO_PALETTE.has(theme)) delete root.dataset.palette;
  else root.dataset.palette = theme;
  syncThemeColor();
  try {
    localStorage.setItem(STORAGE_KEY, theme);
  } catch {
    // The theme still applies for this page when storage is blocked.
  }
}

/** Shows the chosen background wash; "plain" clears it back to a solid colour. */
export function applyBackground(bg: BackgroundId) {
  const root = document.documentElement;
  if (bg === "plain" || !bg) delete root.dataset.background;
  else root.dataset.background = bg;
  try {
    localStorage.setItem(BACKGROUND_STORAGE_KEY, bg);
  } catch {
    // Non-fatal.
  }
}

/**
 * Chrome tints its toolbar from <meta name="theme-color">. A value that
 * disagrees with the page reads as a black (or white) band under the address
 * bar, so it follows the applied palette's --bg instead of being hardcoded.
 */
export function syncThemeColor() {
  const bg = getComputedStyle(document.documentElement).getPropertyValue("--bg").trim();
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta && bg) meta.setAttribute("content", bg);
}

/** Shows the last theme before sign-in. The server copy wins afterwards. */
export function restoreTheme() {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    applyTheme(isTheme(saved) ? saved : "daylight");
    const bg = localStorage.getItem(BACKGROUND_STORAGE_KEY);
    applyBackground((BACKGROUNDS.some((item) => item.id === bg) ? bg : "plain") as BackgroundId);
  } catch {
    applyTheme("daylight");
  }
}

export function applyFontScale(scale: string) {
  document.documentElement.dataset.fontScale = scale;
}
