// The calibration sheet: two pages on plain paper, fed through the printer exactly as a sheet of
// cards is (page 1 on the first pass, page 2 on the other side), almost all thin black line so it
// costs next to no ink. After Bryan's Card Maker app's (13 Dec 2026), for the Epson ET-8550 sheets
// he turns over by hand, whose backs land a little turned and shifted against the fronts.
//
// Every card slot gets four see-through scales about 10 mm in from the middle of each of its
// edges. The back prints the scale itself, drawn with every back setting (Backs right, Backs down,
// Turn the backs) exactly where that slot's back prints. The front prints one dark pointer line
// where a perfect back's 0 line would be, through the sheet as the backs are mirrored. Held
// against a light from the back, the pointer shows through, and where it crosses each scale is
// the correction there in mm (R and D plus, L and U minus).
//
// The printer prints the back page as one piece, so a single card can't land off on its own
// (Bryan: "We'll have to somehow adjust the entire piece of paper. I think adjusting it per card
// is probably wrong."). readCalibration fits one move and one turn of the whole back page to
// every reading; on Card Maker's sheet that explained all 8 real readings to about 0.13 mm.
//
// Since 27 Dec 2026 the same two pages are the cut test too (Bryan, looking for them on this sheet:
// "it still doesn't seem to have ... the ruling or whatever, on the edges of the cards on the front
// and the back. It also doesn't seem to have the silhouette marks on it"): the front has the
// registration marks and the cut test sheet's own scales across every card's edges, and the back
// has a scale across each edge of each back. Read against a light, then cut with the project's cut
// file: the front's edges give Cut offset, and the back's, less the cut's own error, the back
// alignment again (readBackEdges), on card stock too thick or shiny for light to show through.
import { backCell, backSettingsWords, clipLines, feedNote, feedWords, frontCell, grid, helveticaWidth, sheetOffsetsCompact, sheetOffsetsWords, trimOf, turnedByHand, turnedToPortrait, type Grid, type Rect } from "./layout";
import { pt, type PdfOp, type PdfPage } from "./pdf";
import {
  cornerCurveOps,
  cornerWords,
  cutTestKeepOut,
  cutTestScales,
  EDGE_SCALE_PLACES,
  edgeScaleAt,
  edgeScaleBox,
  edgeScaleOps,
  labelOps,
  markOps,
  noteOps,
  sheetChrome,
  sheetSettingsWords,
  type CutTestScale,
  type SheetAbout,
} from "./sheet";
import { PAPER_GAP, paperGaugeBox, paperGaugeOps, paperGauges, type PaperGauge } from "./paperGauges";
import { fitBackPage, type CalibrationFix, type CalibrationRecord, type CalibrationSummary } from "./shared/backFit";
import type { CutReading } from "./shared/cutFit";
import { cutRadius } from "./silhouette";
import type { PrintSettings } from "./types";

export { backSettingsWords };

/** How far each scale reaches either way from its 0 line, and its step, mm. */
export const CALIBRATION_REACH = 4;
export const CALIBRATION_STEP = 0.5;
/** How far in from the middle of a card's edge each scale sits, mm (less on a small card). */
const INSET = 10;
/** How far the front's pointer runs out past the scale's 0 point, outward and inward, mm. */
const POINTER_OUT = 6;
const POINTER_IN = 1;
const POINTER_WIDTH = 0.3;
/** Half the length of the rungs across the scale, and of its 0 rung, mm. */
const RUNG = 1.5;
const ZERO = 2.5;


type Pt = { x: number; y: number };
type RGB = [number, number, number];
const BLACK: RGB = [0, 0, 0];
const BLUE: RGB = [0, 0.35, 0.95];
const GREY: RGB = [0.6, 0.6, 0.6];

export type CalibrationEdge = "top" | "bottom" | "left" | "right";

export interface CalibrationScale {
  /** The card's number as printed on the back, in reading order across the back page from 1. */
  card: number;
  /** The front slot (0-based, row by row on the fronts) whose back the card is. */
  slot: number;
  /** Which edge of the card it is near, as the back page reads. */
  edge: CalibrationEdge;
  /** "x" scales (a card's top and bottom) read R and L; "y" scales (its sides) read D and U. */
  reads: "x" | "y";
  /** Where a perfect back's 0 line crosses the scale's middle: on the back page with no back settings, mm. */
  zero: Pt;
  /** Where the scale's 0 is drawn on the back page, with Backs right and Backs down (before Turn the backs), mm. */
  drawn: Pt;
  /** The front's pointer, end to end, on the front page, mm. */
  pointer: [Pt, Pt];
}

const EDGES = [
  { edge: "top", reads: "x", out: { x: 0, y: -1 } },
  { edge: "bottom", reads: "x", out: { x: 0, y: 1 } },
  { edge: "left", reads: "y", out: { x: -1, y: 0 } },
  { edge: "right", reads: "y", out: { x: 1, y: 0 } },
] as const;

const outOf = (edge: CalibrationEdge) => EDGES.find((e) => e.edge === edge)!.out;
const axisOf = (k: Pick<CalibrationScale, "reads">) => (k.reads === "x" ? { x: 1, y: 0 } : { x: 0, y: 1 });

/** A back-page point mapped through the sheet to where it sits on the front (backCell's mirror). */
export function throughSheet(g: Grid, p: Pt): Pt {
  return g.mirrorColumns ? { x: g.pageW - p.x, y: p.y } : { x: p.x, y: g.pageH - p.y };
}

