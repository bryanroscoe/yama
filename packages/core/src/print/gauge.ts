// Back skew gauges: small lettered rulers printed on the back pages just outside the cards' outer
// edges, in the bleed and margin that are cut away. The cut follows the fronts (a cutting machine
// reads the fronts' marks; a trimmer follows the fronts' guides), so on the leftover frame each cut
// lands somewhere on a ruler, and where it lands says how far the back was off there. Typed back
// in, the readings give the turn and shift to undo with Turn the backs, Backs right and Backs down.
// After Bryan's Card Maker app's (13 Dec 2026), for sheets turned over by hand whose backs land a
// little turned and shifted, by a different amount each time.
import { backCell, feedNote, feedWords, grid, helveticaWidth, printedAreasOnPaper, registrationMarks, trimOf, turnedBox, type FeedEdge, type Grid, type Rect } from "./layout";
import { pt, type PdfOp } from "./pdf";
import { scmReach } from "./silhouette";
import type { PrintSettings } from "./types";

/** The lines are this far apart, mm, numbered every millimetre. */
export const GAUGE_STEP = 0.5;
/** The last line, mm out from the card's edge, where the paper has room. */
export const GAUGE_REACH = 3.5;
/** A ruler shorter than this isn't printed. */
const MIN_REACH = 1.5;
/** How far along each edge, from its ends, the two gauges sit (a share of the edge). */
const GAUGE_AT = 0.15;
/** Half the length of each ruler line, mm. */
const HALF = 2;
/** Nothing of a gauge comes nearer the paper's edge than this, mm. */
const PAPER_KEEP = 1;
const NUMBER_PT = 3.5;
const LETTER_PT = 6;

type RGB = [number, number, number];
const BLACK: RGB = [0, 0, 0];
const BLUE: RGB = [0, 0.35, 0.95];

/** A side of a card's back, as the back page reads with its letters upright. */
export type GaugeEdge = "top" | "left" | "right" | "bottom";

export interface BackGauge {
  /** A, B, C ... as printed beside it. */
  letter: string;
  /** The front slot (0-based, row by row on the fronts) whose back it sits beside. */
  slot: number;
  edge: GaugeEdge;
  /** Where the ruler's 0 line (the back's own cut) crosses the gauge's middle, mm on the back page. */
  at: { x: number; y: number };
  /** Outward from the card, on the back page. */
  out: { x: number; y: number };
  /** The middle of that card's back. */
  centre: { x: number; y: number };
  /** The last line, mm out: GAUGE_REACH unless the paper's edge is nearer. */
  reach: number;
}

const OUT: Record<GaugeEdge, { x: number; y: number }> = {
  top: { x: 0, y: -1 },
  left: { x: -1, y: 0 },
  right: { x: 1, y: 0 },
  bottom: { x: 0, y: 1 },
};

const letterOf = (i: number) => (i < 26 ? String.fromCharCode(65 + i) : `${String.fromCharCode(65 + Math.floor(i / 26) - 1)}${String.fromCharCode(65 + (i % 26))}`);

/** One line of a gauge, mm on the back page; `width` in mm. */
export interface GaugeLine {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  width: number;
  color: RGB;
}

/** A number or letter, from its baseline's left end, mm on the back page; `size` in points. */
export interface GaugeText {
  x: number;
  y: number;
  size: number;
  text: string;
}

/** What one gauge prints: a white patch over the back's bleed (so the lines read on a dark back), its lines, its numbers and its letter. */
export interface GaugeInk {
  patch: Rect;
  lines: GaugeLine[];
  texts: GaugeText[];
}

/** Helvetica's digits and capitals stand this high, mm, at `size` points. */
const capHeight = (size: number) => (0.72 * size * 25.4) / 72;

