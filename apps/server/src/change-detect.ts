import type { Page } from "playwright-core";

/**
 * "Did what the watch saw actually change?" A watch skips the model when the observation is
 * unchanged. Text is compared exactly; a screenshot is compared by perceptual hashes, because
 * a progress bar, a canvas chart or a queue badge can change while the page's text does not.
 *
 * Two hashes are used on purpose: a coarse one tolerates camera/animation noise, and a fine one
 * catches a small but real UI change that the coarse one would call identical. Both must be
 * within tolerance before a picture is called unchanged.
 */

/** A 9x8 difference hash (64 bits) and a 33x32 one (1024 bits). */
export type ImageHashes = { coarse: string; fine: string };

/** Of 64 coarse bits. ~9% may differ (compression, a blinking caret, camera grain). */
const COARSE_TOLERANCE = 6;
/** Of 1024 fine bits. ~10% may differ, but no more: a small real change must still be seen. */
const FINE_TOLERANCE = 102;

const hamming = (a: string, b: string): number => {
  if (a.length !== b.length) return Infinity;
  let different = 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) different++;
  return different;
};

const validBits = (value: string | undefined, length: number): value is string =>
  typeof value === "string" && value.length === length && !/[^01]/.test(value);

/**
 * The stored fingerprint: the page-text hash, plus the two image hashes when a picture was
 * taken. Text-only fingerprints stay a bare sha256 hex string, so rows written before picture
 * hashing existed still compare as text-only.
 */
export const observationFingerprint = (textHash: string, image?: ImageHashes): string =>
  image && validBits(image.coarse, 64) && validBits(image.fine, 1024)
    ? `${textHash}:${image.coarse}:${image.fine}`
    : textHash;

/**
 * True only when text is identical and any picture is perceptually the same. A fingerprint
 * with no image hashes never matches one that has them (and vice versa): a picture appearing
 * or disappearing is a change. Anything unparsable is treated as changed, so a watch errs on
 * the side of asking the model rather than missing an event.
 */
export const sameObservation = (previous: string | null, current: string): boolean => {
  if (!previous) return false;
  if (previous === current) return true;
  const [prevText, prevCoarse, prevFine] = previous.split(":");
  const [currText, currCoarse, currFine] = current.split(":");
  if (prevText !== currText) return false;
  if (!validBits(prevCoarse, 64) || !validBits(currCoarse, 64)) return false;
  if (!validBits(prevFine, 1024) || !validBits(currFine, 1024)) return false;
  return hamming(prevCoarse, currCoarse) <= COARSE_TOLERANCE &&
    hamming(prevFine, currFine) <= FINE_TOLERANCE;
};

/** Turns a JPEG screenshot into the two difference hashes, using the Chrome page already open. */
export const perceptualHashes = async (page: Page, jpeg: Buffer): Promise<ImageHashes> =>
  page.evaluate(async (base64) => {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" }));
    try {
      const canvas = document.createElement("canvas");
      const context = canvas.getContext("2d", { willReadFrequently: true });
      if (!context) throw new Error("No canvas context for the screenshot.");
      const hash = (width: number, height: number): string => {
        canvas.width = width;
        canvas.height = height;
        context.drawImage(bitmap, 0, 0, width, height);
        const pixels = context.getImageData(0, 0, width, height).data;
        let bits = "";
        for (let y = 0; y < height; y++) {
          for (let x = 0; x < width - 1; x++) {
            const a = (y * width + x) * 4;
            const b = (y * width + x + 1) * 4;
            const left = (pixels[a] ?? 0) * 0.299 + (pixels[a + 1] ?? 0) * 0.587 + (pixels[a + 2] ?? 0) * 0.114;
            const right = (pixels[b] ?? 0) * 0.299 + (pixels[b + 1] ?? 0) * 0.587 + (pixels[b + 2] ?? 0) * 0.114;
            bits += left > right ? "1" : "0";
          }
        }
        return bits;
      };
      return { coarse: hash(9, 8), fine: hash(33, 32) };
    } finally {
      bitmap.close();
    }
  }, jpeg.toString("base64"));
