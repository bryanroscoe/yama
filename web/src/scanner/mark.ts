// The finish mark read off the collector line's pixels, not its text (Bryan, 17 Dec 2026: "we should
// probably backtrain on anything and look for those stars for the foil. I didn't know the stars
// meant foil."). A modern card prints a star between its set code and language on a foil ("TRK ★ EN")
// and a dot on a regular card ("TRK • EN"). Text readers drop that one glyph: on 9 Dec a Star Trek
// collector booster filed four foils as regular and one regular card as foil with the mark plain on
// every saved strip, ML Kit having read the line without it (docs/scanner.md, "The mark by its
// shape"). The glyph itself is easy to tell apart by size: the star stands most of a capital's
// height, the dot under half of it.
//
// How: the strip's left half is thresholded against its local background (light text on a dark
// border and dark text on a light one, both tried), its blobs grouped into rows of letters sharing
// a baseline, and each row looked at for two to five letters (the set code), a mark between them and
// the next letter, then two more letters (the language). The mark's size, place and fill against
// the row's letters say star, dot or neither. Pure: runs in the scanner, the scan photo worker and
// Node for the lab (scanner-lab/mark_backfill.ts).

import type { FinishMark } from "./evidence";
import { toGray } from "./image";
import type { Gray, RgbaImage } from "./types";

/** The set code's length looked for where the caller doesn't know it. */
export const DEFAULT_SET_LENGTH = 3;
/** The share of the strip's width searched: the collector info sits in the card's left half. */
export const MARK_SEARCH_WIDTH = 0.55;
/** The widest strip read for the mark, in pixels (the scanner scales a wider one down). */
export const MARK_STRIP_MAX = 1600;
/** The widest a star's top fifth runs, over its own width: a capital runs across its top. */
export const STAR_TOP_SPAN = 0.65;
/**
 * A star's top fifth never runs its whole width in one row (blurred, at most 0.95 on the strips);
 * a capital's top bar does, however thin.
 */
export const STAR_TOP_BAR = 0.98;
/** Letters of the collector line, as shares of the strip's width (about 0.014 of it on a modern card). */
const LETTER_MIN = 0.0055;
const LETTER_MAX = 0.03;

/** One blob of ink. */
export interface Blob {
  /** Its label in the ink's label map (`Ink`). */
  id: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  area: number;
  /** Sum of x and y over its pixels, for the centre. */
  sx: number;
  sy: number;
}
const bw = (b: Blob) => b.x1 - b.x0 + 1;
const bh = (b: Blob) => b.y1 - b.y0 + 1;
const cxOf = (b: Blob) => b.sx / b.area;
const cyOf = (b: Blob) => b.sy / b.area;

/** What the line's pixels said, and the blob they said it of. */
export interface GlyphRead {
  mark: FinishMark | null;
  /** The mark's height, width and centre over the row's letters' height (0 at their top, 1 at the baseline). */
  h?: number;
  w?: number;
  cy?: number;
  /** Ink over its box, and its top fifth's width over its own (`topSpan`). */
  fill?: number;
  span?: number;
  /** Its top fifth's widest row over its own width (`topSpan`): 1 for a capital's bar. */
  bar?: number;
  /** Letters before and after it on the row. */
  before?: number;
  after?: number;
  /** The rows looked at with a set code's shape, for the lab. */
  rows?: number;
}

/**
 * Star, dot or neither on the collector line in `img`, the card's bottom strip (crops.ts `stripOf`)
 * or any crop of it holding the line. `setLength`, where known (the candidates' set code), keeps to
 * rows with that many letters before the mark. Null where no row showed one plainly.
 */
