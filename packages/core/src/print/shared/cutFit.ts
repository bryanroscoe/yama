// What a cut check sheet's readings mean: where the cutter put the cut against the printed card
// edges. One shift of the whole cut is what Cut offset cancels; a turn or a stretch it can't, so
// those are reported apart. Also the paper-edge gauges read before cutting (where the printer put
// the page on the paper, and whether it printed at 100%), the log of sheets cut, and what they say
// together. The sheet itself is drawn by each app.
//
// Shared with Card Maker, which copies this folder as it is: see README.md here before changing it.
import { CUT_MATS, type CutMat } from "./studio3Writer";

/** Cut offset as a cut check sheet reads it: how far the cut landed right and down of the print, mm. */
export interface CutFit {
  cutShiftX: number;
  cutShiftY: number;
}

/** The mat a sheet was cut on (studio3Writer's): each holds the sheet a little differently, so their readings never mix. */
export type CutCheckMat = CutMat;

/** One scale on a cut check sheet, as the fit needs it. */
export interface CutSpot {
  /** "x" scales (across a card's sides) read R and L; "y" scales (across its top and bottom) read D and U. */
  reads: "x" | "y";
  /** Where the printed card edge crosses the scale's middle (its 0), mm on the page as laid out. */
  at: { x: number; y: number };
}

/** A reading set this far (root mean square, mm) from one shift, turn and stretch is a misread, or the sheet moved on the mat. */
export const CUT_MISFIT = 0.35;
/** One reading this far (mm) from the fit is a misread, however well the rest fit: among 32 readings it hardly moves their average miss. */
export const CUT_OUTLIER = 0.75;
/** A turn and stretch moving some read edge this far (mm) are more than Cut offset can cancel. */
export const CUT_BEND = 0.3;
/** A shift this small (mm) is within what the sheet can read: the cut is on the line. */
export const CUT_ON_LINE = 0.15;

/** What a cut check sheet says about the cut. */
export interface CutReading {
  /** The one move of the whole cut that best fits the readings, mm right and down: what Cut offset adds. */
  shift: { x: number; y: number };
  /** How far the cut is turned against the print, degrees clockwise (y runs down), about the page's middle. */
  turn: number;
  /** How much longer the cut is than the print, mm per 100 mm, across the page (x) and down it (y). */
  stretch: { x: number; y: number };
  /** The most the turn and stretch move any read edge from the shift, mm: what Cut offset can't cancel. */
  bend: number;
  /** How far the readings miss the shift, turn and stretch together (root mean square, mm): a big one is a misread. */
  spread: number;
  /** How far the readings miss the shift alone (root mean square, mm): what's left after Cut offset. */
  left: number;
  /** The reading furthest from the fit, by its place in the scales given, and by how much, mm. */
  worst: { index: number; by: number };
  /** How many readings went in. */
  used: number;
  /** What the readings could pin down: a shift, turn and stretch; a shift and turn; or only a shift. */
  model: "full" | "rigid" | "shift";
  /** Whether a misread in any one reading would show: without it, the others still pin everything down. */
  checked: boolean;
  /** Whether the readings span at least half the sheet's scales both ways: over less, a turn or stretch looks like a shift. */
  covers: boolean;
  /** Whether the new offset was held to what the settings allow (±3 mm): the cut is far off, or misread. */
  clamped: boolean;
  /** The Cut offset that cancels the shift, from the one the sheet was cut with, rounded as the settings are (0.05 mm). */
  next: CutFit;
  /** The Cut offset this sheet says is right, unrounded and unclamped (what the cut log keeps). */
  says: CutFit;
}

const round = (v: number, step: number) => Number((Math.round(v / step) * step).toFixed(3)) + 0; // + 0 turns −0 into 0
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
/** The most Cut offset goes either way, mm (the settings' own bound). */
export const CUT_SHIFT_MAX = 3;