/** The drawing for one gauge. Nothing of it is inside the card: the blue line's inner edge is on the card's edge. */
export function gaugeInk(gauge: Pick<BackGauge, "letter" | "at" | "out" | "reach" | "edge">): GaugeInk {
  const { at, out, reach } = gauge;
  const across = { x: -out.y, y: out.x };
  const p = (depth: number, side: number) => ({ x: at.x + out.x * depth + across.x * side, y: at.y + out.y * depth + across.y * side });
  const lines: GaugeLine[] = [];
  const texts: GaugeText[] = [];
  const boxes: Rect[] = [];
  const text = (t: string, size: number, c: { x: number; y: number }) => {
    const [w, h] = [helveticaWidth(t, size), capHeight(size)];
    texts.push({ x: c.x - w / 2, y: c.y + h / 2, size, text: t });
    boxes.push({ x: c.x - w / 2, y: c.y - h / 2, w, h });
  };
  const steps = Math.round(reach / GAUGE_STEP);
  for (let i = 0; i <= steps; i++) {
    const d = i * GAUGE_STEP;
    const whole = i % 2 === 0;
    const width = i === 0 ? 0.2 : whole ? 0.12 : 0.08;
    const depth = i === 0 ? width / 2 : d;
    const [a, b] = [p(depth, -HALF), p(depth, HALF)];
    lines.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, width, color: i === 0 ? BLUE : BLACK });
    boxes.push({ x: Math.min(a.x, b.x) - width / 2, y: Math.min(a.y, b.y) - width / 2, w: Math.abs(a.x - b.x) + width, h: Math.abs(a.y - b.y) + width });
    // Numbers alternate ends so they have room: 1 and 3 at one end, 2 at the other.
    if (whole && i) text(String(d), NUMBER_PT, p(d, (i % 4 === 2 ? -1 : 1) * (HALF + 0.9)));
  }
  // The letter beside the ruler, out far enough that none of it is inside the card.
  const half = out.x ? helveticaWidth(gauge.letter, LETTER_PT) / 2 : capHeight(LETTER_PT) / 2;
  text(gauge.letter, LETTER_PT, p(Math.max(reach / 2, half + 0.2), -(HALF + 3.2)));
  const pad = 0.3;
  let x0 = Math.min(...boxes.map((r) => r.x)) - pad;
  let y0 = Math.min(...boxes.map((r) => r.y)) - pad;
  let x1 = Math.max(...boxes.map((r) => r.x + r.w)) + pad;
  let y1 = Math.max(...boxes.map((r) => r.y + r.h)) + pad;
  // The patch starts on the card's edge, never inside it.
  if (gauge.edge === "top") y1 = at.y;
  if (gauge.edge === "bottom") y0 = at.y;
  if (gauge.edge === "left") x1 = at.x;
  if (gauge.edge === "right") x0 = at.x;
  return { patch: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, lines, texts };
}

const overlaps = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/** Where the back pages' label prints (sheet.ts, labelOps): unrotated strip along the first margin 7 mm deep, bottom, left, top, then right, clear of the 3.5 mm printer edge and any feed note edge. */
function backLabelStrip(g: Grid, s: PrintSettings, avoid?: FeedEdge): Rect[] {
  if (!s.pageLabels || !g.perPage) return [];
  const cells = printedAreasOnPaper(g, s, "back");
  const bottom = g.pageH - Math.max(...cells.map((c) => c.y + c.h));
  const left = Math.min(...cells.map((c) => c.x));
  const top = Math.min(...cells.map((c) => c.y));
  const right = g.pageW - Math.max(...cells.map((c) => c.x + c.w));
  const from = s.registration === "none" ? 8 : s.registration === "scm" ? scmReach(s) + 3 : s.registrationInset + 12;
  // Matches sheet.ts's LABEL_ROOM (7 mm) and PRINTER_EDGE (3.5 mm) for 7 pt Helvetica.
  const room = 7;
  const h = (7 * 25.4) / 72;
  const at = (depth: number) => Math.max(depth / 2, 3.5 + h / 2);
  const fits = (depth: number) => depth >= room && at(depth) + h / 2 <= depth - 0.5;
  const [near, deep] = [1, 2.35];
  if (avoid !== "bottom" && fits(bottom)) return [{ x: from, y: g.pageH - at(bottom) - near, w: g.pageW - 2 * from, h: deep }];
  if (avoid !== "left" && fits(left)) return [{ x: at(left) - near, y: from, w: deep, h: g.pageH - 2 * from }];
  if (avoid !== "top" && fits(top)) return [{ x: from, y: at(top) - near, w: g.pageW - 2 * from, h: deep }];
  if (fits(right)) return [{ x: g.pageW - at(right) - near, y: from, w: deep, h: g.pageH - 2 * from }];
  return [];
}

