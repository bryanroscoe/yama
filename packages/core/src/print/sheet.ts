// A project's pages as PDF drawing: each copy's picture placed so its card fills the cut and its
// bleed is clipped to the bleed asked for, the backs mirrored behind their fronts, then the cut
// guides and registration marks on top.
import { backFaceBeside, cellOf, cornerClearing, feedNote, feedWords, grid, guideLines, helveticaWidth, paginate, printedArea, registrationMarks, trimOf, turnedToPortrait, type FeedEdge, type Grid, type Placed, type Rect } from "./layout";
import { backGauges, gaugeOps } from "./gauge";
import { pt, rgb, type PdfOp, type PdfPage } from "./pdf";
import { SCM_CLEAR_ZONE, scmAlphaBands, scmFor, scmReach } from "./silhouette";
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
  if (ref.src === "mpc") return `mpc:${ref.id}`;
  if (ref.src === "scryfall") return `scryfall:${ref.id}:${ref.face ?? "front"}`;
  if (ref.src === "yama") return `yama:${ref.id}`;
  return `upload:${ref.key}`;
}

/**
 * The picture a placed copy prints on one side of the sheet. On the front: its face (a
 * double-faced card's back face, when that has a slot of its own). On the back: the card back
 * for a face printed beside the other, else the card's own back (backOf).
 */
export function pictureAt(p: PrintProject, pl: Placed, side: "front" | "back"): ImageRef | null {
  if (side === "front") return pl.face === "back" ? (pl.card.back ?? null) : pl.card.front;
  return pl.face === "back" || backFaceBeside(pl.card, p.settings) ? p.back : backOf(p, pl.card);
}

/** The name of what a placed copy shows on one side: a double-faced card's back face by its own name. */
export function nameAt(p: PrintProject, pl: Placed, side: "front" | "back"): string {
  const c = pl.card;
  if (side === "front") return pl.face === "back" && c.backName ? c.backName : c.name;
  return pl.face === "front" && c.backName && !backFaceBeside(c, p.settings) ? c.backName : c.name;
}

const chosenPages = (p: PrintProject, pages?: number[]) => {
  const all = paginate(p.cards, p.settings);
  return pages ? pages.filter((i) => i >= 0 && i < all.length).map((i) => all[i]!) : all;
};

/** Every distinct picture a print needs, in first-use order. */
export function imagesNeeded(p: PrintProject, mode: PrintMode, pages?: number[]): ImageRef[] {
  const out = new Map<string, ImageRef>();
  for (const pl of chosenPages(p, pages).flat()) {
    const front = mode !== "backs" ? pictureAt(p, pl, "front") : null;
    const back = mode !== "fronts" ? pictureAt(p, pl, "back") : null;
    if (front) out.set(imageKey(front), front);
    if (back) out.set(imageKey(back), back);
  }
  return [...out.values()];
}

/** Card names with no picture for a face the print needs, on the sheets it prints (0-based; all when none given). */
export function missingFaces(p: PrintProject, mode: PrintMode, pages?: number[]): string[] {
  const out = new Set<string>();
  for (const pl of chosenPages(p, pages).flat()) {
    const c = pl.card;
    if (mode !== "backs" && !pictureAt(p, pl, "front")) out.add(pl.face === "back" ? (c.backName ?? c.name) : c.name);
    // A back face behind its front, with no picture: the card back doesn't stand in for it.
    if (mode !== "fronts" && pl.face === "front" && c.backName && !backFaceBeside(c, p.settings) && !c.back) out.add(c.backName);
  }
  return [...out];
}

const toPdf = (g: Grid, r: { x: number; y: number; w: number; h: number }) => ({ x: pt(r.x), y: pt(g.pageH - r.y - r.h), w: pt(r.w), h: pt(r.h) });

/**
 * Whether the backs print upside down on the sheet: when the printer turns it so the rows mirror
 * (landscape on the long edge, portrait on the short), a back drawn upright would read upside down
 * once the card is cut and turned over side to side, as cards are.
 */
export const backsTurned = (g: Grid) => !g.mirrorColumns;

