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
import { backCell, backSettingsWords, feedNote, feedWords, frontCell, grid, helveticaWidth, sheetOffsetsCompact, sheetOffsetsWords, trimOf, turnedToPortrait, type Grid, type Rect } from "./layout";
import { pt, type PdfOp, type PdfPage } from "./pdf";
import { labelOps, noteOps, sheetChrome, type SheetAbout } from "./sheet";
import type { BackFit, CalibrationRecord, PrintSettings } from "./types";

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
/** A reading set this far from one whole-page move, mm (root mean square), is likelier a misread or a scaled print than the printer. */
export const CALIBRATION_MISFIT = 0.35;

/** Paper-edge gauges: lines 3 to 6 mm in from the paper's edge, 0.5 mm apart, the blue one 4 mm in. */
export const PAPER_GAP = 4;
const PAPER_NEAR = 3;
const PAPER_FAR = 6;
/** Half a paper gauge's lines, mm. */
const HALF = 2;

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

/** A gauge at the paper's edge: how a pass fed against the paper itself. */
export interface PaperGauge {
  /** 1, 2, 3 ... on the front; A, B, C ... on the back. */
  label: string;
  edge: CalibrationEdge;
  /** The blue line's middle, PAPER_GAP in from the paper's edge, mm on the paper as it prints. */
  at: Pt;
  /** Toward the paper's edge. */
  out: Pt;
  /** Which way along the edge its label sits from the lines. */
  labelSide: 1 | -1;
}

const letterOf = (i: number) => (i < 26 ? String.fromCharCode(65 + i) : `${String.fromCharCode(65 + Math.floor(i / 26) - 1)}${String.fromCharCode(65 + (i % 26))}`);

/**
 * Paper-edge gauges for one side: two along each paper edge where both fit clear of everything in
 * `avoid` (the cards, the label, the feed note: mm on the paper as it prints), at least a third of
 * the edge apart, read as the gap from the paper's edge to the blue line. The front's are
 * numbered, the back's lettered, so the two can't be mixed up.
 */
export function paperGauges(g: Grid, side: "front" | "back", avoid: Rect[]): PaperGauge[] {
  const [W, H] = [g.pageW, g.pageH];
  // Along the edge, the unit direction the lines' "side" runs (see paperGaugeOps).
  const acrossSign: Record<CalibrationEdge, 1 | -1> = { top: 1, bottom: -1, left: -1, right: 1 };
  const footprint = (edge: CalibrationEdge, along: number, labelSide: 1 | -1): Rect => {
    const [s0, s1] = labelSide < 0 ? [-(HALF + 5), HALF + 1.8] : [-(HALF + 1.8), HALF + 5];
    const [a0, a1] = acrossSign[edge] > 0 ? [along + s0, along + s1] : [along - s1, along - s0];
    const depth = PAPER_FAR + 0.8;
    if (edge === "left") return { x: 0, y: a0, w: depth, h: a1 - a0 };
    if (edge === "right") return { x: W - depth, y: a0, w: depth, h: a1 - a0 };
    if (edge === "top") return { x: a0, y: 0, w: a1 - a0, h: depth };
    return { x: a0, y: H - depth, w: a1 - a0, h: depth };
  };
  const clear = (r: Rect) => r.x >= 0 && r.y >= 0 && r.x + r.w <= W && r.y + r.h <= H && !avoid.some((a) => overlaps(r, a));
  const out: Omit<PaperGauge, "label">[] = [];
  for (const edge of ["top", "left", "right", "bottom"] as CalibrationEdge[]) {
    const length = edge === "left" || edge === "right" ? H : W;
    const fractions = [0.15, 0.1, 0.2, 0.25, 0.05, 0.3, 0.35, 0.4, 0.45, 0.5];
    // The label goes on the side away from the edge's middle, where there's more paper.
    const nearSide = (acrossSign[edge] > 0 ? -1 : 1) as 1 | -1;
    const near = fractions.map((f) => f * length).find((a) => clear(footprint(edge, a, nearSide)));
    const far = fractions.map((f) => length - f * length).find((a) => clear(footprint(edge, a, (-nearSide) as 1 | -1)));
    if (near === undefined || far === undefined || far - near < length / 3) continue;
    for (const [along, labelSide] of [
      [near, nearSide],
      [far, -nearSide],
    ] as [number, 1 | -1][]) {
      const at = edge === "left" ? { x: PAPER_GAP, y: along } : edge === "right" ? { x: W - PAPER_GAP, y: along } : edge === "top" ? { x: along, y: PAPER_GAP } : { x: along, y: H - PAPER_GAP };
      out.push({ edge, at, out: outOf(edge), labelSide });
    }
  }
  // Labelled in reading order round the sheet: along the top, down each side, then along the bottom.
  const order = (x: Omit<PaperGauge, "label">) => (x.edge === "top" ? [0, x.at.x] : x.edge === "left" ? [1, x.at.y] : x.edge === "right" ? [2, x.at.y] : [3, x.at.x]);
  return out
    .sort((a, b) => order(a)[0]! - order(b)[0]! || order(a)[1]! - order(b)[1]!)
    .map((x, i) => ({ ...x, label: side === "front" ? String(i + 1) : letterOf(i) }));
}