/**
 * The gauges on a full back page: two on each card edge that faces open paper (the sheet's outside
 * or a slot left empty), at 15% and 85% along it, lettered in reading order across the back page.
 * A gauge is shortened where the paper's edge is near, and left off where it would reach another
 * card, the back's label or the paper's last millimetre (the backs' turn included), or the place
 * behind a registration mark. A sheet with fewer cards prints the gauges of the cards it has,
 * with the same letters, so the readings always go in the same boxes.
 */
export function backGauges(s: PrintSettings, g: Grid = grid(s)): BackGauge[] {
  if (g.problem || !g.perPage) return [];
  const skip = new Set(s.skip);
  const used = Array.from({ length: g.perPage }, (_, i) => i).filter((i) => !skip.has(i));
  // Each slot's place on the back: its column mirrored, or its row.
  const place = new Map<number, number>();
  for (const slot of used) {
    const [row, col] = [Math.floor(slot / g.cols), slot % g.cols];
    const [r, c] = g.mirrorColumns ? [row, g.cols - 1 - col] : [g.rows - 1 - row, col];
    place.set(r * g.cols + c, slot);
  }
  const open = (r: number, c: number) => r < 0 || c < 0 || r >= g.rows || c >= g.cols || !place.has(r * g.cols + c);
  // Registration marks are on the fronts; keep their surroundings clear behind them too.
  const mirror = (r: Rect): Rect => (g.mirrorColumns ? { ...r, x: g.pageW - r.x - r.w } : { ...r, y: g.pageH - r.y - r.h });
  const backNote = feedNote(g, s, `PAGE 1: ${feedWords(s)}`, "back");
  // Avoid in the back's rotated coordinate frame (cards, marks) vs physical unrotated paper frame (label, feed note).
  const avoidRotated = [...used.map((slot) => trimOf(backCell(g, s, slot), s)), ...registrationMarks(g, s).clear.map(mirror)];
  const avoidPaper = [...backLabelStrip(g, s, backNote?.edge), ...(backNote ? [backNote.box] : [])];
  // On the paper once the backs are turned about the page's middle.
  const t = (s.backRotate * Math.PI) / 180;
  const [ox, oy] = [g.pageW / 2, g.pageH / 2];
  const center = { x: ox, y: oy };
  const onPaper = (r: Rect) =>
    [
      [r.x, r.y],
      [r.x + r.w, r.y],
      [r.x, r.y + r.h],
      [r.x + r.w, r.y + r.h],
    ].every(([x, y]) => {
      const px = ox + (x! - ox) * Math.cos(t) - (y! - oy) * Math.sin(t);
      const py = oy + (x! - ox) * Math.sin(t) + (y! - oy) * Math.cos(t);
      return px >= PAPER_KEEP && py >= PAPER_KEEP && px <= g.pageW - PAPER_KEEP && py <= g.pageH - PAPER_KEEP;
    });

  const out: BackGauge[] = [];
  const taken: Rect[] = [];
  for (const key of [...place.keys()].sort((a, b) => a - b)) {
    const slot = place.get(key)!;
    const trim = trimOf(backCell(g, s, slot), s);
    const [r, c] = [Math.floor(key / g.cols), key % g.cols];
    const centre = { x: trim.x + trim.w / 2, y: trim.y + trim.h / 2 };
    const along = (from: number, length: number) => [from + length * GAUGE_AT, from + length * (1 - GAUGE_AT)];
    const add = (edge: GaugeEdge, points: { x: number; y: number }[]) => {
      for (const at of points) {
        for (let reach = GAUGE_REACH; reach >= MIN_REACH - 1e-9; reach -= GAUGE_STEP) {
          const gauge: BackGauge = { letter: letterOf(out.length), slot, edge, at, out: OUT[edge], centre, reach };
          const { patch } = gaugeInk(gauge);
          const patchOnPaper = turnedBox(patch, center, s.backRotate);
          if (
            !onPaper(patch) ||
            avoidRotated.some((a) => overlaps(patch, a)) ||
            avoidPaper.some((a) => overlaps(patchOnPaper, a)) ||
            taken.some((a) => overlaps(patch, a))
          )
            continue;
          out.push(gauge);
          taken.push(patch);
          break;
        }
      }
    };
    if (open(r - 1, c)) add("top", along(trim.x, trim.w).map((x) => ({ x, y: trim.y })));
    if (open(r, c - 1)) add("left", along(trim.y, trim.h).map((y) => ({ x: trim.x, y })));
    if (open(r, c + 1)) add("right", along(trim.y, trim.h).map((y) => ({ x: trim.x + trim.w, y })));
    if (open(r + 1, c)) add("bottom", along(trim.x, trim.w).map((x) => ({ x, y: trim.y + trim.h })));
  }
  return out;
}

