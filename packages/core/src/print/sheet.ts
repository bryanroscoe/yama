// A project's pages as PDF drawing: each copy's picture placed so its card fills the cut and its
// bleed is clipped to the bleed asked for, the backs mirrored behind their fronts, then the cut
// guides and registration marks on top.
import { cellOf, grid, guideLines, paginate, registrationMarks, trimOf, type Grid, type Placed } from "./layout";
import { pt, rgb, type PdfOp, type PdfPage } from "./pdf";
import { backOf, type ImageRef, type PrintProject, type PrintSettings } from "./types";

/** How far a picture reaches past its card's cut on each side, mm. */
export interface Extent {
  l: number;
  t: number;
  r: number;
  b: number;
}

/** A picture ready for the PDF: the key it's stored under and how far it reaches past the cut. */
export interface Prepared {
  key: string;
  extent: Extent;
}

/**
 * The bleed a picture already has around its card, in its own pixels, from its shape alone: a
 * picture of the card exactly (Scryfall's) has none, and MPC Autofill's scans carry about 3 mm a
 * side (69 × 94 mm for a 63 × 88 card). Under 1% of the width counts as none.
 */
export function detectBleedPx(w: number, h: number, cardW: number, cardH: number): number {
  if (cardH === cardW) return 0;
  const b = (cardH * w - cardW * h) / (2 * (cardH - cardW));
  return b > w * 0.01 && 2 * b < Math.min(w, h) / 2 ? b : 0;
}

/** That bleed in mm, for a picture whose card is drawn `cardW` wide. */
export function bleedMm(w: number, h: number, cardW: number, cardH: number): number {
  const b = detectBleedPx(w, h, cardW, cardH);
  return b ? (b * cardW) / (w - 2 * b) : 0;
}

export type PrintMode = "fronts" | "duplex" | "backs";

/** A stable key for an image reference, the same for every copy that uses it. */
export function imageKey(ref: ImageRef): string {
  return ref.src === "mpc" ? `mpc:${ref.id}` : ref.src === "scryfall" ? `scryfall:${ref.id}:${ref.face ?? "front"}` : `upload:${ref.key}`;
}

/** Every distinct picture a print needs, in first-use order. */
export function imagesNeeded(p: PrintProject, mode: PrintMode, pages?: number[]): ImageRef[] {
  const out = new Map<string, ImageRef>();
  const all = paginate(p.cards, p.settings);
  const chosen = pages ? pages.filter((i) => i >= 0 && i < all.length).map((i) => all[i]!) : all;
  for (const page of chosen) {
    for (const { card } of page) {
      if (mode !== "backs" && card.front) out.set(imageKey(card.front), card.front);
      const back = backOf(p, card);
      if (mode !== "fronts" && back) out.set(imageKey(back), back);
    }
  }
  return [...out.values()];
}

/** Card names with no picture for a face the print needs, on the sheets it prints (0-based; all when none given). */
export function missingFaces(p: PrintProject, mode: PrintMode, pages?: number[]): string[] {
  const out = new Set<string>();
  const all = paginate(p.cards, p.settings);
  const chosen = pages ? pages.filter((i) => i >= 0 && i < all.length).map((i) => all[i]!) : all;
  for (const { card: c } of chosen.flat()) {
    if (mode !== "backs" && !c.front) out.add(c.name);
    if (mode !== "fronts" && c.backName && !c.back) out.add(c.backName);
  }
  return [...out];
}

const toPdf = (g: Grid, r: { x: number; y: number; w: number; h: number }) => ({ x: pt(r.x), y: pt(g.pageH - r.y - r.h), w: pt(r.w), h: pt(r.h) });

function cardOps(g: Grid, s: PrintSettings, placed: Placed[], side: "front" | "back", face: (pl: Placed) => ImageRef | null, prepared: (ref: ImageRef) => Prepared | null): PdfOp[] {
  const ops: PdfOp[] = [];
  for (const pl of placed) {
    const ref = face(pl);
    const img = ref && prepared(ref);
    if (!img) continue;
    const trim = trimOf(cellOf(g, s, pl.slot, side), s);
    const bleed = Math.min(pl.card.bleed ?? s.bleed, s.bleed);
    const e = img.extent;
    const rect = { x: trim.x - e.l, y: trim.y - e.t, w: trim.w + e.l + e.r, h: trim.h + e.t + e.b };
    const clip = { x: trim.x - bleed, y: trim.y - bleed, w: trim.w + 2 * bleed, h: trim.h + 2 * bleed };
    ops.push({ op: "image", image: img.key, ...toPdf(g, rect), clip: toPdf(g, clip) });
  }
  return ops;
}

function guideOps(g: Grid, s: PrintSettings, slots: number[], side: "front" | "back"): PdfOp[] {
  const color = rgb(s.guideColor);
  const dash = s.guideStyle === "dashed" ? [3, 2] : undefined;
  return guideLines(g, s, slots, side).map((l) => ({
    op: "line" as const,
    x1: pt(l.x1),
    y1: pt(g.pageH - l.y1),
    x2: pt(l.x2),
    y2: pt(g.pageH - l.y2),
    width: s.guideWidth,
    color,
    dash,
  }));
}