/**
 * Reads a cut check sheet. Each reading is where the cut crossed a scale, mm from the printed
 * card edge (plus for R or D). A cut moved by (tx, ty), turned by a small angle a about the page's
 * middle and stretched by kx across and ky down crosses a side scale at rx, ry from the middle at
 * tx − a·ry + kx·rx, and a top or bottom scale at ty + a·rx + ky·ry; that is fitted to every
 * reading by least squares, falling back to a shift and turn, then a shift alone, when the
 * readings can't pin more down with any one of them left out (else that one could be misread and
 * still fit, its error passed off as a stretch).
 *
 * Cut offset can only move the cut, so the offset it gets is the best single move: the average of
 * the side readings and of the top and bottom ones. The turn and stretch are what's left: `bend`
 * says how far they move the cut at the read edges.
 *
 * `base` is the Cut offset the sheet was cut with: its cut file already moved the cut back by it,
 * so what the sheet reads is what's left, and the new offset is the two added.
 */
export function fitCut(base: CutFit, page: { w: number; h: number }, scales: CutSpot[], readings: (number | null | undefined)[]): CutReading | string {
  const used = scales.flatMap((k, i) => {
    const v = readings[i];
    return typeof v === "number" && Number.isFinite(v) ? [{ k, i, v }] : [];
  });
  const xs = used.filter((u) => u.k.reads === "x");
  const ys = used.filter((u) => u.k.reads === "y");
  if (!xs.length || !ys.length) return "Read at least one scale on a card's side (R or L) and one on its top or bottom (D or U).";
  const [ox, oy] = [page.w / 2, page.h / 2];
  const full = used.map(({ k }) => {
    const [rx, ry] = [k.at.x - ox, k.at.y - oy];
    return k.reads === "x" ? [1, 0, -ry, rx, 0] : [0, 1, rx, 0, ry];
  });
  const values = used.map((u) => u.v);
  const mean = (list: typeof used) => list.reduce((sum, u) => sum + u.v, 0) / list.length;
  const shift = { x: mean(xs), y: mean(ys) };
  // The most the readings support: shift, turn and stretch; then shift and turn; then shift alone.
  let model: CutReading["model"] = "shift";
  let solved: number[] = [shift.x, shift.y, 0, 0, 0];
  const fitTo = (n: number) => {
    const rows = full.map((r) => r.slice(0, n));
    const without = (list: unknown[], q: number) => list.filter((_, i) => i !== q);
    const pinned = rows.length > n && rows.every((_, q) => leastSquares(without(rows, q) as number[][], without(values, q) as number[]));
    return pinned ? leastSquares(rows, values) : null;
  };
  const five = fitTo(5);
  if (five) {
    model = "full";
    solved = five;
  } else {
    const three = fitTo(3);
    if (three) {
      model = "rigid";
      solved = [...three, 0, 0];
    }
  }
  const predict = (r: number[]) => r.reduce((sum, c, j) => sum + c * solved[j]!, 0);
  const misses = full.map((r, q) => Math.abs(predict(r) - values[q]!));
  const rms = (list: number[]) => Math.sqrt(list.reduce((sum, m) => sum + m * m, 0) / list.length);
  const spread = rms(misses);
  const left = rms(used.map((u) => u.v - (u.k.reads === "x" ? shift.x : shift.y)));
  // What the turn and stretch do at each read edge, beyond the shift the offset makes.
  const bend = model === "shift" ? 0 : Math.max(...full.map((r, q) => Math.abs(predict(r) - (used[q]!.k.reads === "x" ? shift.x : shift.y))));
  const most = misses.indexOf(Math.max(...misses));
  const spans = (axis: "x" | "y") => {
    const span = (list: CutSpot[]) => Math.max(...list.map((k) => k.at[axis])) - Math.min(...list.map((k) => k.at[axis]));
    return span(used.map((u) => u.k)) >= span(scales) / 2;
  };
  const says = { cutShiftX: base.cutShiftX + shift.x, cutShiftY: base.cutShiftY + shift.y };
  return {
    shift,
    turn: (solved[2]! * 180) / Math.PI,
    stretch: { x: solved[3]! * 100, y: solved[4]! * 100 },
    bend,
    spread,
    left,
    worst: { index: used[most]!.i, by: misses[most]! },
    used: used.length,
    model,
    checked: model !== "shift" || (xs.length > 1 && ys.length > 1),
    covers: spans("x") && spans("y"),
    clamped: Math.abs(says.cutShiftX) > CUT_SHIFT_MAX + 0.025 || Math.abs(says.cutShiftY) > CUT_SHIFT_MAX + 0.025,
    next: { cutShiftX: clamp(round(says.cutShiftX, 0.05), -CUT_SHIFT_MAX, CUT_SHIFT_MAX), cutShiftY: clamp(round(says.cutShiftY, 0.05), -CUT_SHIFT_MAX, CUT_SHIFT_MAX) },
    says,
  };
}