/** Turned `deg` clockwise (y runs down) about `c`. */
const turnAbout = (p: Pt, c: Pt, deg: number): Pt => {
  if (!deg) return p;
  const t = (deg * Math.PI) / 180;
  const [dx, dy] = [p.x - c.x, p.y - c.y];
  return { x: c.x + dx * Math.cos(t) - dy * Math.sin(t), y: c.y + dx * Math.sin(t) + dy * Math.cos(t) };
};

/** A slot's place on the back page, row by row from its top left. */
const backPlace = (g: Grid, slot: number) => {
  const [row, col] = [Math.floor(slot / g.cols), slot % g.cols];
  const [r, c] = g.mirrorColumns ? [row, g.cols - 1 - col] : [g.rows - 1 - row, col];
  return r * g.cols + c;
};

/** The slots that print a card (all but those left empty), in reading order across the back page. */
function cardSlots(g: Grid, s: PrintSettings): number[] {
  const skip = new Set(s.skip);
  return Array.from({ length: g.perPage }, (_, i) => i)
    .filter((i) => !skip.has(i))
    .sort((a, b) => backPlace(g, a) - backPlace(g, b));
}

const insetOf = (s: PrintSettings) => Math.min(INSET, s.cardW / 4, s.cardH / 4);

/**
 * The back corrections a calibration sheet prints with: the current Turn the backs, Backs right and
 * Backs down, or none when it is printed raw (`calibrationCorrected` off) to measure the printer
 * from scratch. Bryan, 13 Dec 2026: "We should probably make it so that the corrections can apply,
 * if we want them to, to the calibrations sheet. Then we can make sure the calibration is working."
 */
export function calibrationBase(s: Pick<PrintSettings, "calibrationCorrected" | "backRotate" | "backOffsetX" | "backOffsetY">): Pick<PrintSettings, "backRotate" | "backOffsetX" | "backOffsetY"> {
  return s.calibrationCorrected ? { backRotate: s.backRotate, backOffsetX: s.backOffsetX, backOffsetY: s.backOffsetY } : { backRotate: 0, backOffsetX: 0, backOffsetY: 0 };
}

/** The settings a calibration sheet is drawn with: the project's, with its back corrections or none. */
export const calibrationSheetSettings = (s: PrintSettings): PrintSettings => ({ ...s, ...calibrationBase(s) });

/** The scales on a calibration sheet, card by card in the order the back reads, each card's top, bottom, left then right. */
export function calibrationScales(project: PrintSettings, sheetGrid?: Grid): CalibrationScale[] {
  const s = calibrationSheetSettings(project);
  const g = sheetGrid ?? grid(s);
  if (g.problem || !g.perPage) return [];
  const plain: PrintSettings = { ...s, backOffsetX: 0, backOffsetY: 0 };
  const inset = insetOf(s);
  const out: CalibrationScale[] = [];
  cardSlots(g, s).forEach((slot, i) => {
    const t = trimOf(backCell(g, s, slot), s);
    const t0 = trimOf(backCell(g, plain, slot), s);
    for (const { edge, reads, out: o } of EDGES) {
      const rel = { x: o.x * (t.w / 2 - inset), y: o.y * (t.h / 2 - inset) };
      const zero = { x: t0.x + t0.w / 2 + rel.x, y: t0.y + t0.h / 2 + rel.y };
      const drawn = { x: t.x + t.w / 2 + rel.x, y: t.y + t.h / 2 + rel.y };
      const end = (v: number) => throughSheet(g, { x: zero.x + v * o.x, y: zero.y + v * o.y });
      out.push({ card: i + 1, slot, edge, reads, zero, drawn, pointer: [end(-POINTER_IN), end(POINTER_OUT)] });
    }
  });
  return out;
}

/** One scale across the edge of a back on the calibration sheet: where the cut crosses it once the sheet is cut. */
export interface BackEdgeScale {
  /** The card's number as printed on the back (calibrationScales'). */
  card: number;
  slot: number;
  edge: CalibrationEdge;
  /** As the cut test's: "x" across a card's sides (R and L), "y" across its top and bottom (D and U), as the back reads. */
  reads: "x" | "y";
  /** Where the card's edge is on a perfect back page, mm. */
  zero: Pt;
  /** Where the scale's red 0 is drawn, with Backs right and Backs down (before Turn the backs), mm. */
  at: Pt;
  box: Rect;
}

