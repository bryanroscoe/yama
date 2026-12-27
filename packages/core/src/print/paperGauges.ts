// Paper-edge gauges: short scales at the paper's edge, read as the gap from the paper's edge to
// the blue line. They show where a pass put the print on the paper itself, and (opposite edges
// summed) whether it printed at 100%. On the calibration sheet (both sides) and the cut test sheet.
import { helveticaWidth, type Grid, type Rect } from "./layout";
import { pt, type PdfOp } from "./pdf";

type Pt = { x: number; y: number };
type RGB = [number, number, number];
type Edge = "top" | "bottom" | "left" | "right";
const BLACK: RGB = [0, 0, 0];
const BLUE: RGB = [0, 0.35, 0.95];

/** Paper-edge gauges: lines 3 to 6 mm in from the paper's edge, 0.5 mm apart, the blue one 4 mm in. */
export const PAPER_GAP = 4;
const PAPER_NEAR = 3;
const PAPER_FAR = 6;
/** Half a paper gauge's lines, mm. */
const HALF = 2;

const OUT: Record<Edge, Pt> = { top: { x: 0, y: -1 }, bottom: { x: 0, y: 1 }, left: { x: -1, y: 0 }, right: { x: 1, y: 0 } };
const outOf = (edge: Edge) => OUT[edge];
const overlaps = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const capHeight = (size: number) => (0.72 * size * 25.4) / 72;

/** Turned `deg` clockwise (y runs down) about `c`. */
const turnAbout = (p: Pt, c: Pt, deg: number): Pt => {
  if (!deg) return p;
  const t = (deg * Math.PI) / 180;
  const [dx, dy] = [p.x - c.x, p.y - c.y];
  return { x: c.x + dx * Math.cos(t) - dy * Math.sin(t), y: c.y + dx * Math.sin(t) + dy * Math.cos(t) };
};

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

/** A gauge at the paper's edge: how a pass fed against the paper itself. */
export interface PaperGauge {
  /** 1, 2, 3 ... on the front; A, B, C ... on the back. */
  label: string;
  edge: Edge;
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
/** Along the edge, the unit direction the lines' "side" runs (see paperGaugeOps). */
const ACROSS_SIGN: Record<Edge, 1 | -1> = { top: 1, bottom: -1, left: -1, right: 1 };

/** The paper a gauge takes, its numbers and letter included, mm. */
function footprint(g: Grid, edge: Edge, along: number, labelSide: 1 | -1): Rect {
  const [W, H] = [g.pageW, g.pageH];
  const [s0, s1] = labelSide < 0 ? [-(HALF + 5), HALF + 1.8] : [-(HALF + 1.8), HALF + 5];
  const [a0, a1] = ACROSS_SIGN[edge] > 0 ? [along + s0, along + s1] : [along - s1, along - s0];
  const depth = PAPER_FAR + 0.8;
  if (edge === "left") return { x: 0, y: a0, w: depth, h: a1 - a0 };
  if (edge === "right") return { x: W - depth, y: a0, w: depth, h: a1 - a0 };
  if (edge === "top") return { x: a0, y: 0, w: a1 - a0, h: depth };
  return { x: a0, y: H - depth, w: a1 - a0, h: depth };
}

/** Where a gauge sits along its edge, mm from the page's top (sides) or left (top and bottom). */
export const gaugeAlong = (gauge: Pick<PaperGauge, "edge" | "at">) => (gauge.edge === "left" || gauge.edge === "right" ? gauge.at.y : gauge.at.x);

/** The paper a gauge takes, so nothing else prints there. */
export const paperGaugeBox = (g: Grid, gauge: PaperGauge): Rect => footprint(g, gauge.edge, gaugeAlong(gauge), gauge.labelSide);

export function paperGauges(g: Grid, side: "front" | "back", avoid: Rect[]): PaperGauge[] {
  const [W, H] = [g.pageW, g.pageH];
  const acrossSign = ACROSS_SIGN;
  const clear = (r: Rect) => r.x >= 0 && r.y >= 0 && r.x + r.w <= W && r.y + r.h <= H && !avoid.some((a) => overlaps(r, a));
  const out: Omit<PaperGauge, "label">[] = [];
  for (const edge of ["top", "left", "right", "bottom"] as Edge[]) {
    const length = edge === "left" || edge === "right" ? H : W;
    const fractions = [0.15, 0.1, 0.2, 0.25, 0.05, 0.3, 0.35, 0.4, 0.45, 0.5];
    // The label goes on the side away from the edge's middle, where there's more paper.
    const nearSide = (acrossSign[edge] > 0 ? -1 : 1) as 1 | -1;
    const near = fractions.map((f) => f * length).find((a) => clear(footprint(g, edge, a, nearSide)));
    const far = fractions.map((f) => length - f * length).find((a) => clear(footprint(g, edge, a, (-nearSide) as 1 | -1)));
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