/**
 * The paper gauges' drawing. `turn`: the page's Turn the backs; a back's gauges are drawn turned
 * back by it, so they print square to the paper and show how the sheet fed, not how it was set.
 */
export function paperGaugeOps(g: Grid, gauges: PaperGauge[], turn = 0): PdfOp[] {
  const c = { x: g.pageW / 2, y: g.pageH / 2 };
  const line = lineOp(g);
  const ops: PdfOp[] = [];
  for (const gauge of gauges) {
    const { at, out } = gauge;
    const across = { x: -out.y, y: out.x };
    const p = (depth: number, side: number) => turnAbout({ x: at.x + out.x * depth + across.x * side, y: at.y + out.y * depth + across.y * side }, c, -turn);
    for (let from = PAPER_FAR; from >= PAPER_NEAR - 1e-9; from -= 0.5) {
      const depth = PAPER_GAP - from;
      const blue = Math.abs(depth) < 1e-9;
      const whole = Math.abs(from - Math.round(from)) < 1e-9;
      ops.push(line(p(depth, -HALF), p(depth, HALF), blue ? 0.2 : whole ? 0.12 : 0.08, blue ? BLUE : BLACK));
      // The 3 mm line's number would fall where most printers can't ink.
      if (whole && from > PAPER_NEAR) ops.push(centred(g, String(Math.round(from)), p(depth, (Math.round(from) % 2 ? 1 : -1) * (HALF + 0.9)), 3.5));
    }
    ops.push(centred(g, gauge.label, p(PAPER_GAP - (PAPER_FAR + PAPER_NEAR) / 2, gauge.labelSide * (HALF + 3.4)), 6));
  }
  return ops;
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

/**
 * The calibration sheet's two pages: page 1 for the first pass (the front), page 2 for the other
 * side, turned by Turn the backs like any back page. Only thin lines, small text and the feed
 * note's two small arrows: no cards, no fills, no registration marks (nothing is cut).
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
  const outline = (t: Rect, color: RGB): PdfOp[] => [
    line({ x: t.x, y: t.y }, { x: t.x + t.w, y: t.y }, 0.1, color),
    line({ x: t.x + t.w, y: t.y }, { x: t.x + t.w, y: t.y + t.h }, 0.1, color),
    line({ x: t.x + t.w, y: t.y + t.h }, { x: t.x, y: t.y + t.h }, 0.1, color),
    line({ x: t.x, y: t.y + t.h }, { x: t.x, y: t.y }, 0.1, color),
  ];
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
  const chrome = sheetChrome({ v: 1, name: `Calibration sheet (${kind})`, cards: [], back: null, settings: labelled }, [], "front", { sheet: 0, total: 1, mode: "duplex", backPage: 2, made, about });
  const front: PdfOp[] = [];
  for (const slot of slots) front.push(...outline(trimOf(frontCell(g, s, slot), s), GREY));
  for (const k of scales) front.push(line(k.pointer[0], k.pointer[1], POINTER_WIDTH));
  // The front's words on the first card across its top; the back's on a card that isn't behind it.
  const frontSlot = Math.min(...slots);
  const frontWords: Flow[] = [
    { text: "CALIBRATION SHEET, PAGE 1 (FRONT)", color: BLUE },
    { text: "Print at actual size (100%, not Fit) with your card printer settings. Test feed on plain paper, then calibrate on the card stock you print cards on." },
    {
      text: chrome.note.length
        ? "Then print page 2 on its other side, fed exactly as you feed the cards: the note at the sheet's edge says how."
        : `Then print page 2 on its other side, fed exactly as you feed the cards: ${s.flip === "hand" ? "turn the sheet over and put the other end into the printer first" : `turn the sheet over its ${s.flip} edge`}.`,
    },
    { text: "Read it from the back side against a window, lamp or flashlight: the instructions are there." },
    { ruler: 50 },
  ];
  const frontCard = trimOf(frontCell(g, s, frontSlot), s);
  // One card alone carries both sides' words: the front's in its top half, the back's in the half behind the other.
  const frontBox = slots.length === 1 ? { ...inner(frontCard), h: inner(frontCard).h / 2 } : inner(frontCard);
  front.push(...([frontWords, frontWords.slice(0, 4), frontWords.slice(0, 3), frontWords.slice(0, 2)].reduce<PdfOp[] | null>((done, w) => done ?? flowOps(g, w, frontBox, keepOutOn(frontSlot, "front")), null) ?? []));
  const frontAvoid = [...slots.map((slot) => grow(trimOf(frontCell(g, s, slot), s), 1)), ...chrome.label.map((o) => grow(textBox(g, o as Extract<PdfOp, { op: "text" }>), 1)), ...(chrome.noteBox ? [grow(chrome.noteBox, 1)] : [])];
  front.push(...paperGaugeOps(g, paperGauges(g, "front", frontAvoid)));
  front.push(...chrome.label, ...chrome.note);

  // ---- Page 2, the back: outlines and scales drawn with every back setting, card numbers, the words, gauges and label.
  const back: PdfOp[] = [];
  for (const slot of slots) back.push(...outline(trimOf(backCell(g, s, slot), s), [0.75, 0.75, 0.75]));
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
    { text: "Type them in Yama, Layout -> Backs -> Calibration sheet, by card number. It works out one turn and one move of the whole back page." },
    { text: `Edge gauges (letters here, numbers on front): gap from paper edge to blue line (${PAPER_GAP} mm if straight; opposite edges sum to ${2 * PAPER_GAP} mm — more means scaled).` },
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
  // The settings lead, so a label cut short on a narrow page loses the date and name first.
  const extraOffsets = sheetOffsetsWords({ ...s, backRotate: 0, backOffsetX: 0, backOffsetY: 0 }, "front");
  const compactExtra = extraOffsets ? sheetOffsetsCompact({ ...s, backRotate: 0, backOffsetX: 0, backOffsetY: 0 }, "front") : "";
  const printedWith = s.calibrationCorrected ? `Back printed with corrections on: ${backSettingsWords(s)}` : `Back printed raw, corrections off (${backSettingsWords(s)})`;
  const printedAll = extraOffsets ? `${printedWith}, ${extraOffsets}` : printedWith;
  const compactPrintedWith = s.calibrationCorrected
    ? `Corrections on: ${sheetOffsetsCompact({ ...s, offsetX: 0, offsetY: 0, cutShiftX: 0, cutShiftY: 0 }, "back") || "Back 0.00° R0.00 D0.00 mm"}`
    : "Corrections off (Back 0.00° R0.00 D0.00 mm)";
  const compactAll = compactExtra ? `${compactPrintedWith}, ${compactExtra}` : compactPrintedWith;
  const backLabel = labelOps(
    g,
    labelled,
    `${printedAll}, calibration sheet${made ? `, ${made}` : ""}`,
    "back",
    backNote.length ? backFn!.edge : undefined,
    backNoteBox,
    { mustFit: printedAll, compactText: `${compactAll}, calibration sheet${made ? `, ${made}` : ""}`, compactMustFit: compactAll },
  );
  // With no margin for the label, or one too short for all the settings, they go with the words: the sheet must say what it was printed with.
  const labelHasAll = backLabel.some((o) => o.op === "text" && o.text.includes(backSettingsWords(s)) && (!extraOffsets || o.text.includes(extraOffsets)));
  const words: Flow[] = [{ text: `Card ${slots.indexOf(wordsSlot) + 1}` }, ...backWords, ...(labelHasAll ? [] : [{ text: `${printedAll}.` }])];
  // On a small card, the words that matter most (how to read it before where to type it); on a tiny one, none.
  const shorter = [words, [0, 1, 2, 3, 6], [0, 2, 3, 6], [0, 2, 6], [0, 2]].map((pick) => (Array.isArray(pick) && typeof pick[0] === "number" ? (pick as number[]).flatMap((i) => (words[i] ? [words[i]!] : [])) : (pick as Flow[])));
  back.push(...(shorter.reduce<PdfOp[] | null>((done, w) => done ?? flowOps(g, w, wordsBox, keepOutOn(wordsSlot, "back")), null) ?? []));
  // The back's paper gauges sit in unrotated paper coordinates: card trims turn with backRotate,
  // while backLabel and backNote are already drawn unrotated in paper coordinates.
  const backAvoid = [
    ...slots.map((slot) => turnedBox(grow(trimOf(backCell(g, s, slot), s), 1), c, s.backRotate)),
    ...backLabel.map((o) => grow(textBox(g, o as Extract<PdfOp, { op: "text" }>), 1)),
    ...(backNoteBox ? [grow(backNoteBox, 1)] : []),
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

/** What a calibration sheet says about the whole back page. */
export interface CalibrationFix {
  /** How far to turn the back page, degrees clockwise as the back reads (about the page's middle, as Turn the backs turns it). */
  turn: number;
  /** How far to move it, mm right and down on the back page. */
  x: number;
  y: number;
  /** How far the readings miss that one move (root mean square, mm): a big number is a misread or a print not at 100%. */
  spread: number;
  /** The reading furthest from the fit, by its place in calibrationScales, and by how much, mm. */
  worst: { index: number; by: number };
  /** How many readings went in. */
  used: number;
  /** Whether there were more readings than the three unknowns, so a misread could show at all. */
  checked: boolean;
  /** Whether a new setting was held to what Yama allows (±3°, ±50 mm): the sheet is far off, or misread. */
  clamped: boolean;
  /** The settings that make that move, from the ones the sheet was printed with (none, on a raw sheet: then it is the whole fix). */
  next: Pick<PrintSettings, "backRotate" | "backOffsetX" | "backOffsetY">;
  /** The settings this sheet says are right, unrounded and unclamped (what the calibration log keeps). */
  says: BackFit;
}

const round = (v: number, step: number) => Number((Math.round(v / step) * step).toFixed(3)) + 0; // + 0 turns −0 into 0
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/**
 * Reads a calibration sheet as one rigid move of the whole back page: a shift (tx, ty) and a small
 * turn `a` about the page's middle (Turn the backs' own pivot), fitted to every reading by least
 * squares. Turned clockwise by a small angle (y runs down), a point (rx, ry) from the middle moves
 * by a·(−ry, rx), so a top or bottom scale reads tx − a·ry and a side scale ty + a·rx.
 *
 * `readings` follow calibrationScales' order: mm, plus for R or D, null where unread.
 *
 * The new settings are the ones the sheet was printed with (calibrationBase: the current ones, or
 * all 0 on a raw sheet) with that move added: Turn the backs plus the turn, and the
 * offsets plus the shift, the old offsets carried round by the new turn (the backs are moved, then
 * turned about the page's middle, so with turn θ and offsets o a back lands turned θ about the
 * middle and shifted by o turned θ). With a perfect printer, a sheet printed with any settings
 * reads back exactly as their undo.
 */
export function readCalibration(project: PrintSettings, readings: (number | null | undefined)[], scales: CalibrationScale[] = calibrationScales(project)): CalibrationFix | string {
  // From the corrections the sheet was printed with: the current ones, or none on a raw sheet (the whole fix).
  const s = calibrationSheetSettings(project);
  const g = grid(s);
  const used = scales.flatMap((k, i) => {
    const v = readings[i];
    return typeof v === "number" && Number.isFinite(v) ? [{ k, i, v }] : [];
  });
  if (used.length < 3) return "Read at least three scales, at least one of them on a card's side and one on a top or bottom.";
  const [ox, oy] = [g.pageW / 2, g.pageH / 2];
  const rows = used.map(({ k }) => {
    const [rx, ry] = [k.zero.x - ox, k.zero.y - oy];
    return k.reads === "x" ? [1, 0, -ry] : [0, 1, rx];
  });
  const solved = leastSquares(
    rows,
    used.map((u) => u.v),
  );
  if (!solved) return "These readings can't tell a turn from a move: read scales on a card's sides and on its top or bottom, on more than one card or both sides of one.";
  const [x, y, a] = solved as [number, number, number];
  const misses = rows.map((r, q) => Math.abs(r[0]! * x + r[1]! * y + r[2]! * a - used[q]!.v));
  const spread = Math.sqrt(misses.reduce((sum, m) => sum + m * m, 0) / misses.length);
  const most = misses.indexOf(Math.max(...misses));
  const turn = (a * 180) / Math.PI;
  // The old offsets turned back by the correction, then the shift added.
  const [cos, sin] = [Math.cos(-a), Math.sin(-a)];
  const [bx, by] = [s.backOffsetX * cos - s.backOffsetY * sin + x, s.backOffsetX * sin + s.backOffsetY * cos + y];
  return {
    turn,
    x,
    y,
    spread,
    worst: { index: used[most]!.i, by: misses[most]! },
    used: used.length,
    checked: used.length > 3,
    clamped: Math.abs(s.backRotate + turn) > 3 + 0.025 || Math.abs(bx) > 50 + 0.05 || Math.abs(by) > 50 + 0.05,
    next: {
      backRotate: clamp(round(s.backRotate + turn, 0.05), -3, 3),
      backOffsetX: clamp(round(bx, 0.1), -50, 50),
      backOffsetY: clamp(round(by, 0.1), -50, 50),
    },
    says: { backRotate: s.backRotate + turn, backOffsetX: bx, backOffsetY: by },
  };
}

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
    printedWith: { ...base, corrected: project.calibrationCorrected },
    readings: Object.fromEntries(scales.flatMap((k, i) => (typeof readings[i] === "number" ? [[`${k.card}-${k.edge}`, readings[i]!] as const] : []))),
    says: fix.says,
    spread: fix.spread,
    ...(stock ? { paper: stock } : {}),
  };
}