export function readMarkGlyph(img: RgbaImage | Gray, opts: { setLength?: number } = {}): GlyphRead {
  // Nearly every set that prints the mark has a three-letter code.
  const setLength = opts.setLength ?? DEFAULT_SET_LENGTH;
  const gray = "data" in img && img.data.length === img.width * img.height ? (img as Gray) : toGray(img as RgbaImage);
  const width = Math.max(1, Math.round(gray.width * MARK_SEARCH_WIDTH));
  const scale = gray.width;
  let best: GlyphRead = { mark: null, rows: 0 };
  let rows = 0;
  const seen = new Set<FinishMark>();
  for (const dark of [false, true]) {
    const ink = inkBlobs(gray, width, dark, Math.max(2, Math.round(scale * 0.02)));
    for (const row of letterRows(ink.blobs, scale)) {
      rows += 1;
      const r = markInRow(row, ink, setLength);
      if (r?.mark) seen.add(r.mark);
      if (r && (!best.mark || rank(r) > rank(best))) best = r;
    }
  }
  // Two rows (a card's line and one under it, or the other polarity's) that disagree: neither is said.
  // A row counts only with a letter-sized blob above where it starts (`lineAbove`), which a card on
  // top usually hides of the one beneath; but a mark under this card's own line, whose mark is unread,
  // isn't caught: that line can stand for the one above it (docs/scanner.md, "Not done").
  if (seen.size > 1) return { ...best, mark: null, rows };
  return { ...best, rows };
}

/** A sure read ranks over an unsure one: the one whose shape sits furthest inside its kind. */
const rank = (r: GlyphRead) => (r.mark ? 1 : 0) + (r.before ?? 0) / 10 + (r.after ?? 0) / 20;

/**
 * Blobs of ink in the first `width` columns: pixels lighter (or, `dark`, darker) than the mean
 * around them, `radius` each way, by enough to be print rather than paper grain.
 */
export function inkBlobs(g: Gray, width: number, dark: boolean, radius: number): Ink {
  const H = g.height;
  const W = width;
  // A summed-area table of the strip's left part, for the local mean and spread.
  const sum = new Float64Array((W + 1) * (H + 1));
  const sq = new Float64Array((W + 1) * (H + 1));
  for (let y = 0; y < H; y += 1) {
    let rs = 0;
    let rq = 0;
    for (let x = 0; x < W; x += 1) {
      const v = g.data[y * g.width + x]!;
      rs += v;
      rq += v * v;
      sum[(y + 1) * (W + 1) + x + 1] = sum[y * (W + 1) + x + 1]! + rs;
      sq[(y + 1) * (W + 1) + x + 1] = sq[y * (W + 1) + x + 1]! + rq;
    }
  }
  const ink = new Uint8Array(W * H);
  for (let y = 0; y < H; y += 1) {
    const ya = Math.max(0, y - radius);
    const yb = Math.min(H, y + radius + 1);
    for (let x = 0; x < W; x += 1) {
      const xa = Math.max(0, x - radius);
      const xb = Math.min(W, x + radius + 1);
      const n = (yb - ya) * (xb - xa);
      const s = sum[yb * (W + 1) + xb]! - sum[ya * (W + 1) + xb]! - sum[yb * (W + 1) + xa]! + sum[ya * (W + 1) + xa]!;
      const q = sq[yb * (W + 1) + xb]! - sq[ya * (W + 1) + xb]! - sq[yb * (W + 1) + xa]! + sq[ya * (W + 1) + xa]!;
      const mean = s / n;
      const sd = Math.sqrt(Math.max(0, q / n - mean * mean));
      const d = g.data[y * g.width + x]! - mean;
      // Print stands out from the mean around it by a good part of that area's own spread.
      const need = Math.max(10, 0.6 * sd);
      if (dark ? d < -need : d > need) ink[y * W + x] = 1;
    }
  }
  return components(ink, W, H);
}

/** Blobs of ink and which blob each pixel is in (-1: none), `width` pixels a row. */
export interface Ink {
  blobs: Blob[];
  label: Int32Array;
  width: number;
}

