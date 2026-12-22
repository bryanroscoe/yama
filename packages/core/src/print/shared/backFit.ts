// What a calibration sheet's readings mean: one turn and one move of the whole back page, the log
// of sheets read, and what they say together. The sheet itself is drawn by each app.
//
// Shared with Card Maker, which copies this folder as it is: see README.md here before changing it.

/** Back settings as a calibration sheet reads them: Turn the backs, Backs right and Backs down. */
export interface BackFit {
  backRotate: number;
  backOffsetX: number;
  backOffsetY: number;
}

/** How a sheet is turned over for its backs: by the printer on its long or short edge, or by hand, other end first ("hand") or same end first ("hand-same"). */
export const SHEET_TURNS = ["long", "short", "hand", "hand-same"] as const;
export type SheetTurn = (typeof SHEET_TURNS)[number];

/** How a sheet goes through the printer: each way lands its backs differently, so their calibration never mixes. */
export interface SheetFeed {
  flip: SheetTurn;
  landscape: boolean;
}

/**
 * One calibration sheet as read, kept in its print profile's calibration log (calibration belongs
 * to the printer, not a project). After Card Maker's log (14 Dec 2026): hand feeding lands each
 * sheet a little differently, so the settings to use are the average of several sheets, not the last.
 */
export interface CalibrationRecord {
  /** The record's own id (made by the client, or from an assistant's op_id), so a retry adds it once. */
  id?: string;
  /** The day it was read, YYYY-MM-DD. */
  date: string;
  /** How it was fed; missing on sheets read before 22 Dec 2026. */
  fed?: SheetFeed;
  /** What its back was printed with (all 0 on a raw sheet), and whether the corrections were on. */
  printedWith: BackFit & { corrected: boolean };
  /** Its scale readings, mm (plus is R or D), by "<card>-<edge>" as the app's sheet numbers them. */
  readings: Record<string, number>;
  /** The back settings this sheet says are right, unrounded. */
  says: BackFit;
  /** How far its readings miss one whole-page move (root mean square, mm). */
  spread: number;
  /** Left out of the average (a misfed or misread sheet). */
  skip?: boolean;
  /** Paper or card stock this sheet was printed on (plain paper and heavy card stock feed differently). */
  paper?: string;
  note?: string;
}

/** Sheets one profile's log keeps: the newest. */
export const MAX_CALIBRATION_LOG = 100;
export const MAX_CALIBRATION_NOTE = 500;
export const MAX_CALIBRATION_PAPER = 120;

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const fitOf = (v: unknown): BackFit | null => {
  const o = v as Partial<BackFit> | null;
  return o && typeof o === "object" && finite(o.backRotate) && finite(o.backOffsetX) && finite(o.backOffsetY)
    ? { backRotate: o.backRotate, backOffsetX: o.backOffsetX, backOffsetY: o.backOffsetY }
    : null;
};

/** A calibration log as stored: broken records dropped, the newest MAX_CALIBRATION_LOG kept. */
export function cleanCalibrationLog(v: unknown): CalibrationRecord[] {
  if (!Array.isArray(v)) return [];
  return v.slice(-MAX_CALIBRATION_LOG).flatMap((raw): CalibrationRecord[] => {
    const o = (raw && typeof raw === "object" ? raw : null) as Partial<CalibrationRecord> | null;
    const printed = fitOf(o?.printedWith);
    const says = fitOf(o?.says);
    if (!o || typeof o.date !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(o.date) || !printed || !says || !finite(o.spread)) return [];
    const readings = Object.fromEntries(
      Object.entries(o.readings && typeof o.readings === "object" ? o.readings : {}).filter(([k, r]) => /^\d+-(top|bottom|left|right)$/.test(k) && finite(r)),
    );
    return [
      {
        ...(typeof o.id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(o.id) ? { id: o.id } : {}),
        date: o.date.slice(0, 10),
        ...(SHEET_TURNS.includes(o.fed?.flip as SheetTurn) && typeof o.fed?.landscape === "boolean" ? { fed: { flip: o.fed.flip, landscape: o.fed.landscape } } : {}),
        printedWith: { ...printed, corrected: o.printedWith?.corrected !== false },
        readings,
        says,
        spread: o.spread,
        ...(o.skip === true ? { skip: true } : {}),
        ...(typeof o.paper === "string" && o.paper.trim() ? { paper: o.paper.trim().slice(0, MAX_CALIBRATION_PAPER) } : {}),
        ...(typeof o.note === "string" && o.note.trim() ? { note: o.note.trim().slice(0, MAX_CALIBRATION_NOTE) } : {}),
      },
    ];
  });
}

