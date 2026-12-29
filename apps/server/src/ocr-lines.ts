/**
 * Turns tesseract's TSV output into short phrases, each with the pixel at its centre, so a bot
 * without a vision model can still find where to click on a picture of the page (a remote
 * desktop canvas session). Screenshots are taken at the viewport's own size, so
 * these pixels are the same ones browser_click_at takes.
 */
type Word = { key: string; left: number; top: number; width: number; height: number; text: string };

const MAX_PHRASES = 400;

export function ocrPhrasesFromTsv(tsv: string): string {
  const words: Word[] = [];
  for (const row of tsv.split("\n").slice(1)) {
    const cells = row.split("\t");
    if (cells.length < 12 || cells[0] !== "5") continue;
    const text = cells.slice(11).join(" ").trim();
    const [left, top, width, height, conf] = cells.slice(6, 11).map(Number) as [number, number, number, number, number];
    if (!text || !(conf >= 0) || ![left, top, width, height].every(Number.isFinite)) continue;
    words.push({ key: cells.slice(1, 5).join(":"), left, top, width, height, text });
  }
  const phrases: Word[][] = [];
  for (const word of words) {
    const current = phrases.at(-1);
    const last = current?.at(-1);
    // Tesseract may read two columns of a screen as one line; a wide gap starts a new phrase.
    const gap = last ? word.left - (last.left + last.width) : 0;
    if (current && last && last.key === word.key && gap <= Math.max(last.height, word.height) * 2) current.push(word);
    else phrases.push([word]);
  }
  return phrases
    .slice(0, MAX_PHRASES)
    .map((group) => {
      const left = Math.min(...group.map((w) => w.left));
      const top = Math.min(...group.map((w) => w.top));
      const right = Math.max(...group.map((w) => w.left + w.width));
      const bottom = Math.max(...group.map((w) => w.top + w.height));
      return `${group.map((w) => w.text).join(" ")} @ (${Math.round((left + right) / 2)}, ${Math.round((top + bottom) / 2)})`;
    })
    .join("\n");
}