function cardOps(g: Grid, s: PrintSettings, placed: Placed[], side: "front" | "back", face: (pl: Placed) => ImageRef | null, prepared: (ref: ImageRef) => Prepared | null): PdfOp[] {
  const ops: PdfOp[] = [];
  const turn = side === "back" && backsTurned(g);
  const filled = new Set(placed.map((pl) => pl.slot));
  for (const pl of placed) {
    const ref = face(pl);
    const img = ref && prepared(ref);
    if (!img) continue;
    const trim = trimOf(cellOf(g, s, pl.slot, side), s);
    const bleed = Math.min(pl.card.bleed ?? s.bleed, s.bleed);
    // Turned half way round, the picture's left reach lands on the right.
    const e = turn ? { l: img.extent.r, t: img.extent.b, r: img.extent.l, b: img.extent.t } : img.extent;
    const rect = { x: trim.x - e.l, y: trim.y - e.t, w: trim.w + e.l + e.r, h: trim.h + e.t + e.b };
    // Its bleed, and on the backs the outer cards' extra past the sheet's edge, as far as the picture reaches.
    const clip = printedArea(g, s, pl.slot, side, bleed, filled);
    ops.push({ op: "image", image: img.key, ...toPdf(g, rect), clip: toPdf(g, clip), ...(turn ? { turn: true } : {}) });
  }
  return ops;
}