/** How far apart sheets may say the settings are and still agree: about what one sheet can read. */
export const AGREE_MM = 0.3;
export const AGREE_DEG = 0.1;
/** Floating-point slack, so sheets 0.3 mm apart (0.4 − 0.1 = 0.30000000000000004) agree. */
const AGREE_SLACK = 1e-9;

export interface CalibrationSummary {
  /** Sheets that went in (not skipped). */
  sheets: number;
  /** Their average, rounded as the settings are (0.05°, 0.1 mm). */
  average: BackFit;
  /** How far apart they are: largest minus smallest. */
  range: BackFit;
  /** Within AGREE_DEG and AGREE_MM of each other on every setting. */
  agree: boolean;
}

/** What a log's sheets say together: their average and how far apart they are; null with none to use. */
export function calibrationSummary(log: CalibrationRecord[]): CalibrationSummary | null {
  const used = log.filter((r) => !r.skip);
  if (!used.length) return null;
  const keys = ["backRotate", "backOffsetX", "backOffsetY"] as const;
  const of = (f: (vals: number[]) => number) => Object.fromEntries(keys.map((k) => [k, f(used.map((r) => r.says[k]))])) as unknown as BackFit;
  const mean = of((v) => v.reduce((a, b) => a + b, 0) / v.length);
  const range = of((v) => Math.max(...v) - Math.min(...v));
  return {
    sheets: used.length,
    average: { backRotate: clamp(round(mean.backRotate, 0.05), -3, 3), backOffsetX: clamp(round(mean.backOffsetX, 0.1), -50, 50), backOffsetY: clamp(round(mean.backOffsetY, 0.1), -50, 50) },
    range,
    agree: range.backRotate <= AGREE_DEG + AGREE_SLACK && range.backOffsetX <= AGREE_MM + AGREE_SLACK && range.backOffsetY <= AGREE_MM + AGREE_SLACK,
  };
}