/** The gauges as PDF drawing on a back page (in its own coordinates, before the backs' turn). */
export function gaugeOps(g: Grid, gauges: BackGauge[]): PdfOp[] {
  const ops: PdfOp[] = [];
  for (const gauge of gauges) {
    const ink = gaugeInk(gauge);
    const p = ink.patch;
    ops.push({ op: "rect", x: pt(p.x), y: pt(g.pageH - p.y - p.h), w: pt(p.w), h: pt(p.h), color: [1, 1, 1] });
    for (const l of ink.lines) ops.push({ op: "line", x1: pt(l.x1), y1: pt(g.pageH - l.y1), x2: pt(l.x2), y2: pt(g.pageH - l.y2), width: pt(l.width), color: l.color });
    for (const t of ink.texts) ops.push({ op: "text", x: pt(t.x), y: pt(g.pageH - t.y), size: t.size, text: t.text, color: BLACK });
  }
  return ops;
}

export interface GaugeFix {
  /** How far the backs came out turned from the cuts, degrees, clockwise as the back page reads. */
  turn: number;
  /** How far the backs sat from the cuts once the turn (about the page's middle) is taken out, mm right and down on the back page; null where no gauge read that way. */
  shift: { x: number | null; y: number | null };
  /** The same for each card read, by front slot. */
  cards: { slot: number; x: number | null; y: number | null }[];
  /** How far the cards' own shifts are from their average, at most, mm: the backs move together, so only the average can be undone. */
  apart: number;
  /** How far the readings miss the best fit, mm (root mean square): a big number means a misread. */
  spread: number;
  /**
   * The readings furthest from the fit, and by how much at most, mm: the likeliest misreads. Two
   * gauges on an edge whose card nothing else pins down share a misread equally, so both are named.
   */
  worst: { letters: string[]; by: number };
  /** Whether there were more readings than unknowns and every reading has another to check it against, so a misread would show. */
  checked: boolean;
  /** Readings nothing else checks: the only one read along its card's side or top and bottom, so it fits whatever it says. */
  alone: string[];
  /** The settings that would put the backs on the cuts, from the current ones. */
  next: Pick<PrintSettings, "backRotate" | "backOffsetX" | "backOffsetY">;
}

const round = (v: number, step: number) => Number((Math.round(v / step) * step).toFixed(3)) + 0; // + 0 turns −0 into 0
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Solves a small linear least-squares system by its normal equations; null when the rows don't pin every unknown down. */
function leastSquares(rows: number[][], values: number[]): number[] | null {
  const n = rows[0]?.length ?? 0;
  const m: number[][] = Array.from({ length: n }, (_, i) => [
    ...Array.from({ length: n }, (_, j) => rows.reduce((sum, r) => sum + r[i]! * r[j]!, 0)),
    rows.reduce((sum, r, k) => sum + r[i]! * values[k]!, 0),
  ]);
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
  return m.map((row, i) => row[n]! / row[i]!);
}

/**
 * What the gauges say. A reading is where the cut landed on a ruler, mm outward from its blue 0
 * line: the number of the first line still on the frame, less any gap between the cut and that
 * line (a cut 0.5 mm short of the blue line reads −0.5). Leave a gauge out (null) if it can't be read.
 *
 * Model: every back was turned by the same small angle and each card's back sat (dx, dy) from its
 * cuts, so a reading is −(that displacement)·(outward). The turn is fitted about each card's middle,
 * then re-expressed about the page's middle (as Turn the backs turns them); Yama moves all the
 * backs together, so the cards' shifts are averaged into Backs right and Backs down.
 */
