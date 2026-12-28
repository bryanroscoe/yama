// The card's corners in the picture its text is read from (docs/scanner.md, "Corners in the picture
// being read"). The card is placed on one of the camera's frames, but its full-resolution cut comes
// from the newest: a card still moving (laid down, slid in) has moved between the two, and at the
// old corners the collector line's crops fall on the rules text or the copyright line. So the card
// finder looks once more, at the cut itself, before anything is read from it.

import type { ArtRecognizer } from "./artClient";
import { outlineKind } from "./cardShape";
import type { Shot } from "./crops";
import type { FrameNote } from "./diagnostics";
import type { Quad, RgbaImage } from "./types";

/** The longest side of the copy the card finder looks at: it samples 256 px of it. */
const LOOK_SIDE = 640;
/**
 * An outline this much smaller or larger than the card was (as the side of a square of its area) is
 * something else: part of the card, or another one. In a trial on Bryan's 561 saved scans of 14 to
 * 24 Dec 2026 every right one was 0.70 to 1.10 of it; two wrong ones, half a basic land each, 0.48
 * and 0.54.
 */
const SAME_SIZE = 0.65;
/** The longest a read waits for the second look: a pass takes tens of ms, but it queues behind a model being switched. */
export const REFIND_WAIT_MS = 1000;

const dist = (a: readonly [number, number], b: readonly [number, number]) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const scaled = (q: Quad, k: number) => q.map(([x, y]) => [x * k, y * k]) as Quad;
const area = (q: Quad) => Math.abs(q.reduce((sum, [x, y], i) => sum + x * q[(i + 1) % 4]![1] - q[(i + 1) % 4]![0] * y, 0)) / 2;

/** A copy with its longest side at most `side`, each pixel the mean of 2 × 2 samples spread over what it covers. */
export function smallCopy(img: RgbaImage, side: number): { image: RgbaImage; k: number } {
  const k = Math.min(1, side / Math.max(img.width, img.height));
  const width = Math.max(1, Math.round(img.width * k));
  const height = Math.max(1, Math.round(img.height * k));
  const data = new Uint8ClampedArray(width * height * 4);
  const at = (i: number, part: number, step: number, max: number) => Math.min(max - 1, Math.floor((i + part) * step));
  const sx = img.width / width;
  const sy = img.height / height;
  for (let y = 0; y < height; y += 1) {
    const rows = [at(y, 0.25, sy, img.height) * img.width, at(y, 0.75, sy, img.height) * img.width] as const;
    for (let x = 0; x < width; x += 1) {
      const x0 = at(x, 0.25, sx, img.width);
      const x1 = at(x, 0.75, sx, img.width);
      const o = (y * width + x) * 4;
      for (let c = 0; c < 3; c += 1) {
        data[o + c] = (img.data[(rows[0] + x0) * 4 + c]! + img.data[(rows[0] + x1) * 4 + c]! + img.data[(rows[1] + x0) * 4 + c]! + img.data[(rows[1] + x1) * 4 + c]!) / 4;
      }
      data[o + 3] = 255;
    }
  }
  return { image: { width, height, data }, k };
}

/**
 * `found`'s corners in the order that lies nearest `was`: which end is up was settled by the art,
 * which beats the finder's guess (on those 561 scans the guess turned three cards the art had right;
 * the three it would have righted were named by a title read at their other end, which turns them:
 * pipeline.ts `readTitles`).
 */
export function sameWayUp(found: Quad, was: Quad): Quad {
  const turns = [0, 1, 2, 3].map((t) => found.map((_, i) => found[(i + t) % 4]!) as Quad);
  const off = (q: Quad) => q.reduce((sum, p, i) => sum + dist(p, was[i]!), 0);
  return turns.reduce((best, q) => (off(q) < off(best) ? q : best));
}

/**
 * A card's cut with its corners found again in the cut's own pixels, and what that took (`refind`).
 * The corners stay as they came where the card finder can't look, doesn't answer in time, sees no
 * card, or outlines something that isn't this one.
 */
export async function refound(cut: Shot, art: Pick<ArtRecognizer, "refind"> | null): Promise<Shot> {
  if (!art?.refind) return cut;
  const t0 = performance.now();
  const { image, k } = smallCopy(cut.image, LOOK_SIDE);
  const was = scaled(cut.quad, k);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), REFIND_WAIT_MS)));
  const found = await Promise.race([art.refind(image, was), late])
    .catch((e: unknown) => {
      console.warn("The card wasn't looked for again in its cut", e);
      return null;
    })
    .finally(() => clearTimeout(timer));
  const took = () => Math.round(performance.now() - t0);
  const size = found ? Math.sqrt(area(found) / Math.max(area(was), 1)) : 0;
  if (!found || outlineKind(found) === "junk" || size < SAME_SIZE || size > 1 / SAME_SIZE) return { ...cut, refind: { ms: took() } };
  const now = sameWayUp(found, was);
  const moved = Math.max(...now.map((p, i) => dist(p, was[i]!))) / Math.max(dist(was[0], was[1]), 1);
  return { ...cut, quad: scaled(now, 1 / k), refind: { ms: took(), moved: Math.round(moved * 1000) / 1000 } };
}

/** What the second look did, as a frame note keeps it (Scanner diagnostics). */
export const refindNote = (shot: Pick<Shot, "refind">): Pick<FrameNote, "refindMs" | "moved"> =>
  shot.refind ? { refindMs: shot.refind.ms, ...(shot.refind.moved != null ? { moved: shot.refind.moved } : {}) } : {};