/** 8-connected blobs of a 0/1 image. */
function components(ink: Uint8Array, W: number, H: number): Ink {
  const label = new Int32Array(W * H).fill(-1);
  const out: Blob[] = [];
  const stack: number[] = [];
  for (let start = 0; start < ink.length; start += 1) {
    if (!ink[start] || label[start]! >= 0) continue;
    const id = out.length;
    const b: Blob = { id, x0: W, y0: H, x1: 0, y1: 0, area: 0, sx: 0, sy: 0 };
    label[start] = id;
    stack.push(start);
    while (stack.length) {
      const p = stack.pop()!;
      const x = p % W;
      const y = (p - x) / W;
      b.area += 1;
      b.sx += x;
      b.sy += y;
      if (x < b.x0) b.x0 = x;
      if (x > b.x1) b.x1 = x;
      if (y < b.y0) b.y0 = y;
      if (y > b.y1) b.y1 = y;
      for (let dy = -1; dy <= 1; dy += 1) {
        const yy = y + dy;
        if (yy < 0 || yy >= H) continue;
        for (let dx = -1; dx <= 1; dx += 1) {
          const xx = x + dx;
          if (xx < 0 || xx >= W) continue;
          const q = yy * W + xx;
          if (ink[q] && label[q]! < 0) {
            label[q] = id;
            stack.push(q);
          }
        }
      }
    }
    out.push(b);
  }
  return { blobs: out, label, width: W };
}

/** A row of letters sharing a baseline, left to right, and their median height. */
export interface Row {
  letters: Blob[];
  h: number;
}

const isLetter = (b: Blob, scale: number) => {
  const h = bh(b);
  const w = bw(b);
  return h >= LETTER_MIN * scale && h <= LETTER_MAX * scale && w <= 3.2 * h + 2 && w >= 0.12 * h && b.area >= 0.12 * w * h;
};

const median = (v: number[]) => {
  const s = [...v].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
};

/**
 * Rows of three letters or more, left to right: each joined to the nearest blob to its right within
 * two letters' height that is of about the row's letters' height and stands on their baseline, or is
 * smaller and centred on them (a star or dot set close). The row's height and baseline come from its
 * letters of full height, so a small mark between them doesn't break it.
 */
export function letterRows(blobs: Blob[], scale: number): Row[] {
  const letters = blobs.filter((b) => isLetter(b, scale)).sort((a, b) => a.x0 - b.x0);
  const used = new Set<Blob>();
  const rows: Row[] = [];
  for (const start of letters) {
    if (used.has(start)) continue;
    const chain = [start];
    const inChain = new Set<Blob>(chain);
    // The row's letters of full height: what the next is measured against, its baseline and top
    // followed along the row (a card held a little turned slants its line).
    const full = [start];
    for (;;) {
      const last = chain[chain.length - 1]!;
      const h = median(full.map(bh));
      const line = fitLine(full);
      let pick: Blob | null = null;
      for (const b of letters) {
        // Sorted by their left edge: past two letters' height to the right, none further on can join.
        if (b.x0 - last.x1 > 2.4 * h) break;
        if (used.has(b) || inChain.has(b) || b.x0 <= last.x1 - 0.2 * h) continue;
        const hb = bh(b);
        if (hb < 0.5 * h || hb > 1.5 * h) continue;
        const x = cxOf(b);
        const base = line.base(x);
        const top = line.top(x);
        // Looser while one letter is all the row has to go by: its slant isn't known yet.
        const tol = full.length < 2 ? 0.3 : 0.22;
        const ok = hb >= 0.9 * h ? Math.abs(b.y1 - base) <= tol * h && Math.abs(b.y0 - top) <= (tol + 0.08) * h : Math.abs((b.y0 + b.y1) / 2 - (top + base) / 2) <= 0.2 * h;
        if (!ok) continue;
        if (!pick || b.x0 < pick.x0) pick = b;
      }
      if (!pick) break;
      chain.push(pick);
      inChain.add(pick);
      if (bh(pick) >= 0.9 * h) full.push(pick);
    }
    if (chain.length >= 3) {
      for (const b of chain) used.add(b);
      rows.push({ letters: chain, h: median(full.map(bh)) });
    }
  }
  return rows;
}