// ── the paper-edge gauges, read before cutting ──

export type PaperEdge = "top" | "bottom" | "left" | "right";

/** A paper-edge gauge as the reading needs it: which edge, and where along it (mm from the page's top or left). */
export interface PaperSpot {
  edge: PaperEdge;
  along: number;
}

/** What the paper gauges say about the print against the paper. */
export interface PaperReading {
  /**
   * How far the print sits right and down of where it should on the paper, mm, at the page's
   * middle; null where an edge pair wasn't read. With `turn` null it is as if the print weren't turned.
   */
  x: number | null;
  y: number | null;
  /** How much bigger the print is than it should be, mm per 100 mm, across and down; null where an edge pair wasn't read, or a turn could pass for it. */
  scaleX: number | null;
  scaleY: number | null;
  /** How far the print is turned on the paper, degrees clockwise, from two gauges along one edge; null with none. */
  turn: number | null;
}

/**
 * Reads the paper-edge gauges: each reading is the gap from the paper's edge to the gauge's blue
 * line, which should be `gap` (mm). A print moved right by d reads gap + d on the left and gap − d
 * on the right; one printed bigger than it should be reads less on both. Paper is cut to about
 * ±0.5 mm, so the size only catches real scaling, like Scale to Fit's few per cent.
 *
 * A turn moves each line by how far along its edge it is, so it is worked out first (from two
 * gauges on one edge) and taken off every reading: with a gauge unread, what's left on an edge
 * isn't balanced about its middle and the turn would pass for a shift and a scaling. With no turn
 * to take off, the size is given only from gauges straight across from each other, where a turn cancels.
 */