export function readGauges(s: PrintSettings, gauges: BackGauge[], readings: (number | null | undefined)[]): GaugeFix | string {
  const g = grid(s);
  const used = gauges.flatMap((gauge, i) => {
    const v = readings[i];
    return typeof v === "number" && Number.isFinite(v) ? [{ gauge, t: v }] : [];
  });
  if (used.length < 2) return "Read at least two gauges on the same edge.";
  const slots = [...new Set(used.map((u) => u.gauge.slot))].sort((a, b) => a - b);
  // Unknowns: the turn, then each card's dx and dy, kept only when some gauge sees them.
  const keys: string[] = ["turn"];
  for (const slot of slots) {
    if (used.some((u) => u.gauge.slot === slot && u.gauge.out.x)) keys.push(`x${slot}`);
    if (used.some((u) => u.gauge.slot === slot && u.gauge.out.y)) keys.push(`y${slot}`);
  }
  const rows = used.map(({ gauge }) => {
    const row = keys.map(() => 0);
    const [rx, ry] = [gauge.at.x - gauge.centre.x, gauge.at.y - gauge.centre.y];
    // Turned clockwise by a small angle a (page y runs down), a point moves by a·(−ry, rx).
    row[0] = -(gauge.out.x * -ry + gauge.out.y * rx);
    if (gauge.out.x) row[keys.indexOf(`x${gauge.slot}`)] = -gauge.out.x;
    if (gauge.out.y) row[keys.indexOf(`y${gauge.slot}`)] = -gauge.out.y;
    return row;
  });
  const values = used.map((u) => u.t);
  const solved = leastSquares(rows, values);
  if (!solved) return "These readings can't tell a turn from a shift: read both gauges on at least one edge.";

  const fitted = rows.map((row) => row.reduce((sum, v, i) => sum + v * solved[i]!, 0));
  const misses = fitted.map((f, i) => Math.abs(f - values[i]!));
  const spread = Math.sqrt(misses.reduce((sum, m) => sum + m * m, 0) / misses.length);
  const most = Math.max(...misses);
  const worst = { letters: used.filter((_, i) => misses[i]! >= most * 0.8 - 1e-9).map((u) => u.gauge.letter), by: most };
  const a = solved[0]!;
  const turn = (a * 180) / Math.PI;

  // Undoing the turn about the page's middle also slides each card by −a·(−cy, cx) about it;
  // what is left at each card is a shift to undo with the offsets.
  const [ox, oy] = [g.pageW / 2, g.pageH / 2];
  const cards = slots.map((slot) => {
    const c = used.find((u) => u.gauge.slot === slot)!.gauge.centre;
    const dx = keys.includes(`x${slot}`) ? solved[keys.indexOf(`x${slot}`)]! : null;
    const dy = keys.includes(`y${slot}`) ? solved[keys.indexOf(`y${slot}`)]! : null;
    return { slot, x: dx === null ? null : dx + a * (c.y - oy), y: dy === null ? null : dy - a * (c.x - ox) };
  });
  // A card's shift seen by one reading alone is fitted to it exactly, so that reading can't be checked.
  const alone = used
    .filter(({ gauge }) => used.filter((u) => u.gauge.slot === gauge.slot && !!u.gauge.out.x === !!gauge.out.x).length === 1)
    .map((u) => u.gauge.letter);
  const mean = (vals: (number | null)[]) => {
    const known = vals.filter((v): v is number => v !== null);
    return known.length ? known.reduce((sum, v) => sum + v, 0) / known.length : null;
  };
  const shift = { x: mean(cards.map((c) => c.x)), y: mean(cards.map((c) => c.y)) };
  const apart = Math.max(0, ...cards.flatMap((c) => [c.x === null ? 0 : Math.abs(c.x - shift.x!), c.y === null ? 0 : Math.abs(c.y - shift.y!)]));
  return {
    turn,
    shift,
    cards,
    apart,
    spread,
    worst,
    checked: used.length > keys.length && !alone.length,
    alone,
    next: {
      backRotate: clamp(round(s.backRotate - turn, 0.05), -3, 3),
      backOffsetX: shift.x === null ? s.backOffsetX : clamp(round(s.backOffsetX - shift.x, 0.1), -50, 50),
      backOffsetY: shift.y === null ? s.backOffsetY : clamp(round(s.backOffsetY - shift.y, 0.1), -50, 50),
    },
  };
}