/** A margin this wide, mm, holds a label clear of the cards and of most printers' unprintable edge. */
const LABEL_ROOM = 7;

/**
 * The page's label: the project's name, which sheet and which side, small in the bottom margin,
 * or reading up the left one when the bottom is too tight (Letter's 3 × 3 leaves 4.7 mm there and
 * 10 mm at the sides). Left off when neither has room.
 */
function labelOps(g: Grid, s: PrintSettings, text: string, side: "front" | "back"): PdfOp[] {
  if (!s.pageLabels || !g.perPage) return [];
  const cells = Array.from({ length: g.perPage }, (_, i) => cellOf(g, s, i, side));
  const bottom = g.pageH - Math.max(...cells.map((c) => c.y + c.h));
  const left = Math.min(...cells.map((c) => c.x));
  const color: [number, number, number] = [0.45, 0.45, 0.45];
  const size = 7;
  // Clear of the registration marks' corners.
  const from = s.registration === "none" ? 8 : s.registrationInset + 12;
  if (bottom >= LABEL_ROOM) return [{ op: "text", x: pt(from), y: pt(bottom / 2) - size / 3, size, text, color }];
  if (left >= LABEL_ROOM) return [{ op: "text", x: pt(left / 2) + size / 3, y: pt(from), size, text, color, up: true }];
  return [];
}

function markOps(g: Grid, s: PrintSettings): PdfOp[] {
  return registrationMarks(g, s).marks.map((m) => ({ op: "rect" as const, ...toPdf(g, m), color: [0, 0, 0] as [number, number, number] }));
}

/**
 * The PDF pages for a print: fronts only, each front page then its back (for a duplex printer),
 * or the backs alone. `pages` limits it to those front pages (0-based). A face whose picture
 * isn't `prepared` is left blank; check `missingFaces` first.
 */
export function sheetPages(p: PrintProject, mode: PrintMode, prepared: (ref: ImageRef) => Prepared | null, pages?: number[]): PdfPage[] {
  const s = p.settings;
  const g = grid(s);
  const all = paginate(p.cards, s, g);
  const chosen = pages ? pages.filter((i) => i >= 0 && i < all.length).map((i) => all[i]!) : all;
  const size = { width: pt(g.pageW), height: pt(g.pageH) };
  const out: PdfPage[] = [];
  const numbers = pages ? pages.filter((i) => i >= 0 && i < all.length) : all.map((_, i) => i);
  chosen.forEach((placed, n) => {
    const slots = placed.map((pl) => pl.slot);
    const label = (side: string) => `${p.name}, sheet ${(numbers[n] ?? n) + 1} of ${all.length}, ${side}`;
    if (mode !== "backs") {
      out.push({ ...size, ops: [...cardOps(g, s, placed, "front", (pl) => pl.card.front, prepared), ...guideOps(g, s, slots, "front"), ...markOps(g, s), ...labelOps(g, s, label("fronts"), "front")] });
    }
    if (mode !== "fronts") {
      out.push({ ...size, ops: [...cardOps(g, s, placed, "back", (pl) => backOf(p, pl.card), prepared), ...guideOps(g, s, slots, "back"), ...labelOps(g, s, label("backs"), "back")] });
    }
  });
  return out;
}

/**
 * Two pages for checking a duplex printer: every slot outlined, with a cross at its centre, on
 * the front and again where its back lands. Held up to a light, the crosses should meet; the
 * distance between them is the back offset to set.
 */
export function alignmentPages(s: PrintSettings): PdfPage[] {
  const g = grid(s);
  const size = { width: pt(g.pageW), height: pt(g.pageH) };
  const page = (side: "front" | "back"): PdfPage => {
    const ops: PdfOp[] = [];
    const black: [number, number, number] = [0, 0, 0];
    const line = (x1: number, y1: number, x2: number, y2: number, width = 0.5): PdfOp => ({ op: "line", x1: pt(x1), y1: pt(g.pageH - y1), x2: pt(x2), y2: pt(g.pageH - y2), width, color: black });
    for (let i = 0; i < g.perPage; i++) {
      const t = trimOf(cellOf(g, s, i, side), s);
      ops.push(line(t.x, t.y, t.x + t.w, t.y), line(t.x + t.w, t.y, t.x + t.w, t.y + t.h), line(t.x + t.w, t.y + t.h, t.x, t.y + t.h), line(t.x, t.y + t.h, t.x, t.y));
      const cx = t.x + t.w / 2;
      const cy = t.y + t.h / 2;
      ops.push(line(cx - 10, cy, cx + 10, cy, 0.3), line(cx, cy - 10, cx, cy + 10, 0.3));
      // Ticks every millimetre along the cross's arms, a longer one every 5, to read the offset.
      for (let d = -10; d <= 10; d++) {
        if (!d) continue;
        const len = d % 5 === 0 ? 1.5 : 0.7;
        ops.push(line(cx + d, cy - len, cx + d, cy + len, 0.2), line(cx - len, cy + d, cx + len, cy + d, 0.2));
      }
    }
    return { ...size, ops };
  };
  return [page("front"), page("back")];
}