export function readPaperGauges(page: { w: number; h: number }, gap: number, gauges: PaperSpot[], readings: (number | null | undefined)[]): PaperReading | null {
  const read = gauges.flatMap((g, i) => {
    const v = readings[i];
    return typeof v === "number" && Number.isFinite(v) ? [{ g, v }] : [];
  });
  if (!read.length) return null;
  // Two gauges along one edge, far enough apart to tell a turn: the print turned clockwise moves
  // the top edge's right-hand gauge down (reads more) and the left side's lower gauge left (reads less).
  // Plus where a clockwise turn makes the far gauge read more.
  const signOf = (edge: PaperEdge) => (edge === "top" || edge === "right" ? 1 : -1);
  const turns = (["top", "bottom", "left", "right"] as PaperEdge[]).flatMap((edge) => {
    const on = read.filter((r) => r.g.edge === edge).sort((a, b) => a.g.along - b.g.along);
    if (on.length < 2) return [];
    const [a, b] = [on[0]!, on[on.length - 1]!];
    const span = b.g.along - a.g.along;
    if (span < 20) return [];
    // How far the far gauge's line moved away from (+) the paper's edge against the near one.
    const away = b.v - a.v;
    return [((Math.atan2(away, span) * 180) / Math.PI) * signOf(edge)];
  });
  const turn = turns.length ? turns.reduce((s, t) => s + t, 0) / turns.length : null;
  const slope = Math.tan(((turn ?? 0) * Math.PI) / 180);
  const fromMiddle = (r: (typeof read)[number]) => r.g.along - (r.g.edge === "left" || r.g.edge === "right" ? page.h : page.w) / 2;
  const mean = (edge: PaperEdge, f: (r: (typeof read)[number]) => number) => {
    const on = read.filter((r) => r.g.edge === edge);
    return on.length ? on.reduce((sum, r) => sum + f(r), 0) / on.length : null;
  };
  const avg = (edge: PaperEdge) => mean(edge, (r) => r.v - signOf(edge) * slope * fromMiddle(r));
  const [top, bottom, left, right] = [avg("top"), avg("bottom"), avg("left"), avg("right")];
  const both = (a: number | null, b: number | null) => a !== null && b !== null;
  const across = (a: PaperEdge, b: PaperEdge) => turn !== null || Math.abs((mean(a, fromMiddle) ?? 0) - (mean(b, fromMiddle) ?? 0)) < 1;
  // The print's span between the two gauges' lines, against what it should be.
  const scaleOf = (a: number | null, b: number | null, length: number) => (both(a, b) ? ((2 * gap - a! - b!) / (length - 2 * gap)) * 100 : null);
  return {
    x: both(left, right) ? (left! - right!) / 2 : null,
    y: both(top, bottom) ? (top! - bottom!) / 2 : null,
    scaleX: across("left", "right") ? scaleOf(left, right, page.w) : null,
    scaleY: across("top", "bottom") ? scaleOf(top, bottom, page.h) : null,
    turn,
  };
}

// ── the cut log: every cut check sheet cut for this printer, paper and cutter ──

/**
 * One cut check sheet as read, kept in its print profile's cut log (the cutter's habits belong to
 * the printer profile it cuts for, not a project). Each mat holds a sheet differently, so a
 * record says which; the settings to use are the average of several sheets cut on that mat.
 */
export interface CutRecord {
  /** The record's own id (made by the client, or from an assistant's op_id), so a retry adds it once. */
  id?: string;
  /** The day it was cut, YYYY-MM-DD. */
  date: string;
  /** The mat it was cut on. */
  mat: CutCheckMat;
  /** The Cut offset its cut file had. */
  cutWith: CutFit;
  /** Its scale readings, mm (plus is R or D), by "<card>-<edge>" as the sheet numbers them. */
  readings: Record<string, number>;
  /** The Cut offset this sheet says is right, unrounded. */
  says: CutFit;
  /** The turn (degrees clockwise) and stretch (mm per 100 mm) of the cut against the print, 0 when the readings couldn't tell. */
  turn: number;
  stretchX: number;
  stretchY: number;
  /** How far its readings miss the shift, turn and stretch together (root mean square, mm). */
  spread: number;
  /** Its paper-edge gauges, read before it was cut: mm from the paper's edge by the gauge's printed letter. */
  gauges?: Record<string, number>;
  /** Left out of the average (a sheet that moved on the mat, or was misread). */
  skip?: boolean;
  /** Paper or card stock it was printed on. */
  paper?: string;
  note?: string;
}

/** Sheets one profile's cut log keeps: the newest. */
export const MAX_CUT_LOG = 100;
export const MAX_CUT_NOTE = 500;
export const MAX_CUT_PAPER = 120;
/** The largest turn, stretch and offset a record may hold: beyond these a sheet was misread. */
export const CUT_RECORD_LIMITS = { turn: 10, stretch: 10, shift: 100, reading: 100 } as const;

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const fitOf = (v: unknown): CutFit | null => {
  const o = v as Partial<CutFit> | null;
  return o && typeof o === "object" && finite(o.cutShiftX) && finite(o.cutShiftY) ? { cutShiftX: o.cutShiftX, cutShiftY: o.cutShiftY } : null;
};
const numbers = (v: unknown, key: RegExp) =>
  Object.fromEntries(Object.entries(v && typeof v === "object" ? v : {}).filter(([k, r]) => key.test(k) && finite(r) && Math.abs(r) <= CUT_RECORD_LIMITS.reading)) as Record<string, number>;