/** Solves a small linear least-squares system by its normal equations; null when the rows don't pin every unknown down. */
function leastSquares(rows: number[][], values: number[]): number[] | null {
  const n = rows[0]?.length ?? 0;
  const m: number[][] = Array.from({ length: n }, (_, i) => [
    ...Array.from({ length: n }, (_, j) => rows.reduce((sum, r) => sum + r[i]! * r[j]!, 0)),
    rows.reduce((sum, r, k) => sum + r[i]! * values[k]!, 0),
  ]);
  // Scaled to its diagonal, so a turn's mm-sized coefficients and a shift's ones compare fairly.
  const scale = m.map((row, i) => Math.sqrt(Math.abs(row[i]!)) || 1);
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) m[i]![j]! /= scale[i]! * scale[j]!;
  for (let i = 0; i < n; i++) m[i]![n]! /= scale[i]!;
  for (let col = 0; col < n; col++) {
    let best = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(m[r]![col]!) > Math.abs(m[best]![col]!)) best = r;
    if (Math.abs(m[best]![col]!) < 1e-6) return null;
    [m[col], m[best]] = [m[best]!, m[col]!];
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = m[r]![col]! / m[col]![col]!;
      for (let k = col; k <= n; k++) m[r]![k]! -= f * m[col]![k]!;
    }
  }
  return m.map((row, i) => row[n]! / row[i]! / scale[i]!);
}