function guideOps(g: Grid, s: PrintSettings, slots: number[], side: "front" | "back", note?: Rect): PdfOp[] {
  const color = rgb(s.guideColor);
  const dash = s.guideStyle === "dashed" ? [3, 2] : undefined;
  return guideLines(g, s, slots, side, note).map((l) => ({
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

/** The alignment test's ruler, mm. */
const RULER = 50;

/** A margin this wide, mm, holds a label clear of the cards and of most printers' unprintable edge. */
const LABEL_ROOM = 7;

/** Fit `text` into `room` mm at `size` pt using actual Helvetica glyph widths; null when too narrow. */
function fitLabel(text: string, size: number, room: number): string | null {
  if (room <= 0) return null;
  if (helveticaWidth(text, size) <= room) return text;
  const ellipsis = "...";
  const dotsW = helveticaWidth(ellipsis, size);
  if (dotsW >= room) return null;
  const chars = [...text];
  let w = 0;
  let cut = 0;
  for (let i = 0; i < chars.length; i++) {
    const cw = helveticaWidth(chars[i]!, size);
    if (w + cw + dotsW > room) break;
    w += cw;
    cut = i + 1;
  }
  const head = chars.slice(0, cut).join("").trimEnd();
  return head.length >= 4 ? `${head}${ellipsis}` : null;
}

/**
 * The page's label: the project's name, which sheet and which side, small in the bottom margin,
 * or reading up the left one when the bottom is too tight (Letter's 3 × 3 leaves 4.7 mm there and
 * 10 mm at the sides), then top or right if needed. Left off when none has room. `avoid`: a margin
 * the feed note holds; `noteBox`: the feed note's box on SCM fronts.
 */
function labelOps(g: Grid, s: PrintSettings, text: string, side: "front" | "back", avoid?: FeedEdge, noteBox?: Rect): PdfOp[] {
  if (!s.pageLabels || !g.perPage) return [];
  if (side === "front" && s.registration === "scm") return scmLabelOps(g, s, text, noteBox);
  // As far as the cards print: on the backs, the outer cards' extra bleed too.
  const cells = Array.from({ length: g.perPage }, (_, i) => printedArea(g, s, i, side, s.bleed));
  const bottom = g.pageH - Math.max(...cells.map((c) => c.y + c.h));
  const left = Math.min(...cells.map((c) => c.x));
  const top = Math.min(...cells.map((c) => c.y));
  const right = g.pageW - Math.max(...cells.map((c) => c.x + c.w));
  const color: [number, number, number] = [0.45, 0.45, 0.45];
  const size = 7;
  // Clear of the registration marks' corners.
  const from = s.registration === "none" ? 8 : s.registration === "scm" ? scmReach(s) + 3 : s.registrationInset + 12;
  const trySide = (depth: number, span: number, make: (fitted: string) => PdfOp): PdfOp[] | null => {
    if (depth < LABEL_ROOM) return null;
    const fitted = fitLabel(text, size, span);
    return fitted ? [make(fitted)] : null;
  };
  return (
    (avoid !== "bottom" ? trySide(bottom, g.pageW - 2 * from, (t) => ({ op: "text", x: pt(from), y: pt(bottom / 2) - size / 3, size, text: t, color })) : null) ??
    (avoid !== "left" ? trySide(left, g.pageH - 2 * from, (t) => ({ op: "text", x: pt(left / 2) + size / 3, y: pt(from), size, text: t, color, up: true })) : null) ??
    (avoid !== "top" ? trySide(top, g.pageW - 2 * from, (t) => ({ op: "text", x: pt(from), y: pt(g.pageH - top / 2) - size / 3, size, text: t, color })) : null) ??
    trySide(right, g.pageH - 2 * from, (t) => ({ op: "text", x: pt(g.pageW - right / 2) + size / 3, y: pt(from), size, text: t, color, up: true })) ??
    []
  );
}

function markOps(g: Grid, s: PrintSettings): PdfOp[] {
  return registrationMarks(g, s).marks.map((m) => ({ op: "rect" as const, ...toPdf(g, m), color: [0, 0, 0] as [number, number, number] }));
}

const overlapsRect = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/**
 * The label on a Silhouette Card Maker front, as Bryan's v6 sheet had one (8 Dec 2026): in a
 * margin between the marks, its run kept out of the corner squares (SCM_CLEAR_ZONE, which hold the
 * marks and the cleared corners), out of a Cameo 5 Alpha's scan bands and away from the feed
 * note: along the top first, then the bottom, then up the right or left side. Left off when no
 * margin is clear.
 */
function scmLabelOps(g: Grid, s: PrintSettings, text: string, note?: Rect): PdfOp[] {
  const cells = Array.from({ length: g.perPage }, (_, i) => printedArea(g, s, i, "front", s.bleed));
  const top = Math.min(...cells.map((c) => c.y));
  const bottom = g.pageH - Math.max(...cells.map((c) => c.y + c.h));
  const left = Math.min(...cells.map((c) => c.x));
  const right = g.pageW - Math.max(...cells.map((c) => c.x + c.w));
  const found = scmFor(s);
  const bands = s.scmMarks === 4 && "layout" in found ? scmAlphaBands(g.pageW, g.pageH, s, found.layout.length) : [];
  const run = SCM_CLEAR_ZONE + 2;
  const color: [number, number, number] = [0.45, 0.45, 0.45];
  const size = 7;
  // Each margin: its depth, and the strip the label would take (the text's height about its middle line).
  const h = (size * 25.4) / 72;
  const sides = [
    { room: top, span: g.pageW - 2 * run, strip: { x: run, y: top / 2 - h, w: g.pageW - 2 * run, h: 2 * h }, op: (t: string): PdfOp => ({ op: "text", x: pt(run), y: pt(g.pageH - top / 2) - size / 3, size, text: t, color }) },
    { room: bottom, span: g.pageW - 2 * run, strip: { x: run, y: g.pageH - bottom / 2 - h, w: g.pageW - 2 * run, h: 2 * h }, op: (t: string): PdfOp => ({ op: "text", x: pt(run), y: pt(bottom / 2) - size / 3, size, text: t, color }) },
    { room: right, span: g.pageH - 2 * run, strip: { x: g.pageW - right / 2 - h, y: run, w: 2 * h, h: g.pageH - 2 * run }, op: (t: string): PdfOp => ({ op: "text", x: pt(g.pageW - right / 2) + size / 3, y: pt(run), size, text: t, color, up: true }) },
    { room: left, span: g.pageH - 2 * run, strip: { x: left / 2 - h, y: run, w: 2 * h, h: g.pageH - 2 * run }, op: (t: string): PdfOp => ({ op: "text", x: pt(left / 2) + size / 3, y: pt(run), size, text: t, color, up: true }) },
  ];
  for (const m of sides) {
    if (m.room < LABEL_ROOM || m.span <= 20) continue;
    if (bands.some((b) => overlapsRect(m.strip, b)) || (note && overlapsRect(m.strip, note))) continue;
    const fitted = fitLabel(text, size, m.span);
    if (fitted) return [m.op(fitted)];
  }
  return [];
}

/** The fronts' corners left white around Silhouette Card Maker's marks (cornerClearing), over the cards and under the marks. */
function clearOps(g: Grid, s: PrintSettings): PdfOp[] {
  const c = cornerClearing(g, s);
  if (!c) return [];
  const white: [number, number, number] = [1, 1, 1];
  return c.zones.map((z) => ({ op: "fillAround" as const, area: toPdf(g, z), keep: c.keep.map((k) => ({ ...toPdf(g, k), r: pt(k.r) })), color: white }));
}

/** The note on a front whose backs follow (feedNote): how to turn it for them, turned by hand with an arrow either side pointing at the end that goes in first. */
function noteOps(g: Grid, s: PrintSettings, text: string): PdfOp[] {
  const n = feedNote(g, s, text);
  if (!n) return [];
  // Helvetica's capitals stand 0.718 of the size above the line and a comma reaches 0.147 below:
  // all of it inside the band the note has, its middle `centre` from the edge.
  const ink = (size: number) => (0.865 * size * 25.4) / 72;
  let size = Math.min(9, Math.floor((4 * 2 * n.half) / ink(1)) / 4);
  while (size > 5 && helveticaWidth(text, size) > n.room) size -= 0.25;
  const w = helveticaWidth(text, size);
  // Too long for the end even at 5 pt: left off rather than run into the guides and marks.
  if (w > n.room) return [];
  const black: [number, number, number] = [0, 0, 0];
  const shift = (0.2855 * size * 25.4) / 72;
  const base = n.centre - shift;
  const t = n.arrow;
  const gap = 4 + t;
  if (n.edge === "left") {
    const mid = g.pageH / 2;
    if (turnedToPortrait(g, s)) {
      // Reading down the left edge, so the page turned upright reads it left to right along its bottom.
      const arrow = (y: number): PdfOp => ({ op: "poly", points: [[pt(n.centre + t), pt(g.pageH - (y - t))], [pt(n.centre + t), pt(g.pageH - (y + t))], [pt(n.centre - t), pt(g.pageH - y)]], color: black });
      const said: PdfOp = { op: "text", x: pt(base), y: pt(g.pageH - (mid - w / 2)), size, text, color: black, down: true };
      return t ? [said, arrow(mid - w / 2 - gap), arrow(mid + w / 2 + gap)] : [said];
    }
    // Duplex fallback along the left margin when the bottom is too tight or inside an Alpha scan band.
    return [{ op: "text", x: pt(n.centre + shift), y: pt(mid - w / 2), size, text, color: black, up: true }];
  }
  if (n.edge === "top") {
    const mid = g.pageW / 2;
    return [{ op: "text", x: pt(mid - w / 2), y: pt(g.pageH - n.centre - shift), size, text, color: black }];
  }
  const mid = g.pageW / 2;
  const arrow = (x: number): PdfOp => ({ op: "poly", points: [[pt(x - t), pt(n.centre + t)], [pt(x + t), pt(n.centre + t)], [pt(x), pt(n.centre - t)]], color: black });
  const said: PdfOp = { op: "text", x: pt(mid - w / 2), y: pt(base), size, text, color: black };
  return t ? [said, arrow(mid - w / 2 - gap), arrow(mid + w / 2 + gap)] : [said];
}

/**
 * The margin text and arrows drawn on one side of a sheet (label + turn-over feed note), in the
 * PDF's pre-wrap coordinates. Shared by `sheetPages` and the on-screen `SheetPreview`, so the
 * preview shows the exact label, feed note, arrows and clipped cut guides the PDF prints.
 */
export function sheetChrome(
  p: PrintProject,
  placed: Placed[],
  side: "front" | "back",
  opts: { sheet: number; total: number; mode: PrintMode; backPage?: number; made?: string },
): { label: PdfOp[]; note: PdfOp[]; noteBox?: Rect } {
  const s = p.settings;
  const g = grid(s);
  const found = s.registration === "scm" ? scmFor(s) : null;
  const layout = found && "layout" in found ? `template ${found.template.replace(/\.studio3$/, "")}, ${s.scmMarks} marks` : `${g.cols} × ${g.rows}`;
  const labelText = [p.name, opts.made, `sheet ${opts.sheet + 1} of ${Math.max(1, opts.total)}`, side === "front" ? "fronts" : "backs", layout].filter(Boolean).join(", ");
  if (side === "back") {
    return { label: labelOps(g, s, labelText, "back"), note: [] };
  }
  const backs = opts.mode === "duplex" ? `PAGE ${opts.backPage ?? 2}` : placed.some((pl) => pictureAt(p, pl, "back")) ? "BACKS" : null;
  const noteText = backs ? `${backs}: ${feedWords(s)}` : null;
  const fn = noteText ? feedNote(g, s, noteText) : null;
  const note = fn && noteText ? noteOps(g, s, noteText) : [];
  const noteBox = note.length ? fn!.box : undefined;
  const label = labelOps(g, s, labelText, "front", note.length ? fn!.edge : undefined, noteBox);
  return { label, note, noteBox };
}

/**
 * The PDF pages for a print: fronts only, each front page then its back (for a duplex printer),
 * or the backs alone. `pages` limits it to those front pages (0-based). A face whose picture
 * isn't `prepared` is left blank; check `missingFaces` first.
 */
export function sheetPages(p: PrintProject, mode: PrintMode, prepared: (ref: ImageRef) => Prepared | null, pages?: number[], made?: string): PdfPage[] {
  const s = p.settings;
  const g = grid(s);
  const all = paginate(p.cards, s, g);
  const chosen = pages ? pages.filter((i) => i >= 0 && i < all.length).map((i) => all[i]!) : all;
  // Turned over by hand, a landscape layout prints on portrait pages, as the paper goes in.
  const size = { width: pt(g.pageW), height: pt(g.pageH), ...(turnedToPortrait(g, s) ? { portrait: true } : {}) };
  const out: PdfPage[] = [];
  const numbers = pages ? pages.filter((i) => i >= 0 && i < all.length) : all.map((_, i) => i);
  chosen.forEach((placed, n) => {
    const slots = placed.map((pl) => pl.slot);
    const sheet = numbers[n] ?? n;
    if (mode !== "backs") {
      const chrome = sheetChrome(p, placed, "front", { sheet, total: all.length, mode, backPage: out.length + 2, made });
      out.push({
        ...size,
        ops: [
          ...cardOps(g, s, placed, "front", (pl) => pictureAt(p, pl, "front"), prepared),
          ...clearOps(g, s),
          ...guideOps(g, s, slots, "front", chrome.noteBox),
          ...markOps(g, s),
          ...chrome.label,
          ...chrome.note,
        ],
      });
    }
    if (mode !== "fronts") {
      const chrome = sheetChrome(p, placed, "back", { sheet, total: all.length, mode, made });
      out.push({
        ...size,
        ops: [
          ...cardOps(g, s, placed, "back", (pl) => pictureAt(p, pl, "back"), prepared),
          ...guideOps(g, s, slots, "back"),
          ...(s.backGauges ? gaugeOps(g, backGauges(s, g).filter((gauge) => slots.includes(gauge.slot))) : []),
          ...chrome.label,
        ],
        ...(s.backRotate ? { rotate: s.backRotate } : {}),
      });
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
    // A 50 mm ruler in the first slot: measured on paper, it shows whether the page printed at
    // actual size (a dialog left on "Fit" prints it a few percent short).
    if (side === "front" && g.perPage) {
      const t = trimOf(cellOf(g, s, 0, "front"), s);
      const x = t.x + Math.max(1, (t.w - RULER) / 2);
      const y = t.y + 8;
      ops.push(line(x, y, x + RULER, y, 0.4));
      for (let d = 0; d <= RULER; d += 5) ops.push(line(x + d, y - (d % 10 === 0 ? 2 : 1), x + d, y, 0.3));
      const grey: [number, number, number] = [0.3, 0.3, 0.3];
      ops.push({ op: "text", x: pt(x), y: pt(g.pageH - y - 4), size: 6, text: `This line is ${RULER} mm at actual size (100%).`, color: grey });
    }
    // The same note as a sheet of cards, for trying the turn on plain paper.
    if (side === "front") ops.push(...noteOps(g, s, `PAGE 2: ${feedWords(s)}`));
    return { ...size, ops, ...(side === "back" && s.backRotate ? { rotate: s.backRotate } : {}), ...(turnedToPortrait(g, s) ? { portrait: true } : {}) };
  };
  return [page("front"), page("back")];
}