/** A cut log as stored: broken records dropped, the newest MAX_CUT_LOG kept. */
export function cleanCutLog(v: unknown): CutRecord[] {
  if (!Array.isArray(v)) return [];
  return v.slice(-MAX_CUT_LOG).flatMap((raw): CutRecord[] => {
    const o = (raw && typeof raw === "object" ? raw : null) as Partial<CutRecord> | null;
    const cutWith = fitOf(o?.cutWith);
    const says = fitOf(o?.says);
    if (!o || typeof o.date !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(o.date) || !cutWith || !says || !finite(o.spread) || !CUT_MATS.includes(o.mat as CutCheckMat)) return [];
    const gauges = numbers(o.gauges, /^[A-Z]{1,2}$/);
    return [
      {
        ...(typeof o.id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(o.id) ? { id: o.id } : {}),
        date: o.date.slice(0, 10),
        mat: o.mat as CutCheckMat,
        cutWith,
        readings: numbers(o.readings, /^\d{1,3}-(top|bottom|left|right)$/),
        says,
        turn: finite(o.turn) ? o.turn : 0,
        stretchX: finite(o.stretchX) ? o.stretchX : 0,
        stretchY: finite(o.stretchY) ? o.stretchY : 0,
        spread: o.spread,
        ...(Object.keys(gauges).length ? { gauges } : {}),
        ...(o.skip ? { skip: true } : {}),
        ...(typeof o.paper === "string" && o.paper.trim() ? { paper: o.paper.trim().slice(0, MAX_CUT_PAPER) } : {}),
        ...(typeof o.note === "string" && o.note.trim() ? { note: o.note.trim().slice(0, MAX_CUT_NOTE) } : {}),
      },
    ];
  });
}

/** How far apart sheets may say the offset is and still agree, mm: about what one sheet can read. */
export const CUT_AGREE_MM = 0.3;
const AGREE_SLACK = 1e-9;

export interface CutSummary {
  /** Sheets that went in (not skipped). */
  sheets: number;
  /** Their average Cut offset, rounded as the settings are (0.05 mm). */
  average: CutFit;
  /** How far apart they are: largest minus smallest. */
  range: CutFit;
  /** Their average turn (degrees) and stretch (mm per 100 mm). */
  turn: number;
  stretchX: number;
  stretchY: number;
  /** Within CUT_AGREE_MM of each other both ways. */
  agree: boolean;
}

/** What a log's sheets cut on `mat` say together: their average and how far apart they are; null with none to use. */
export function cutSummary(log: CutRecord[], mat: CutCheckMat): CutSummary | null {
  const used = log.filter((r) => !r.skip && r.mat === mat);
  if (!used.length) return null;
  const avg = (f: (r: CutRecord) => number) => used.reduce((s, r) => s + f(r), 0) / used.length;
  const span = (f: (r: CutRecord) => number) => Math.max(...used.map(f)) - Math.min(...used.map(f));
  const range = { cutShiftX: span((r) => r.says.cutShiftX), cutShiftY: span((r) => r.says.cutShiftY) };
  return {
    sheets: used.length,
    average: {
      cutShiftX: clamp(round(avg((r) => r.says.cutShiftX), 0.05), -CUT_SHIFT_MAX, CUT_SHIFT_MAX),
      cutShiftY: clamp(round(avg((r) => r.says.cutShiftY), 0.05), -CUT_SHIFT_MAX, CUT_SHIFT_MAX),
    },
    range,
    turn: avg((r) => r.turn),
    stretchX: avg((r) => r.stretchX),
    stretchY: avg((r) => r.stretchY),
    agree: range.cutShiftX <= CUT_AGREE_MM + AGREE_SLACK && range.cutShiftY <= CUT_AGREE_MM + AGREE_SLACK,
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