/** A typed reading, as a number (plus for R or D) and the letter typed with it, if any. */
export interface ParsedReading {
  value: number;
  dir: "R" | "L" | "D" | "U" | null;
}

/** A typed scale reading: "R 0.5", "L0.3", "0.2 D", "U .2", "−0.3" or "0,4" (plus is R or D); null when it isn't one. */
export function parseCalibrationReading(text: string): ParsedReading | null {
  const t = text
    .trim()
    .replace(/\s*mm$/i, "")
    .replace(/[−–]/g, "-")
    .replace(",", ".")
    .toUpperCase();
  if (!t) return null;
  const m = /^([RLDU])?\s*([+-]?(?:\d+\.?\d*|\.\d+))\s*([RLDU])?$/.exec(t);
  if (!m || (m[1] && m[3])) return null;
  const n = Number(m[2]);
  if (!Number.isFinite(n)) return null;
  const dir = (m[1] ?? m[3] ?? null) as ParsedReading["dir"];
  // A letter gives the direction; a sign with it would say it twice.
  if (dir && /^[+-]/.test(m[2]!)) return null;
  return { value: (dir === "L" || dir === "U" ? -n : n) + 0, dir };
}

/** Whether a typed letter suits the scale: R or L on a top or bottom scale, D or U on a side one. */
export const readingFits = (k: Pick<CalibrationScale, "reads">, r: ParsedReading) => !r.dir || (k.reads === "x" ? r.dir === "R" || r.dir === "L" : r.dir === "D" || r.dir === "U");