/** The baseline and top of a row's letters as lines across it (least squares over their centres; level for one letter). */
function fitLine(full: readonly Blob[]): { base(x: number): number; top(x: number): number } {
  const n = full.length;
  const xs = full.map(cxOf);
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const mb = full.reduce((a, b) => a + b.y1, 0) / n;
  const mt = full.reduce((a, b) => a + b.y0, 0) / n;
  let sxx = 0;
  let sxb = 0;
  let sxt = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = xs[i]! - mx;
    sxx += dx * dx;
    sxb += dx * (full[i]!.y1 - mb);
    sxt += dx * (full[i]!.y0 - mt);
  }
  // A slant over 0.2 (11 degrees) is a row of something else, not one line of type.
  const slope = (v: number) => (sxx > 0 ? Math.max(-0.2, Math.min(0.2, v / sxx)) : 0);
  const sb = slope(sxb);
  const st = slope(sxt);
  return { base: (x) => mb + sb * (x - mx), top: (x) => mt + st * (x - mx) };
}

/**
 * In a row of letters, the mark after its set code: in the gap after two to five letters (a dot), or
 * one of the row's own blobs there that stands shorter than its neighbours and centred on them (a
 * star set close joins the row). Letters merged by blur count as one, so with the set code's length
 * known, any count up to it is tried. The row must have a line above it starting where it starts
 * (the rarity and number), as every modern collector block does.
 */
function markInRow(row: Row, ink: Ink, setLength: number): GlyphRead | null {
  const L = row.letters;
  const blobs = ink.blobs;
  // (A strip cut too high to show it is left unread: excusing that let rules text at the strip's top through.)
  if (!lineAbove(L[0]!, blobs, row.h)) return null;
  const gaps = L.slice(1).map((b, i) => b.x0 - L[i]!.x1);
  const usual = median(gaps);
  // Letters before each place in the row, counting a blob as wide as several letters as that many.
  const units = (b: Blob) => Math.max(1, Math.round(bw(b) / (0.85 * bh(b))));
  const fits = (n: number) => n >= 2 && Math.abs(n - setLength) <= 1;
  let best: GlyphRead | null = null;
  let before = 0;
  for (let i = 1; i < L.length; i += 1) {
    before += units(L[i - 1]!);
    if (before > 6) break;
    if (!fits(before)) continue;
    const prev = L[i - 1]!;
    // A star set close may have joined the row: the blob at i, with a letter after it.
    const inRow = L[i]!;
    // Only after exactly the set code's letters: a letter a little short beside taller ones isn't a star.
    if (i + 1 < L.length && units(inRow) === 1 && before === setLength) {
      const r = judge(inRow, prev, L[i + 1]!, before, L.length - i - 1, ink);
      if (r.mark) best = pickBetter(best, r, setLength);
    }
    const right = L[i]!;
    const gap = right.x0 - prev.x1;
    if (gap < Math.max(usual * 1.3, 0.3 * row.h)) continue;
    const top = (prev.y0 + right.y0) / 2;
    const base = (prev.y1 + right.y1) / 2;
    const lineH = Math.max(1, base - top + 1);
    // Blobs whose centre lies in the gap and within the row's height.
    const inGap = blobs.filter((b) => {
      if (b === prev || b === right) return false;
      const cx = cxOf(b);
      const cy = cyOf(b);
      return cx > prev.x1 && cx < right.x0 && cy > top && cy < base && bh(b) <= 1.1 * lineH && bw(b) <= 1.3 * lineH;
    });
    if (inGap.length === 0) continue;
    // The biggest blob there is the mark (specks of grain beside it are smaller).
    const m = inGap.reduce((a, b) => (b.area > a.area ? b : a));
    best = pickBetter(best, judge(m, prev, right, before, L.length - i, ink), setLength);
  }
  return best;
}

/** Whether a letter-sized blob stands above `first`, starting about where it does: the collector block's first line. */
function lineAbove(first: Blob, blobs: Blob[], h: number): boolean {
  return blobs.some((b) => b !== first && bh(b) >= 0.6 * h && bh(b) <= 1.5 * h && Math.abs(b.x0 - first.x0) <= 1.3 * h && b.y1 < first.y0 + 0.1 * h && b.y1 > first.y0 - 1.2 * h);
}