/** A reading set this far from one whole-page move, mm (root mean square), is likelier a misread or a scaled print than the printer. */
export const CALIBRATION_MISFIT = 0.35;

/** One scale on a calibration sheet, as the fit needs it. */
export interface ScaleSpot {
  /** "x" scales (a card's top and bottom) read R and L; "y" scales (its sides) read D and U. */
  reads: "x" | "y";
  /** Where a perfect back's 0 line crosses the scale's middle: on the back page with no back settings, mm. */
  zero: { x: number; y: number };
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
  /** The reading furthest from the fit, by its place in the scales given, and by how much, mm. */
  worst: { index: number; by: number };
  /** How many readings went in. */
  used: number;
  /** Whether there were more readings than the three unknowns, so a misread could show at all. */
  checked: boolean;
  /** Whether a new setting was held to what the print settings allow (±3°, ±50 mm): the sheet is far off, or misread. */
  clamped: boolean;
  /** The settings that make that move, from the ones the sheet was printed with (none, on a raw sheet: then it is the whole fix). */
  next: BackFit;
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
 * `readings` follow `scales`' order: mm, plus for R or D, null where unread. `base` is what the
 * sheet's back was printed with (all 0 on a raw sheet).
 *
 * The new settings are `base` with that move added: its turn plus the fitted one, and its offsets plus
 * the shift, the old offsets carried round by the new turn (the backs are moved, then turned about
 * the page's middle, so with turn θ and offsets o a back lands turned θ about the middle and
 * shifted by o turned θ). With a perfect printer, a sheet printed with any settings reads back
 * exactly as their undo.
 */
export function fitBackPage(base: BackFit, page: { w: number; h: number }, scales: ScaleSpot[], readings: (number | null | undefined)[]): CalibrationFix | string {
  const used = scales.flatMap((k, i) => {
    const v = readings[i];
    return typeof v === "number" && Number.isFinite(v) ? [{ k, i, v }] : [];
  });
  if (used.length < 3) return "Read at least three scales, at least one of them on a card's side and one on a top or bottom.";
  const [ox, oy] = [page.w / 2, page.h / 2];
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
  const [bx, by] = [base.backOffsetX * cos - base.backOffsetY * sin + x, base.backOffsetX * sin + base.backOffsetY * cos + y];
  return {
    turn,
    x,
    y,
    spread,
    worst: { index: used[most]!.i, by: misses[most]! },
    used: used.length,
    checked: used.length > 3,
    clamped: Math.abs(base.backRotate + turn) > 3 + 0.025 || Math.abs(bx) > 50 + 0.05 || Math.abs(by) > 50 + 0.05,
    next: {
      backRotate: clamp(round(base.backRotate + turn, 0.05), -3, 3),
      backOffsetX: clamp(round(bx, 0.1), -50, 50),
      backOffsetY: clamp(round(by, 0.1), -50, 50),
    },
    says: { backRotate: base.backRotate + turn, backOffsetX: bx, backOffsetY: by },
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

/**
 * Whether a sheet was fed the way `now` feeds, so its reading applies. One that doesn't say was
 * read before same end first existed, so it counts for every other way.
 */
export const fedLike = (r: CalibrationRecord, now: SheetFeed) => (r.fed ? r.fed.flip === now.flip && r.fed.landscape === now.landscape : now.flip !== "hand-same");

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
export const readingFits = (k: Pick<ScaleSpot, "reads">, r: ParsedReading) => !r.dir || (k.reads === "x" ? r.dir === "R" || r.dir === "L" : r.dir === "D" || r.dir === "U");