/** The scales across every back's edges, card by card as calibrationScales numbers them; one that would run into the turn-over note or a see-through scale is left off. */
export function backEdgeScales(project: PrintSettings): BackEdgeScale[] {
  const s = calibrationSheetSettings(project);
  const g = grid(s);
  if (g.problem || !g.perPage) return [];
  const plain: PrintSettings = { ...s, backOffsetX: 0, backOffsetY: 0 };
  const note = feedNote(g, { ...s, pageLabels: true }, `PAGE 1: ${feedWords(s)}`, "back")?.box;
  const middle = { x: g.pageW / 2, y: g.pageH / 2 };
  const taken = [...calibrationScales(project, g).map((k) => rungBox(k.drawn, outOf(k.edge), k.reads))];
  const out: BackEdgeScale[] = [];
  const seen = new Set<string>();
  cardSlots(g, s).forEach((slot, i) => {
    const t = trimOf(backCell(g, s, slot), s);
    const t0 = trimOf(backCell(g, plain, slot), s);
    for (const edge of ["top", "bottom", "left", "right"] as const) {
      const reads = edge === "left" || edge === "right" ? "x" : "y";
      const spot = EDGE_SCALE_PLACES.map((f) => ({ zero: edgeScaleAt(t0, edge, f), at: edgeScaleAt(t, edge, f) }))
        .map((p) => ({ ...p, box: edgeScaleBox(p.at, reads) }))
        // The scale prints turned by Turn the backs; the turn-over note doesn't.
        .find(({ box }) => !taken.some((c) => overlaps(box, c)) && !(note && overlaps(turnedBox(box, middle, s.backRotate), grow(note, 1))) && !out.some((k) => overlaps(box, k.box)));
      if (!spot) continue;
      const key = `${reads}${spot.at.x.toFixed(2)},${spot.at.y.toFixed(2)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ card: i + 1, slot, edge, reads, ...spot });
    }
  });
  return out;
}

/** What a see-through scale's rungs and numbers cover, without the front's pointer, mm. */
function rungBox(at: Pt, o: Pt, reads: "x" | "y"): Rect {
  const along = CALIBRATION_REACH + 2.6;
  const [a, b] = [-(RUNG + 3.2), ZERO + 0.3].map((v) => v * (reads === "x" ? o.y : o.x)) as [number, number];
  return reads === "x" ? { x: at.x - along, y: at.y + Math.min(a, b), w: 2 * along, h: Math.abs(b - a) } : { x: at.x + Math.min(a, b), y: at.y - along, w: Math.abs(b - a), h: 2 * along };
}

/** What a scale covers, from its numbers inside to the pointer's far end outside, mm on its page. */
function scaleBox(at: Pt, o: Pt, reads: "x" | "y"): Rect {
  const along = CALIBRATION_REACH + 2.6;
  const [inner, outer] = [RUNG + 3.2, POINTER_OUT + 0.6];
  const [u0, u1] = [-along, along];
  const corners = [
    [u0, -inner],
    [u1, -inner],
    [u0, outer],
    [u1, outer],
  ].map(([u, v]) => (reads === "x" ? { x: at.x + u!, y: at.y + v! * o.y } : { x: at.x + v! * o.x, y: at.y + u! }));
  const xs = corners.map((p) => p.x);
  const ys = corners.map((p) => p.y);
  return { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
}

const overlaps = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const grow = (r: Rect, by: number): Rect => ({ x: r.x - by, y: r.y - by, w: r.w + 2 * by, h: r.h + 2 * by });

/** The box around a rectangle turned `deg` about `c`. */
function turnedBox(r: Rect, c: Pt, deg: number): Rect {
  if (!deg) return r;
  const ps = [
    { x: r.x, y: r.y },
    { x: r.x + r.w, y: r.y },
    { x: r.x, y: r.y + r.h },
    { x: r.x + r.w, y: r.y + r.h },
  ].map((p) => turnAbout(p, c, deg));
  const xs = ps.map((p) => p.x);
  const ys = ps.map((p) => p.y);
  return { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
}

/** Helvetica's capitals stand this high, mm, at `size` points; its descenders reach a third of that below. */
const capHeight = (size: number) => (0.72 * size * 25.4) / 72;

/** Where a line of text prints, mm on its page (with its descenders), from its PDF op. */
export function textBox(g: Grid, o: Extract<PdfOp, { op: "text" }>): Rect {
  const [w, cap, desc] = [helveticaWidth(o.text, o.size), capHeight(o.size), capHeight(o.size) / 3];
  const [x, y] = [o.x / pt(1), g.pageH - o.y / pt(1)];
  if (o.up) return { x: x - cap, y: y - w, w: cap + desc, h: w };
  if (o.down) return { x: x - desc, y, w: cap + desc, h: w };
  return { x, y: y - cap, w, h: cap + desc };
}


const lineOp =
  (g: Grid) =>
  (a: Pt, b: Pt, width: number, color: RGB = BLACK): PdfOp => ({ op: "line", x1: pt(a.x), y1: pt(g.pageH - a.y), x2: pt(b.x), y2: pt(g.pageH - b.y), width: pt(width), color });

/** Text centred on a point, mm. */
const centred = (g: Grid, text: string, p: Pt, size: number, color: RGB = BLACK): PdfOp => ({
  op: "text",
  x: pt(p.x - helveticaWidth(text, size) / 2),
  y: pt(g.pageH - p.y - capHeight(size) / 2),
  size,
  text,
  color,
});

/** A paragraph of the instructions, or the 50 mm ruler. */
type Flow = { text: string; color?: RGB } | { ruler: number };

/**
 * Lays paragraphs out in a card's box, line by line, each line centred in the widest stretch of
 * it the scales leave free; the largest size from 6 pt down to 4 that fits. Null when even 4 pt
 * doesn't (a very small custom card), so the words are left off rather than run over the scales.
 */
function flowOps(g: Grid, items: Flow[], box: Rect, keepOut: Rect[]): PdfOp[] | null {
  const line = lineOp(g);
  const freeAt = (top: number, bottom: number) => {
    const blocks = keepOut.filter((k) => k.y < bottom && top < k.y + k.h).sort((a, b) => a.x - b.x);
    let best = { x: 0, w: 0 };
    let from = box.x;
    for (const k of [...blocks, { x: box.x + box.w, w: 0 }]) {
      const to = Math.min(k.x, box.x + box.w);
      if (to - from > best.w) best = { x: from, w: to - from };
      from = Math.max(from, k.x + k.w);
    }
    return best;
  };
  for (let size = 6; size >= 4 - 1e-9; size -= 0.25) {
    const [cap, lead] = [capHeight(size), (size * 25.4 * 1.3) / 72];
    const ops: PdfOp[] = [];
    let y = box.y + cap;
    let fits = true;
    const bottom = box.y + box.h;
    for (const item of items) {
      if ("ruler" in item) {
        // The ruler and its caption: a line `ruler` mm long with ticks every 5, longer every 10.
        const need = item.ruler + 2;
        let room = freeAt(y - cap, y + 2 * lead);
        while (room.w < need && y < bottom) {
          y += lead;
          room = freeAt(y - cap, y + 2 * lead);
        }
        if (room.w < need || y + 2 * lead > bottom) {
          fits = false;
          break;
        }
        const x0 = room.x + (room.w - item.ruler) / 2;
        const ry = y - cap / 2;
        ops.push(line({ x: x0, y: ry }, { x: x0 + item.ruler, y: ry }, 0.3));
        for (let d = 0; d <= item.ruler + 1e-9; d += 5) ops.push(line({ x: x0 + d, y: ry - (d % 10 === 0 ? 1.5 : 0.8) }, { x: x0 + d, y: ry }, 0.15));
        y += lead;
        const caption = `This line is ${item.ruler} mm at actual size (100%).`;
        ops.push(centred(g, caption, { x: room.x + room.w / 2, y: y - cap / 2 }, size));
        y += lead * 1.4;
        continue;
      }
      const words = item.text.split(/\s+/).filter(Boolean);
      while (words.length) {
        if (y > bottom) {
          fits = false;
          break;
        }
        const room = freeAt(y - cap, y + cap / 3);
        let n = 0;
        while (n < words.length && helveticaWidth(words.slice(0, n + 1).join(" "), size) <= room.w) n++;
        if (!n) {
          // Not even one word fits beside the scales here: try the next line down.
          if (room.w >= 20) {
            fits = false;
            break;
          }
          y += lead;
          continue;
        }
        ops.push(centred(g, words.splice(0, n).join(" "), { x: room.x + room.w / 2, y: y - cap / 2 }, size, item.color));
        y += lead;
      }
      if (!fits) break;
      y += lead * 0.4;
    }
    if (fits && y - lead * 1.4 <= bottom) return ops;
  }
  return null;
}

// backSettingsWords is defined in layout.ts and re-exported above.

/** The calibration front's edge scales and numbered paper gauges, placed by the layout alone, so the reader finds them as the sheet prints them. */
function frontFurniture(s: PrintSettings, g: Grid, scales: ReturnType<typeof calibrationScales>, slots: number[]): { edges: CutTestScale[]; clear: Rect[]; gauges: PaperGauge[] } {
  // The cut test's scales, but not where the turn-over note or a pointer (on a very small card) prints.
  const { marks, bands } = cutTestKeepOut(g, s);
  const pointerBox = ([a, b]: [Pt, Pt]): Rect => grow({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) }, 0.8);
  const edges = cutTestScales(s).filter((k) => !k.underNote && !scales.some((x) => overlaps(k.box, pointerBox(x.pointer))));
  const clear = [...marks, ...bands, ...edges.map((k) => k.box)];
  const { noteBox } = sheetChrome({ v: 1, name: "", cards: [], back: null, settings: s }, [], "front", { sheet: 0, total: 1, mode: "duplex", backPage: 2 });
  const avoid = [...slots.map((slot) => grow(trimOf(frontCell(g, s, slot), s), 1)), ...(noteBox ? [grow(noteBox, 1)] : []), ...clear];
  return { edges, clear, gauges: paperGauges(g, "front", avoid) };
}

/** The front's edge scales as the calibration sheet prints them: on every card, whatever slots the project's own cards fill. */
export function calibrationFrontScales(project: PrintSettings): CutTestScale[] {
  const s = calibrationSheetSettings(project);
  const g = grid(s);
  if (g.problem || !g.perPage) return [];
  return frontFurniture(s, g, calibrationScales(s, g), cardSlots(g, s)).edges;
}

/** The calibration sheet's front paper gauges, numbered 1, 2, 3 ... as it prints them (the back's are lettered). */
export function calibrationFrontGauges(project: PrintSettings): PaperGauge[] {
  const s = calibrationSheetSettings(project);
  const g = grid(s);
  if (g.problem || !g.perPage) return [];
  return frontFurniture(s, g, calibrationScales(s, g), cardSlots(g, s)).gauges;
}

/**
 * The calibration sheet's two pages: page 1 for the first pass (the front), page 2 for the other
 * side, turned by Turn the backs like any back page. Only thin lines, small text, the feed note's
 * two small arrows and, on the front, the project's registration marks: no cards and no fills.
 */
export function calibrationPages(project: PrintSettings, made?: string, about?: SheetAbout): PdfPage[] {
  const s = calibrationSheetSettings(project);
  const g = grid(s);
  const kind = s.calibrationCorrected ? "corrections on" : "raw, corrections off";
  if (g.problem || !g.perPage) return [];
  const size = { width: pt(g.pageW), height: pt(g.pageH), ...(turnedToPortrait(g, s) ? { portrait: true } : {}) };
  const line = lineOp(g);
  const c = { x: g.pageW / 2, y: g.pageH / 2 };
  const scales = calibrationScales(s, g);
  const slots = cardSlots(g, s);
  // Clear of `keepOut`: the edge scales, so the cut and not this line is read there, and the marks.
  // Its corners are the cut's own, with lines round them to read a curve cut wrong by.
  const outline = (t: Rect, color: RGB, keepOut: Rect[]): PdfOp[] => {
    const r = Math.min(cutRadius(s), t.w / 2, t.h / 2);
    const straight = clipLines(
      [
        { x1: t.x + r, y1: t.y, x2: t.x + t.w - r, y2: t.y },
        { x1: t.x + t.w, y1: t.y + r, x2: t.x + t.w, y2: t.y + t.h - r },
        { x1: t.x + r, y1: t.y + t.h, x2: t.x + t.w - r, y2: t.y + t.h },
        { x1: t.x, y1: t.y + r, x2: t.x, y2: t.y + t.h - r },
      ],
      keepOut,
      0.05,
    );
    return [...straight.map((l) => line({ x: l.x1, y: l.y1 }, { x: l.x2, y: l.y2 }, 0.1, color)), ...cornerCurveOps(g, [t], r, keepOut)];
  };
  // What the scales (on the back) and pointers (on the front) take up on a card, so its words go round them.
  const mirrored = (o: Pt): Pt => (g.mirrorColumns ? { x: -o.x, y: o.y } : { x: o.x, y: -o.y });
  const keepOutOn = (slot: number, side: "front" | "back") =>
    scales.filter((k) => k.slot === slot).map((k) => (side === "back" ? scaleBox(k.drawn, outOf(k.edge), k.reads) : scaleBox(throughSheet(g, k.zero), mirrored(outOf(k.edge)), k.reads)));
  // Words go between the top and bottom scales, round the side ones.
  const inset = insetOf(s);
  const inner = (t: Rect): Rect => ({ x: t.x + 2, y: t.y + inset + RUNG + 3.6, w: t.w - 4, h: t.h - 2 * (inset + RUNG + 3.6) });

  // ---- Page 1, the front: card outlines, the pointers, the words, the feed note and the label.
  // Labelled whatever the cards' sheets do: the back's label is the record of what it was printed with.
  const labelled: PrintSettings = { ...s, pageLabels: true };
  const furniture = frontFurniture(s, g, scales, slots);
  const frontClear = furniture.clear;
  let backEdges = backEdgeScales(project);
  const chromeWith = (exclude: Rect[]) =>
    sheetChrome({ v: 1, name: `Calibration sheet (${kind})`, cards: [], back: null, settings: labelled }, [], "front", { sheet: 0, total: 1, mode: "duplex", backPage: 2, made, about, exclude });
  let chrome = chromeWith([...furniture.edges.map((k) => k.box), ...furniture.gauges.map((x) => paperGaugeBox(g, x))]);
  const front: PdfOp[] = [];
  for (const slot of slots) front.push(...outline(trimOf(frontCell(g, s, slot), s), GREY, frontClear));
  front.push(...markOps(g, s));
  // Each front's number (the cut test's: its slot's), in the first corner clear of the scales and marks.
  for (const slot of slots) {
    const t = trimOf(frontCell(g, s, slot), s);
    const text = `Front ${slot + 1}`;
    const w = helveticaWidth(text, 6);
    const dx = Math.min(4, t.w / 10) + w / 2;
    const spots = [t.y + 4, t.y + t.h - 4].flatMap((y) => [t.x + dx, t.x + t.w - dx].map((x) => centred(g, text, { x, y }, 6, GREY) as Extract<PdfOp, { op: "text" }>));
    const spot = spots.find((o) => ![...frontClear, ...keepOutOn(slot, "front")].some((k) => overlaps(grow(textBox(g, o), 0.3), k)));
    if (spot) front.push(spot);
  }
  for (const k of scales) front.push(line(k.pointer[0], k.pointer[1], POINTER_WIDTH));
  // The front's words on the first card across its top; the back's on a card that isn't behind it.
  const frontSlot = Math.min(...slots);
  const frontWords: Flow[] = [
    { text: "CALIBRATION SHEET, PAGE 1 (FRONT)", color: BLUE },
    { text: "Print at actual size (100%, not Fit) with your card printer settings. Test feed on plain paper, then calibrate on the card stock you print cards on." },
    {
      text: chrome.note.length
        ? "Then print page 2 on its other side, fed exactly as you feed the cards: the note at the sheet's edge says how."
        : `Then print page 2 on its other side, fed exactly as you feed the cards: ${turnedByHand(s) ? `turn the sheet over and put the ${s.flip === "hand-same" ? "same" : "other"} end into the printer first` : `turn the sheet over its ${s.flip} edge`}.`,
    },
    { text: "Read it from the back side against a window, lamp or flashlight: the instructions are there." },
    { ruler: 50 },
    {
      text: `Then cut it${s.registration === "none" ? "" : " with its own cut file (beside this PDF in Yama)"} and read where the cut crosses each card's edge scales, by its number (red is 0, lines 0.5 mm apart; R and D plus, L and U minus).${s.registration === "none" ? "" : " Type them in Yama: Calibrate -> Cut, or Layout -> Cutter in a project."}`,
    },
    ...(cornerWords(s) ? [{ text: cornerWords(s) }] : []),
  ];
  const frontCard = trimOf(frontCell(g, s, frontSlot), s);
  // One card alone carries both sides' words: the front's in its top half, the back's in the half behind the other.
  const frontBox = slots.length === 1 ? { ...inner(frontCard), h: inner(frontCard).h / 2 } : inner(frontCard);
  const frontFlow = (extra: Flow[]) =>
    [7, 6, 5, 4, 3, 2].map((n) => [...frontWords.slice(0, 1), ...extra, ...frontWords.slice(1, n)]).reduce<PdfOp[] | null>((done, w) => done ?? flowOps(g, w, frontBox, [...frontClear, ...keepOutOn(frontSlot, "front")]), null);
  // A label line the edge scales left no margin for goes in a card that carries neither side's words,
  // else with the front's words, else in the margin after all, over the scales it needs the room of.
  const said = chrome.label.flatMap((o) => (o.op === "text" ? [o.text] : [])).join(" ");
  const settingsWords = sheetSettingsWords(labelled, "front", about);
  const unsaid: Flow[] = [
    ...(said.includes("Calibration sheet") ? [] : [{ text: [`Calibration sheet (${kind})`, sheetOffsetsWords(s, "front"), made].filter(Boolean).join(", ") }]),
    ...(chrome.label.length > 1 ? [] : [{ text: settingsWords }]),
  ];
  const spareSlot = slots.find((slot) => slot !== frontSlot && slot !== slots.find((x) => x !== frontSlot));
  const spare = unsaid.length && spareSlot !== undefined ? flowOps(g, unsaid, inner(trimOf(frontCell(g, s, spareSlot), s)), [...frontClear, ...keepOutOn(spareSlot, "front")]) : null;
  const withWords = unsaid.length && !spare ? frontFlow(unsaid) : null;
  if (unsaid.length && !spare && !withWords) chrome = chromeWith([]);
  front.push(...(spare ?? []), ...(withWords ?? frontFlow([]) ?? []));
  const frontLabels = chrome.label.flatMap((o) => (o.op === "text" ? [textBox(g, o)] : []));
  const free = (r: Rect) => !frontLabels.some((l) => overlaps(l, r));
  front.push(...edgeScaleOps(g, furniture.edges.filter((k) => free(k.box))), ...paperGaugeOps(g, furniture.gauges.filter((x) => free(paperGaugeBox(g, x)))));
  front.push(...chrome.label, ...chrome.note);

  // ---- Page 2, the back: outlines and scales drawn with every back setting, card numbers, the words, gauges and label.
  const back: PdfOp[] = [];
  const backOutlines = backEdges.map((k) => k.box);
  for (const slot of slots) back.push(...outline(trimOf(backCell(g, s, slot), s), [0.75, 0.75, 0.75], backOutlines));
  const steps = Math.round(CALIBRATION_REACH / CALIBRATION_STEP);
  for (const k of scales) {
    const [o, axis] = [outOf(k.edge), axisOf(k)];
    const at = (u: number, v: number): Pt => ({ x: k.drawn.x + u * axis.x + v * o.x, y: k.drawn.y + u * axis.y + v * o.y });
    for (let i = -steps; i <= steps; i++) {
      const u = i * CALIBRATION_STEP;
      const whole = i % 2 === 0;
      const half = i === 0 ? ZERO : whole ? RUNG : RUNG * 0.7;
      back.push(line(at(u, -half), at(u, half), i === 0 ? 0.2 : whole ? 0.12 : 0.08, i === 0 ? BLUE : BLACK));
      // Numbered every 2 mm, inside the card: every mm would crowd the digits.
      if (i && whole && Math.round(u) % 2 === 0) back.push(centred(g, String(Math.abs(Math.round(u))), at(u, -(RUNG + 1.5)), 4.5));
    }
    const far = CALIBRATION_REACH + 1.6;
    const [lo, hi] = k.reads === "x" ? ["L", "R"] : ["U", "D"];
    back.push(centred(g, lo, at(-far, 0), 6), centred(g, hi, at(far, 0), 6));
  }
  const backSlot = slots.find((slot) => slot !== frontSlot);
  const backWords: Flow[] = [
    { text: "CALIBRATION SHEET, PAGE 2 (BACK)", color: BLUE },
    { text: "Hold this side against a window, bright lamp or phone flashlight, writing upright. The dark line showing through is where the blue 0 line should be." },
    { text: "Lines are 0.5 mm apart, longer each mm, numbered every 2 mm. Read where the dark line crosses each scale: R or L on top/bottom, D or U on sides, like R 0.5 or U 0.3." },
    { text: "Type them in Yama by card number: Calibrate -> Backs, or Layout -> Backs in a project. It works out one turn and one move of the whole back page." },
    { text: `Edge gauges (letters here, numbers on front): gap from paper edge to blue line (${PAPER_GAP} mm if straight; opposite edges sum to ${2 * PAPER_GAP} mm, more means scaled).` },
    { text: `After cutting, the red scales across each card's edges say where the cut landed on this side.${s.registration === "none" ? "" : " Type them under the front's."}` },
  ];
  const wordsSlot = backSlot ?? frontSlot;
  // Each card's number at its middle, to type its readings against; the card with the words has it first among them.
  for (const slot of slots) {
    if (slot === wordsSlot) continue;
    const t = trimOf(backCell(g, s, slot), s);
    // Smaller, then just the number, on a card too small to hold it clear of its scales.
    const n = slots.indexOf(slot) + 1;
    const tries: [string, number][] = [...[8, 6, 5].map((size): [string, number] => [`Card ${n}`, size]), [String(n), 6], [String(n), 4]];
    const number = tries
      .map(([text, size]) => centred(g, text, { x: t.x + t.w / 2, y: t.y + t.h / 2 }, size) as Extract<PdfOp, { op: "text" }>)
      .find((o) => !keepOutOn(slot, "back").some((k) => overlaps(grow(textBox(g, o), 0.3), k)));
    if (number) back.push(number);
  }
  const wordsCard = trimOf(backCell(g, s, wordsSlot), s);
  // One card alone: its words go on the half of it away from the front's.
  const wordsBox = backSlot === undefined ? backHalfAwayFrom(g, inner(wordsCard)) : inner(wordsCard);
  // Turn-over note and arrows on the back too, so either side can be printed first.
  const backNoteText = `PAGE 1: ${feedWords(s)}`;
  const backFn = feedNote(g, labelled, backNoteText, "back");
  const backNote = backFn ? noteOps(g, labelled, backNoteText, "back") : [];
  const backNoteBox = backNote.length ? backFn!.box : undefined;
  const edgeBoxes = backEdges.map((k) => turnedBox(k.box, c, s.backRotate));
  // The settings lead, so a label cut short on a narrow page loses the date and name first.
  const extraOffsets = sheetOffsetsWords({ ...s, backRotate: 0, backOffsetX: 0, backOffsetY: 0 }, "front");
  const compactExtra = extraOffsets ? sheetOffsetsCompact({ ...s, backRotate: 0, backOffsetX: 0, backOffsetY: 0 }, "front") : "";
  const printedWith = s.calibrationCorrected ? `Back printed with corrections on: ${backSettingsWords(s)}` : `Back printed raw, corrections off (${backSettingsWords(s)})`;
  const printedAll = extraOffsets ? `${printedWith}, ${extraOffsets}` : printedWith;
  const compactPrintedWith = s.calibrationCorrected
    ? `Corrections on: ${sheetOffsetsCompact({ ...s, offsetX: 0, offsetY: 0, cutShiftX: 0, cutShiftY: 0 }, "back") || "Back 0.00° R0.00 D0.00 mm"}`
    : "Corrections off (Back 0.00° R0.00 D0.00 mm)";
  const compactAll = compactExtra ? `${compactPrintedWith}, ${compactExtra}` : compactPrintedWith;
  const backLabelWith = (exclude: Rect[]) => labelOps(
    g,
    labelled,
    `${printedAll}, calibration sheet${made ? `, ${made}` : ""}`,
    "back",
    backNote.length ? backFn!.edge : undefined,
    backNoteBox,
    { mustFit: printedAll, compactText: `${compactAll}, calibration sheet${made ? `, ${made}` : ""}`, compactMustFit: compactAll },
    { exclude },
  );
  let backLabel = backLabelWith(edgeBoxes);
  // With no margin for the label, or one too short for all the settings, they go with the words: the sheet must say what it was printed with.
  const labelHasAll = backLabel.some((o) => o.op === "text" && o.text.includes(backSettingsWords(s)) && (!extraOffsets || o.text.includes(extraOffsets)));
  const words: Flow[] = [{ text: `Card ${slots.indexOf(wordsSlot) + 1}` }, ...backWords, ...(labelHasAll ? [] : [{ text: `${printedAll}.` }])];
  // On a small card, the words that matter most (how to read it before where to type it); on a tiny one, none.
  const shorter = [words, [0, 1, 2, 3, 4, 6, 7], [0, 1, 2, 3, 6, 7], [0, 1, 2, 3, 7], [0, 2, 3, 7], [0, 2, 7], [0, 2]].map((pick) => (Array.isArray(pick) && typeof pick[0] === "number" ? (pick as number[]).flatMap((i) => (words[i] ? [words[i]!] : [])) : (pick as Flow[])));
  const backFlow = (choices: Flow[][]) => choices.reduce<PdfOp[] | null>((done, w) => done ?? flowOps(g, w, wordsBox, [...keepOutOn(wordsSlot, "back"), ...backOutlines]), null);
  // The last, two lines alone, is only for a sheet whose label has the settings.
  let backText = backFlow(labelHasAll ? shorter : shorter.slice(0, -1));
  if (!backText && !labelHasAll) {
    // No room on the card either: in the margin after all, in place of the edge scales it covers.
    backLabel = backLabelWith([]);
    const over = backLabel.flatMap((o) => (o.op === "text" ? [textBox(g, o)] : []));
    backEdges = backEdges.filter((k) => !over.some((l) => overlaps(l, turnedBox(k.box, c, s.backRotate))));
    backText = backLabel.length ? backFlow(shorter) : backFlow([[{ text: `${compactAll}.` }]]);
  }
  back.push(...edgeScaleOps(g, backEdges), ...(backText ?? []));
  // The back's paper gauges sit in unrotated paper coordinates: card trims turn with backRotate,
  // while backLabel and backNote are already drawn unrotated in paper coordinates.
  const backAvoid = [
    ...slots.map((slot) => turnedBox(grow(trimOf(backCell(g, s, slot), s), 1), c, s.backRotate)),
    ...backLabel.map((o) => grow(textBox(g, o as Extract<PdfOp, { op: "text" }>), 1)),
    ...(backNoteBox ? [grow(backNoteBox, 1)] : []),
    ...edgeBoxes,
  ];
  back.push(...paperGaugeOps(g, paperGauges(g, "back", backAvoid), s.backRotate));
  back.push(...backLabel, ...backNote);

  return [
    { ...size, ops: front },
    { ...size, ops: back, ...(s.backRotate ? { rotate: s.backRotate } : {}) },
  ];
}

/** On a sheet of one card the front's words are across its top; behind it, that is the back's top (columns mirrored) or bottom (rows mirrored). */
function backHalfAwayFrom(g: Grid, box: Rect): Rect {
  const half = box.h / 2;
  return g.mirrorColumns ? { ...box, y: box.y + half, h: half } : { ...box, h: half };
}

/**
 * Reads a calibration sheet from the corrections it was printed with (calibrationBase: the current
 * ones, or none on a raw sheet, whose fix is then the whole one). `readings` follow
 * calibrationScales' order.
 */
export function readCalibration(project: PrintSettings, readings: (number | null | undefined)[], scales: CalibrationScale[] = calibrationScales(project)): CalibrationFix | string {
  const g = grid(calibrationSheetSettings(project));
  return fitBackPage(calibrationBase(project), { w: g.pageW, h: g.pageH }, scales, readings);
}

/**
 * Reads the back's edge scales off the cut sheet: where the cut crossed each, mm, plus for R or D as
 * the back reads, in backEdgeScales' order. The cut missed by its own error too, which the front's
 * scales say (`front`: their fit and the readings it came from); less that, seen from the back, a
 * reading is what a light held behind the sheet would show at that edge, so the fix is right for
 * cards cut once Cut offset is. For card stock too thick or shiny to see through. `project` is the
 * sheet's own settings: the back alignment it was printed with, whatever the project has now.
 */
export function readBackEdges(
  project: PrintSettings,
  front: { fit: CutReading; readings: (number | null | undefined)[]; scales: CutTestScale[] },
  readings: (number | null | undefined)[],
  scales: BackEdgeScale[] = backEdgeScales(project),
): CalibrationFix | string {
  const g = grid(calibrationSheetSettings(project));
  const { fit } = front;
  // From one part of the sheet, a tenth of a millimetre misread looks like a turn, and across the page that's most of one.
  if (!fit.covers) return "Read the fronts of cards in opposite corners of the sheet too: the backs are worked out against where the cut landed all over it.";
  // Two readings in opposite corners still can't tell a turned cut from a turned back page (a sheet with one card never can: all of it read is enough).
  if (fit.model === "shift" && fit.used < front.scales.length) return "Read more of the fronts' scales too, a card's four sides in two opposite corners: with these, a turned cut would pass for a turned back.";
  const a = (fit.turn * Math.PI) / 180;
  // The fit's shift is the average of the readings, so its turn and stretch run from the middle of the scales read.
  const middle = (reads: "x" | "y"): Pt => {
    const on = front.scales.filter((k, i) => k.reads === reads && typeof front.readings[i] === "number");
    const mean = (f: (k: CutTestScale) => number) => (on.length ? on.reduce((sum, k) => sum + f(k), 0) / on.length : 0);
    return { x: mean((k) => k.at.x), y: mean((k) => k.at.y) };
  };
  const [mx, my] = [middle("x"), middle("y")];
  const seen = readings.map((v, i) => {
    const k = scales[i];
    if (typeof v !== "number" || !Number.isFinite(v) || !k) return null;
    const p = throughSheet(g, k.zero);
    const cut = k.reads === "x" ? fit.shift.x - a * (p.y - mx.y) + (fit.stretch.x / 100) * (p.x - mx.x) : fit.shift.y + a * (p.x - my.x) + (fit.stretch.y / 100) * (p.y - my.y);
    // Seen from the back, the way across the turn runs the other way.
    return v - (k.reads === (g.mirrorColumns ? "x" : "y") ? -cut : cut);
  });
  return fitBackPage(calibrationBase(project), { w: g.pageW, h: g.pageH }, scales, seen);
}

/**
 * Sheets that say the settings are further apart than this, mm, weren't fed alike: a printer's own
 * wander averages out (Card Maker's four sheets, 1.1 mm apart), but on 30 December 2026 and 1 January
 * 2027 the same paper sat 0.9 mm across from itself in the feeder, and the average of the two sheets,
 * 1.75 mm apart, was right for neither. The server holds the same limit (mcp/print.rs `TOO_FAR`).
 */
export const CALIBRATION_TOO_FAR = 1.5;

/** Whether a log's sheets are too far apart for their average to mean anything. */
export const tooFarApart = (s: Pick<CalibrationSummary, "range">) => Math.max(s.range.backOffsetX, s.range.backOffsetY) > CALIBRATION_TOO_FAR + 1e-9;

/** A sheet's record for its profile's calibration log, from its readings (in calibrationScales' order). */
export function calibrationRecord(
  project: PrintSettings,
  readings: (number | null | undefined)[],
  fix: CalibrationFix,
  date: string,
  id: string,
  scales: CalibrationScale[] = calibrationScales(project),
  paper?: string,
): CalibrationRecord {
  const base = calibrationBase(project);
  const stock = paper?.trim();
  return {
    id,
    date,
    fed: { flip: project.flip, landscape: project.landscape },
    printedWith: { ...base, corrected: project.calibrationCorrected },
    readings: Object.fromEntries(scales.flatMap((k, i) => (typeof readings[i] === "number" ? [[`${k.card}-${k.edge}`, readings[i]!] as const] : []))),
    says: fix.says,
    spread: fix.spread,
    ...(stock ? { paper: stock } : {}),
  };
}