/**
 * Of two places in one row, the one that read a mark; where both did and disagree, the one after as
 * many letters as the set code has, else neither.
 */
function pickBetter(a: GlyphRead | null, b: GlyphRead, setLength: number): GlyphRead {
  if (!a || (b.mark && !a.mark)) return b;
  if (!b.mark || b.mark === a.mark) return a;
  if (b.before === setLength && a.before !== setLength) return b;
  if (a.before === setLength && b.before !== setLength) return a;
  return { ...a, mark: null };
}

/**
 * How wide its top fifth is, over its own width, on average and at its widest row: a star comes to
 * one point at the top, where a capital (E, N, T, D, F, P, R, Z) runs across, a thin bar included.
 */
function topSpan(m: Blob, ink: Ink): { mean: number; widest: number } {
  const rows = Math.max(1, Math.round(bh(m) / 5));
  let sum = 0;
  let widest = 0;
  for (let y = m.y0; y < m.y0 + rows; y += 1) {
    let lo = Infinity;
    let hi = -Infinity;
    for (let x = m.x0; x <= m.x1; x += 1) {
      if (ink.label[y * ink.width + x] !== m.id) continue;
      if (x < lo) lo = x;
      hi = x;
    }
    if (hi >= lo) {
      sum += hi - lo + 1;
      widest = Math.max(widest, hi - lo + 1);
    }
  }
  return { mean: sum / rows / bw(m), widest: widest / bw(m) };
}

/** A blob's shape against the letters either side of it: a star, a dot, or neither. */
function judge(m: Blob, prev: Blob, next: Blob, before: number, after: number, ink: Ink): GlyphRead {
  const top = (prev.y0 + next.y0) / 2;
  const base = (prev.y1 + next.y1) / 2;
  const lineH = Math.max(1, base - top + 1);
  const h = bh(m) / lineH;
  const w = bw(m) / lineH;
  const cy = (cyOf(m) - top) / lineH;
  const fill = m.area / (bw(m) * bh(m));
  const tops = topSpan(m, ink);
  const span = tops.mean;
  const out = { h: round(h), w: round(w), cy: round(cy), fill: round(fill), span: round(span), bar: round(tops.widest), before, after };
  // Measured on 1,659 of Bryan's scan photos against the text reader's star and dot (scanner-lab/mark):
  // the dot stands 0.41 to 0.58 of the letters' height (median 0.47), filling 0.65 to 0.85 of its box;
  // the star 0.76 to 0.89 (median 0.84), filling 0.51 to 0.73. Between the two, neither is said.
  // A dot: small, round, solid, centred (a period sits on the baseline, an apostrophe at the top);
  // smeared upright by a moving camera, a little taller but still narrow.
  const centred = cy >= 0.3 && cy <= 0.7;
  if (centred && h >= 0.2 && w >= 0.28 && w <= 0.68 && w <= 1.6 * h && h <= 1.6 * w && fill >= 0.58 && (h <= 0.62 || (h <= 0.72 && w <= 0.55 && fill >= 0.65))) return { mark: "nonfoil", ...out };
  // A star: most of a capital's height, about as wide, centred on the letters and not sitting on
  // their baseline as a lower-case letter would, coming to a point at the top. A five-pointed star
  // is a little wider than tall; a blurred dot smeared upright is narrower. Its top fifth spans at
  // most 0.61 of its width on the strips (median 0.21); every read there over 0.65 was a capital
  // (an E's top bar, the copyright line of an older card) or a promo's dot read with its neighbour.
  if (h >= 0.66 && h <= 0.89 && w >= 0.62 && w <= 1.2 && w >= 0.95 * h && fill <= 0.8 && span <= STAR_TOP_SPAN && tops.widest < STAR_TOP_BAR && cy >= 0.4 && cy <= 0.6 && m.y1 < base + 0.02 * lineH) return { mark: "foil", ...out };
  return { mark: null, ...out };
}

const round = (v: number) => Math.round(v * 100) / 100;
