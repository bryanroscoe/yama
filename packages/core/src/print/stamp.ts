// The holofoil security stamp many card pictures draw at the bottom centre of the card: a small
// silver oval in a notch on the frame's bottom edge (modern rares and mythics), or a grey
// triangle hanging under it (Universes Beyond and newer cards). Printed at home it comes out as a
// flat grey blob, so the picker prefers pictures without one and the print can paint it out.
//
// Pure: no DOM, runs in workers and in Node. `findStamp` looks only near the bottom centre, on a
// small grid at a fixed 4 cells per mm whatever the picture's resolution, so a 100 dpi preview
// and an 800 dpi original are judged alike (about 0.3 ms on a 100 dpi picture, a few ms on an
// 800 dpi one). It grows patches from the centre line (like-coloured ones, and anything lit that
// differs from the frame beside it), keeps those the size and place of a stamp (4 to 7.5 mm wide,
// top 78.5 to 82 mm down a Magic card), and scores them on symmetry, contrast, greyness, a frame
// edge running out either side and a triangle's or oval's outline.
//
// The picker can run it on MPC Autofill's 100 dpi previews; covering wants it run again on the
// picture being printed (a stamp found on the preview lands within a few pixels, see the tests).

import { detectBleedPx } from "./sheet";

/** A holo stamp's place in a picture: an ellipse, in fractions of the picture's own width and height (the whole picture as given, bleed included). */
export interface Stamp {
  cx: number;
  cy: number;
  rx: number;
  ry: number;
  /** how sure, 0..1 */
  score: number;
  /** The shape found: the oval in a notch, the triangle hanging under the edge, or another blob there. */
  kind?: "oval" | "triangle" | "other";
}

export interface FindStampOptions {
  /** The card's trim size in mm (63 × 88 for Magic), so the bleed can be told from the picture's shape. */
  cardW?: number;
  cardH?: number;
  /** The least score that counts as a stamp; below it findStamp answers null. Default STAMP_MIN_SCORE. */
  minScore?: number;
}

/** The score findStamp asks for by default: on 721 labelled MPC Autofill pictures and 50 Scryfall ones no stampless picture scored over 0.43 and all but four stamps scored 0.53 or more (most 0.9 to 1). */
export const STAMP_MIN_SCORE = 0.5;

/** Analysis grid, cells per mm. */
const G = 4;

interface Grid {
  /** Cells across and down. */
  gw: number;
  gh: number;
  /** RGB per cell. */
  rgb: Float32Array;
  /** Picture pixels per cell, and where cell (0, 0) starts in the picture. */
  step: number;
  ox: number;
  oy: number;
  /** The grid column of the card's centre line. */
  mid: number;
  /** Trim mm at the top of row 0, and the card's height over 88 mm (positions scale with it). */
  topMm: number;
  hScale: number;
}

/** The bottom-centre region of the picture, box-averaged onto the analysis grid. */
function sampleGrid(px: Uint8ClampedArray, w: number, h: number, cardW: number, cardH: number): Grid | null {
  const bleed = detectBleedPx(w, h, cardW, cardH);
  const perMm = (w - 2 * bleed) / cardW;
  if (!(perMm > 0.5)) return null;
  const top = bleed;
  const midX = w / 2;
  // 9.5 mm either side of the centre, from 76 mm down to the card's bottom edge (scaled for other card heights).
  const halfW = 9.5;
  const y0mm = cardH * (76 / 88);
  const y1mm = cardH - 0.25;
  const step = perMm / G;
  const gw = Math.round(2 * halfW * G);
  const gh = Math.round((y1mm - y0mm) * G);
  const ox = midX - halfW * perMm;
  const oy = top + y0mm * perMm;
  const rgb = new Float32Array(gw * gh * 3);
  for (let gy = 0; gy < gh; gy++) {
    const sy0 = oy + gy * step;
    let ya = Math.floor(sy0);
    let yb = Math.max(ya + 1, Math.floor(sy0 + step));
    ya = Math.max(0, Math.min(h - 1, ya));
    yb = Math.max(ya + 1, Math.min(h, yb));
    for (let gx = 0; gx < gw; gx++) {
      const sx0 = ox + gx * step;
      let xa = Math.floor(sx0);
      let xb = Math.max(xa + 1, Math.floor(sx0 + step));
      xa = Math.max(0, Math.min(w - 1, xa));
      xb = Math.max(xa + 1, Math.min(w, xb));
      let r = 0;
      let g = 0;
      let b = 0;
      let n = 0;
      // Big pictures: every other pixel each way is plenty for an average.
      const by = yb - ya > 6 ? 2 : 1;
      const bx = xb - xa > 6 ? 2 : 1;
      for (let y = ya; y < yb; y += by) {
        let i = (y * w + xa) * 4;
        for (let x = xa; x < xb; x += bx, i += 4 * bx) {
          r += px[i]!;
          g += px[i + 1]!;
          b += px[i + 2]!;
          n++;
        }
      }
      const o = (gy * gw + gx) * 3;
      rgb[o] = r / n;
      rgb[o + 1] = g / n;
      rgb[o + 2] = b / n;
    }
  }
  return { gw, gh, rgb, step, ox, oy, mid: gw / 2 - 0.5, topMm: y0mm, hScale: cardH / 88 };
}

const luma = (g: Grid, i: number) => 0.299 * g.rgb[i * 3]! + 0.587 * g.rgb[i * 3 + 1]! + 0.114 * g.rgb[i * 3 + 2]!;
const chroma = (g: Grid, i: number) => {
  const r = g.rgb[i * 3]!;
  const gg = g.rgb[i * 3 + 1]!;
  const b = g.rgb[i * 3 + 2]!;
  return Math.max(r, gg, b) - Math.min(r, gg, b);
};
const diff = (g: Grid, i: number, c: readonly number[]) =>
  Math.max(Math.abs(g.rgb[i * 3]! - c[0]!), Math.abs(g.rgb[i * 3 + 1]! - c[1]!), Math.abs(g.rgb[i * 3 + 2]! - c[2]!));

interface Region {
  cells: number[];
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  mean: [number, number, number];
}

/** The 3 × 3 average colour around a cell. */
function around(g: Grid, x: number, y: number): [number, number, number] {
  const c: [number, number, number] = [0, 0, 0];
  let n = 0;
  for (let dy = -1; dy <= 1; dy++)
    for (let dx = -1; dx <= 1; dx++) {
      const xx = x + dx;
      const yy = y + dy;
      if (xx < 0 || yy < 0 || xx >= g.gw || yy >= g.gh) continue;
      const i = (yy * g.gw + xx) * 3;
      c[0] += g.rgb[i]!;
      c[1] += g.rgb[i + 1]!;
      c[2] += g.rgb[i + 2]!;
      n++;
    }
  return [c[0] / n, c[1] / n, c[2] / n];
}

const MAX_CELLS = 10 * 6 * G * G;

/**
 * The connected cells around a seed that `accept` takes, or null when they spread too far or reach
 * the search area's edge to be a stamp. With `fillHoles`, each row is taken whole from its
 * first cell to its last: a silver oval's dark flecks belong to it.
 */
function grow(g: Grid, sx: number, sy: number, seen: Int32Array, tag: number, accept: (j: number) => boolean, fillHoles = false): Region | null {
  const stack = [sy * g.gw + sx];
  seen[sy * g.gw + sx] = tag;
  const lo = new Int32Array(g.gh).fill(g.gw);
  const hi = new Int32Array(g.gh).fill(-1);
  let count = 0;
  while (stack.length) {
    const i = stack.pop()!;
    const x = i % g.gw;
    const y = (i - x) / g.gw;
    if (++count > MAX_CELLS || x === 0 || x === g.gw - 1 || y === 0 || y === g.gh - 1) return null;
    if (x < lo[y]!) lo[y] = x;
    if (x > hi[y]!) hi[y] = x;
    for (const j of [i - 1, i + 1, i - g.gw, i + g.gw]) {
      if (seen[j] === tag || !accept(j)) continue;
      seen[j] = tag;
      stack.push(j);
    }
  }
  const cells: number[] = [];
  const sum: [number, number, number] = [0, 0, 0];
  let x0 = g.gw;
  let x1 = -1;
  let y0 = -1;
  let y1 = -1;
  for (let y = 0; y < g.gh; y++) {
    if (hi[y]! < 0) continue;
    if (y0 < 0) y0 = y;
    y1 = y;
    if (lo[y]! < x0) x0 = lo[y]!;
    if (hi[y]! > x1) x1 = hi[y]!;
    for (let x = lo[y]!; x <= hi[y]!; x++) {
      const i = y * g.gw + x;
      if (!fillHoles && seen[i] !== tag) continue;
      cells.push(i);
      sum[0] += g.rgb[i * 3]!;
      sum[1] += g.rgb[i * 3 + 1]!;
      sum[2] += g.rgb[i * 3 + 2]!;
    }
  }
  const n = cells.length;
  return { cells, x0, x1, y0, y1, mean: [sum[0] / n, sum[1] / n, sum[2] / n] };
}

/** Each row's colour well to either side of the centre (the median of 8 cells each side), robust to text. */
function sideColours(g: Grid): [number, number, number][] {
  const out: [number, number, number][] = [];
  const vals: number[][] = [[], [], []];
  for (let y = 0; y < g.gh; y++) {
    for (const v of vals) v.length = 0;
    for (let x = 0; x < g.gw; x++) {
      if (x >= 8 && x < g.gw - 8) continue;
      const i = (y * g.gw + x) * 3;
      for (let k = 0; k < 3; k++) vals[k]!.push(g.rgb[i + k]!);
    }
    const med = (a: number[]) => a.sort((p, q) => p - q)[a.length >> 1]!;
    out.push([med(vals[0]!), med(vals[1]!), med(vals[2]!)]);
  }
  return out;
}

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
/** 0 at `bad`, 1 at `good` (either way round), straight between. */
const ramp = (v: number, bad: number, good: number) => clamp01((v - bad) / (good - bad));

interface Judged {
  score: number;
  kind: "oval" | "triangle" | "other";
  /** Enclosing ellipse in grid cells. */
  ex: number;
  ey: number;
  erx: number;
  ery: number;
}

/** The smallest axis-aligned ellipse (on a coarse search) centred on the region's middle column that holds every cell whole. */
function enclose(r: Region, gw: number): { ex: number; ey: number; erx: number; ery: number } {
  const cx = (r.x0 + r.x1) / 2;
  const W = r.x1 - r.x0 + 1;
  const H = r.y1 - r.y0 + 1;
  let best = { ex: cx, ey: (r.y0 + r.y1) / 2, erx: W / 2, ery: H / 2, area: Infinity };
  for (let t = 0; t <= 8; t++) {
    const ey = r.y0 - 0.5 + (H * t) / 8;
    for (let k = 0; k <= 8; k++) {
      const aspect = (W / H) * (0.7 + 0.1 * k);
      // Scale so the farthest cell corner lies on the ellipse: rx = s * aspect, ry = s.
      let m = 0;
      for (const i of r.cells) {
        const x = i % gw;
        const y = (i - x) / gw;
        const dx = (Math.abs(x - cx) + 0.5) / aspect;
        const dy = Math.abs(y - ey) + 0.5;
        const v = dx * dx + dy * dy;
        if (v > m) m = v;
      }
      const area = m * aspect;
      if (area < best.area) best = { ex: cx, ey, erx: Math.sqrt(m) * aspect, ery: Math.sqrt(m), area };
    }
  }
  return best;
}

function judge(g: Grid, r: Region, onBlack = false): Judged | null {
  const W = (r.x1 - r.x0 + 1) / G;
  const H = (r.y1 - r.y0 + 1) / G;
  if (W < 4 || W > 7.5 || H < 2.2 || H > 4.5) return null;
  const cx = (r.x0 + r.x1) / 2;
  if (Math.abs(cx - g.mid) / G > 0.75) return null;
  // Where it sits: a stamp's top is 79 to 81.5 mm down a Magic card, its bottom 83 to 84.5 mm (measured on 774 pictures).
  const topMm = (g.topMm + r.y0 / G) / g.hScale;
  const botMm = (g.topMm + (r.y1 + 1) / G) / g.hScale;
  if (topMm < 78.5 || topMm > 81.9 || botMm < 82.5 || botMm > 84.9) return null;
  const n = r.cells.length;
  const fill = n / ((r.x1 - r.x0 + 1) * (r.y1 - r.y0 + 1));
  if (fill < 0.38) return null;
  const meanL = 0.299 * r.mean[0] + 0.587 * r.mean[1] + 0.114 * r.mean[2];
  const meanC = Math.max(...r.mean) - Math.min(...r.mean);

  // Mirror symmetry about the region's own middle.
  const mask = new Set(r.cells);
  let both = 0;
  for (const i of r.cells) {
    const x = i % g.gw;
    const y = (i - x) / g.gw;
    const mx = Math.round(2 * cx - x);
    if (mask.has(y * g.gw + mx)) both++;
  }
  const sym = both / n;

  // Row widths: a triangle narrows downwards from its top; an oval is widest in the middle.
  const widths: number[] = [];
  for (let y = r.y0; y <= r.y1; y++) {
    let c = 0;
    for (let x = r.x0; x <= r.x1; x++) if (mask.has(y * g.gw + x)) c++;
    widths.push(c);
  }
  const hRows = widths.length;
  const maxW = Math.max(...widths);
  const peakAt = widths.indexOf(maxW) / Math.max(1, hRows - 1);
  // A triangle is (near) its widest along its top and comes to a point; an oval narrows both ways.
  const topW = Math.max(...widths.slice(0, Math.max(1, Math.round(hRows / 5)))) / maxW;
  const botW = Math.max(...widths.slice(-Math.max(1, Math.round(hRows / 5)))) / maxW;
  let kind: Judged["kind"] = "other";
  if (topW >= 0.85 && botW <= 0.5 && fill < 0.72) kind = "triangle";
  else if (topW < 0.85 && botW < 0.85 && peakAt > 0.15 && peakAt < 0.85 && fill > 0.6) kind = "oval";

  // Contrast with what's beside and below it.
  const ring: [number, number, number] = [0, 0, 0];
  let rn = 0;
  for (const i of r.cells) {
    const x = i % g.gw;
    const y = (i - x) / g.gw;
    for (const j of [i - 2, i + 2, i + 2 * g.gw]) {
      const jx = j % g.gw;
      if (j < 0 || j >= g.gw * g.gh || Math.abs(jx - x) > 2 || mask.has(j)) continue;
      if (j === i + 2 * g.gw && y + 2 >= g.gh) continue;
      ring[0] += g.rgb[j * 3]!;
      ring[1] += g.rgb[j * 3 + 1]!;
      ring[2] += g.rgb[j * 3 + 2]!;
      rn++;
    }
  }
  if (!rn) return null;
  const ringC = [ring[0] / rn, ring[1] / rn, ring[2] / rn];
  // Found as "anything lit": it must stand on the black border, black right under it.
  if (onBlack) {
    let under = 0;
    let k = 0;
    for (let y = r.y1 + 1; y <= Math.min(g.gh - 1, r.y1 + 2); y++)
      for (let x = r.x0; x <= r.x1; x++) {
        under += luma(g, y * g.gw + x);
        k++;
      }
    if (!k || under / k > 40) return null;
  }
  const contrast = Math.max(Math.abs(ringC[0]! - r.mean[0]), Math.abs(ringC[1]! - r.mean[1]), Math.abs(ringC[2]! - r.mean[2]));

  // The frame's bottom edge: a strong change from one row to the next, on both sides of the
  // stamp, at its top (a triangle hangs from it) or through it (an oval sits across it).
  const span = 4 * G;
  const rowMean = (y: number, xa: number, xb: number): [number, number, number] => {
    const c: [number, number, number] = [0, 0, 0];
    let k = 0;
    for (let x = Math.max(0, xa); x <= Math.min(g.gw - 1, xb); x++) {
      const i = (y * g.gw + x) * 3;
      c[0] += g.rgb[i]!;
      c[1] += g.rgb[i + 1]!;
      c[2] += g.rgb[i + 2]!;
      k++;
    }
    return k ? [c[0] / k, c[1] / k, c[2] / k] : c;
  };
  const step3 = (a: number[], b: number[]) => Math.max(Math.abs(a[0]! - b[0]!), Math.abs(a[1]! - b[1]!), Math.abs(a[2]! - b[2]!));
  let edge = 0;
  const ya = Math.max(0, r.y0 - 3);
  const yb = Math.min(g.gh - 2, r.y0 + Math.ceil(0.75 * (r.y1 - r.y0)));
  const lx1 = r.x0 - 2;
  const lx0 = lx1 - span;
  const rx0 = r.x1 + 2;
  const rx1 = rx0 + span;
  for (let y = ya; y <= yb; y++) {
    // Allow the edge a row's slack between the two sides.
    const l = Math.max(step3(rowMean(y, lx0, lx1), rowMean(y + 1, lx0, lx1)), y + 2 < g.gh ? step3(rowMean(y, lx0, lx1), rowMean(y + 2, lx0, lx1)) * 0.9 : 0);
    const rr = Math.max(step3(rowMean(y, rx0, rx1), rowMean(y + 1, rx0, rx1)), y + 2 < g.gh ? step3(rowMean(y, rx0, rx1), rowMean(y + 2, rx0, rx1)) * 0.9 : 0);
    edge = Math.max(edge, Math.min(l, rr));
  }

  const terms = [
    ramp(sym, 0.6, 0.85),
    ramp(contrast, 12, 40),
    // A crisp grey shape needs no edge to vouch for it (a dark text box over the black border has none).
    Math.max(ramp(edge, 15, 45), kind !== "other" && sym >= 0.85 && contrast >= 60 ? 0.8 : 0),
    ramp(meanC, 80, 45),
    ramp(meanL, 35, 70),
    kind === "other" ? 0.6 : 1,
    ramp(W / H, 1.05, 1.4) * ramp(W / H, 3.4, 2.6),
  ];
  let logSum = 0;
  for (const t of terms) logSum += Math.log(Math.max(t, 1e-4));
  // The mean of the logs, held down by the weakest: one clear failure sinks it.
  const score = Math.exp(logSum / terms.length) * Math.min(1, Math.min(...terms) / 0.35);
  const e = enclose(r, g.gw);
  return { score, kind, ...e };
}

/** The picture's holo stamp, or null when it has none. `pixels` is RGBA, w*h*4, the whole picture (with its bleed, if any). `cardW`/`cardH` are the card's trim size in mm (63 x 88 for Magic), so the bleed can be told from the aspect: use detectBleedPx from ./sheet. */
export function findStamp(pixels: Uint8ClampedArray, w: number, h: number, opts: FindStampOptions = {}): Stamp | null {
  const cand = bestCandidate(pixels, w, h, opts);
  if (!cand || cand.score < (opts.minScore ?? STAMP_MIN_SCORE)) return null;
  return cand;
}

/** The likeliest stamp-shaped thing at the bottom centre, however unlikely (for tuning; findStamp applies the threshold). */
export function bestCandidate(pixels: Uint8ClampedArray, w: number, h: number, opts: FindStampOptions = {}): Stamp | null {
  if (w < 32 || h < 32 || pixels.length < w * h * 4) return null;
  const g = sampleGrid(pixels, w, h, opts.cardW ?? 63, opts.cardH ?? 88);
  if (!g) return null;
  const seen = new Int32Array(g.gw * g.gh).fill(-1);
  let best = null as Judged | null;
  let tag = 0;
  const c = Math.round(g.mid);
  const consider = (r: Region | null, onBlack = false) => {
    const j = r && judge(g, r, onBlack);
    if (j && (!best || j.score > best.score)) best = j;
  };
  // Like-coloured patches: a loose pass, then a tight one for a faint stamp a loose fill runs out of.
  for (const tol of [42, 22]) {
    seen.fill(-1);
    for (let y = 2; y < g.gh - 2; y++) {
      for (const x of [c - 1, c, c + 1]) {
        const i = y * g.gw + x;
        if (seen[i] !== -1) continue;
        if (luma(g, i) < 45 || chroma(g, i) > 75) continue;
        const ref = around(g, x, y);
        consider(grow(g, x, y, seen, tag++, (j) => diff(g, j, ref) <= tol && chroma(g, j) <= 75));
      }
    }
  }
  // Anything lit and unlike the frame beside it: a textured stamp no one colour covers, cut out
  // by its dark outline or the black border.
  const side = sideColours(g);
  const unlikeSide = (j: number) => {
    const y = (j - (j % g.gw)) / g.gw;
    const sc = side[y]!;
    return luma(g, j) >= 30 && (0.299 * sc[0] + 0.587 * sc[1] + 0.114 * sc[2] < 30 || diff(g, j, sc) > 28);
  };
  seen.fill(-1);
  for (let y = 2; y < g.gh - 2; y++) {
    for (const x of [c - 1, c, c + 1]) {
      const i = y * g.gw + x;
      if (seen[i] !== -1 || !unlikeSide(i)) continue;
      consider(grow(g, x, y, seen, tag++, unlikeSide, true), true);
    }
  }
  if (!best) return null;
  const toX = (gx: number) => g.ox + (gx + 0.5) * g.step;
  const toY = (gy: number) => g.oy + (gy + 0.5) * g.step;
  return {
    cx: toX(best.ex) / w,
    cy: toY(best.ey) / h,
    rx: (best.erx * g.step) / w,
    ry: (best.ery * g.step) / h,
    score: Math.round(best.score * 1000) / 1000,
    kind: best.kind,
  };
}

export interface CoverOptions {
  /** Grow the painted area by this many times the default margin (about 0.3 mm). Default 1. */
  margin?: number;
  /**
   * Also paint out the notch the stamp sits in (the frame's bracket or arch around it), where the
   * frame beside it shows what's under it. Default true. False leaves the notch and the break in the
   * frame line as they are and empties only the stamp, a place for a real holo sticker.
   */
  notch?: boolean;
  /** The card the picture shows, mm (63 × 88): with `notch: false`, a real stamp's size on it. */
  cardW?: number;
  cardH?: number;
}

/**
 * Paint over the stamp in place so the frame's bottom edge reads as if it never had one.
 *
 * What goes: the stamp's ellipse plus a margin and, where the rows beside it agree on what the
 * frame looks like there (a plain frame band, the black border), every pixel joined to it that
 * differs from that look, which takes the notch's bracket or arch with it. Rows whose two sides
 * disagree (art on a borderless card) lose only the ellipse, so art isn't smeared.
 *
 * How it's filled: each row's gap from the pixels either side of it, each side mirrored inwards
 * and the two blended across, so frame stays frame, black stays black and the edge between them
 * runs straight.
 *
 * With `notch: false` the stamp alone goes, filled from the notch around it (emptyStamp).
 *
 * Says whether it painted anything: false for no ellipse, or a stamp whose own outline can't be made out.
 */
export function coverStamp(pixels: Uint8ClampedArray, w: number, h: number, stamp: Stamp, opts: CoverOptions = {}): boolean {
  const cx = stamp.cx * w;
  const cy = stamp.cy * h;
  const rx = stamp.rx * w;
  const ry = stamp.ry * h;
  if (!(rx > 0 && ry > 0) || pixels.length < w * h * 4) return false;
  if (opts.notch === false) return emptyStamp(pixels, w, h, stamp.kind, opts.cardW ?? 63, opts.cardH ?? 88);
  // About 0.3 mm: the stamp is near 5.5 mm across.
  const pad = (opts.margin ?? 1) * Math.max(1, rx * 0.11);

  // The window worked in, and the side bands that say what a clean row looks like.
  const wx0 = Math.max(0, Math.floor(cx - 3.2 * rx));
  const wx1 = Math.min(w - 1, Math.ceil(cx + 3.2 * rx));
  const wy0 = Math.max(0, Math.floor(cy - 2 * ry));
  const wy1 = Math.min(h - 1, Math.ceil(cy + 1.6 * ry));
  const ww = wx1 - wx0 + 1;
  const wh = wy1 - wy0 + 1;
  if (ww < 3 || wh < 1) return false;
  const bandIn = 2.3 * rx;
  const bandOut = 3.1 * rx;
  // Each row's clean look: its left and right bands' colours, blended across by position. A row
  // counts when the two agree, or when each is flat (a frame line shading from one colour to
  // another); art, which is neither, doesn't.
  const refL = new Float32Array(wh * 3);
  const refR = new Float32Array(wh * 3);
  const refOk = new Uint8Array(wh);
  const xl = cx - (bandIn + bandOut) / 2;
  const xr = cx + (bandIn + bandOut) / 2;
  for (let y = wy0; y <= wy1; y++) {
    // The median each way, so text crossing the band (the artist's name) doesn't count, and how
    // far the band's middle half spreads.
    const side = (a: number, b: number): { c: [number, number, number]; spread: number } | null => {
      const xa = Math.max(0, Math.round(a));
      const xb = Math.min(w - 1, Math.round(b));
      if (xb < xa) return null;
      const c: [number, number, number] = [0, 0, 0];
      let spread = 0;
      for (let k = 0; k < 3; k++) {
        const v: number[] = [];
        for (let x = xa; x <= xb; x++) v.push(pixels[(y * w + x) * 4 + k]!);
        v.sort((p, q) => p - q);
        c[k] = v[v.length >> 1]!;
        spread = Math.max(spread, v[(v.length * 3) >> 2]! - v[v.length >> 2]!);
      }
      return { c, spread };
    };
    const l = side(cx - bandOut, cx - bandIn);
    const r = side(cx + bandIn, cx + bandOut);
    if (!l || !r) continue;
    const k = y - wy0;
    const agree = Math.max(Math.abs(l.c[0] - r.c[0]), Math.abs(l.c[1] - r.c[1]), Math.abs(l.c[2] - r.c[2])) <= 30;
    if (agree || (l.spread <= 12 && r.spread <= 12)) {
      refOk[k] = 1;
      for (let c = 0; c < 3; c++) {
        refL[k * 3 + c] = l.c[c]!;
        refR[k * 3 + c] = r.c[c]!;
      }
    }
  }
  /** How far a pixel is from its row's clean look. */
  const offBy = (k: number, x: number) => {
    const t = Math.max(0, Math.min(1, (x - xl) / (xr - xl)));
    const o = ((wy0 + k) * w + x) * 4;
    let d = 0;
    for (let c = 0; c < 3; c++) d = Math.max(d, Math.abs(pixels[o + c]! - ((1 - t) * refL[k * 3 + c]! + t * refR[k * 3 + c]!)));
    return d;
  };

  // The mask: the ellipse plus margin, then (for the notch) what's joined to it and off the clean look.
  const mask = new Uint8Array(ww * wh);
  const stack: number[] = [];
  const ex = rx + pad;
  const ey = ry + pad;
  for (let y = wy0; y <= wy1; y++)
    for (let x = wx0; x <= wx1; x++) {
      const dx = (x + 0.5 - cx) / ex;
      const dy = (y + 0.5 - cy) / ey;
      if (dx * dx + dy * dy < 1) {
        const m = (y - wy0) * ww + (x - wx0);
        mask[m] = 1;
        stack.push(m);
      }
    }
  {
    // The notch never reaches past the side bands, nor far above the stamp.
    const nx0 = Math.max(wx0, Math.floor(cx - bandIn + pad));
    const nx1 = Math.min(wx1, Math.ceil(cx + bandIn - pad));
    const off = (m: number) => {
      const k = (m / ww) | 0;
      if (!refOk[k]) return false;
      const x = wx0 + (m - k * ww);
      if (x < nx0 || x > nx1) return false;
      return offBy(k, x) > 36;
    };
    while (stack.length) {
      const m = stack.pop()!;
      const x = m % ww;
      for (const j of [x > 0 ? m - 1 : -1, x < ww - 1 ? m + 1 : -1, m - ww, m + ww]) {
        if (j < 0 || j >= mask.length || mask[j] || !off(j)) continue;
        mask[j] = 2;
        stack.push(j);
      }
    }
    // Rows over art can't say what's clean, so the notch found in the frame's rows stands in for
    // them: an ellipse as wide as it.
    let half = 0;
    let top = wh;
    for (let m = 0; m < mask.length; m++)
      if (mask[m] === 2) {
        half = Math.max(half, Math.abs(wx0 + (m % ww) + 0.5 - cx));
        top = Math.min(top, (m / ww) | 0);
      }
    half = Math.min(half, 1.7 * rx);
    // An oval's arch rises over art above the frame line; a triangle's bracket hangs from it, so
    // nothing above where the frame's rows found it is the notch (rules text may sit just there).
    const reachUp = stamp.kind === "oval" ? Math.max(0, Math.floor(cy - 1.45 * ry) - wy0) : top;
    if (half > rx + pad) {
      const nrx = half + pad;
      const nry = 1.45 * ry;
      for (let k = Math.max(0, reachUp); k < wh; k++) {
        if (refOk[k]) continue;
        const dy = (wy0 + k + 0.5 - cy) / nry;
        if (dy > 0 || dy * dy >= 1) continue;
        const reach = nrx * Math.sqrt(1 - dy * dy);
        for (let x = Math.max(wx0, Math.floor(cx - reach)); x <= Math.min(wx1, Math.ceil(cx + reach)); x++) {
          const m = k * ww + (x - wx0);
          if (!mask[m]) mask[m] = 4;
        }
      }
    }
    // Within the notch found so far, take fainter strokes too (a bracket's light bevel).
    let bx0 = ww;
    let bx1 = -1;
    let by0 = wh;
    let by1 = -1;
    for (let m = 0; m < mask.length; m++) {
      if (mask[m] !== 2) continue;
      const k = (m / ww) | 0;
      const x = m - k * ww;
      if (x < bx0) bx0 = x;
      if (x > bx1) bx1 = x;
      if (k < by0) by0 = k;
      if (k > by1) by1 = k;
    }
    const growX = Math.round(0.25 * rx);
    bx0 = Math.max(0, bx0 - growX, Math.floor(cx - bandIn) - wx0);
    bx1 = Math.min(ww - 1, bx1 + growX, Math.ceil(cx + bandIn) - wx0);
    by0 = Math.max(0, by0 - Math.round(pad));
    by1 = Math.min(wh - 1, by1 + Math.round(pad));
    for (let k = by0; k <= by1; k++) {
      if (!refOk[k]) continue;
      for (let x = bx0; x <= bx1; x++) {
        const m = k * ww + x;
        if (mask[m]) continue;
        if (offBy(k, wx0 + x) > 12) mask[m] = 2;
      }
    }
    // Grow what the notch added by the margin, for its soft edge.
    const r = Math.max(1, Math.round(pad));
    const grown = mask.slice();
    for (let k = 0; k < wh; k++)
      for (let x = 0; x < ww; x++) {
        if (mask[k * ww + x] !== 2) continue;
        for (let dy = -r; dy <= r; dy++)
          for (let dx = -r; dx <= r; dx++) {
            const yy = k + dy;
            const xx = x + dx;
            if (yy >= 0 && yy < wh && xx >= 0 && xx < ww && !grown[yy * ww + xx]) grown[yy * ww + xx] = 3;
          }
      }
    mask.set(grown);
  }

  // Fill each row's masked runs from the pixels either side.
  const row = new Uint8ClampedArray(w * 4);
  for (let k = 0; k < wh; k++) {
    const y = wy0 + k;
    row.set(pixels.subarray(y * w * 4, (y + 1) * w * 4));
    let x = 0;
    while (x < ww) {
      if (!mask[k * ww + x]) {
        x++;
        continue;
      }
      let e = x;
      while (e + 1 < ww && mask[k * ww + e + 1]) e++;
      const a = wx0 + x;
      const b = wx0 + e;
      const n = b - a + 1;
      // Mirror each side about the gap's edge: continuous at both ends, the side's texture kept.
      const lo = Math.max(0, a - 1);
      const hi = Math.min(w - 1, b + 1);
      for (let px = a; px <= b; px++) {
        const t = (px - a + 0.5) / n;
        const s = t * t * (3 - 2 * t);
        const l = Math.max(0, Math.min(lo, 2 * a - 1 - px)) * 4;
        const r = Math.min(w - 1, Math.max(hi, 2 * b + 1 - px)) * 4;
        const o = (y * w + px) * 4;
        for (let c = 0; c < 3; c++) pixels[o + c] = (1 - s) * row[l + c]! + s * row[r + c]!;
      }
      x = e + 1;
    }
  }
  return true;
}

/** Points round a stamp's outline that emptyStamp looks at. */
const RING = 72;
/** A sample this far from the notch's usual colour is something else: the stamp, the frame line's end, a bracket. */
const RING_OFF = 36;

interface Outline {
  cx: number;
  cy: number;
  /** Half its width and height, pixels. */
  hw: number;
  hh: number;
  triangle: boolean;
}

/** Points `out` pixels outside the outline (inside it when negative), and how far a point is outside it. */
function outlinePoints(o: Outline, out: number): { x: number; y: number }[] {
  if (!o.triangle) {
    return Array.from({ length: RING }, (_, i) => {
      const a = (2 * Math.PI * i) / RING;
      return { x: o.cx + (o.hw + out) * Math.cos(a), y: o.cy + (o.hh + out) * Math.sin(a) };
    });
  }
  // Point down: along each side but not right at the corners, which are rounded.
  const [A, B, C] = [{ x: o.cx - o.hw, y: o.cy - o.hh }, { x: o.cx + o.hw, y: o.cy - o.hh }, { x: o.cx, y: o.cy + o.hh }];
  return [[A, B], [B, C], [C, A]].flatMap(([p, q]) => {
    const [dx, dy] = [q!.x - p!.x, q!.y - p!.y];
    const len = Math.hypot(dx, dy) || 1;
    return Array.from({ length: RING / 3 }, (_, i) => {
      const f = 0.12 + (0.76 * i) / (RING / 3 - 1);
      return { x: p!.x + dx * f + (dy / len) * out, y: p!.y + dy * f - (dx / len) * out };
    });
  });
}

/** How round the triangle's corners are, of half its width: a real one's reach 0.25 mm short of its sides' meeting. */
const CORNER = 0.068;

/** Whether a point is inside the outline or within `out` of it. */
function inOutline(o: Outline, x: number, y: number, out: number): boolean {
  if (!o.triangle) return ((x - o.cx) / (o.hw + out)) ** 2 + ((y - o.cy) / (o.hh + out)) ** 2 < 1;
  // The triangle drawn in by its corners' radius, then grown back by it: straight sides, round corners.
  const round = o.hw * CORNER;
  const len = Math.hypot(o.hw, 2 * o.hh);
  const top = o.cy - o.hh + round;
  // Its point rises as its two sides come in; its top corners come in as both the top and a side do.
  const tip = o.cy + o.hh - (round * len) / o.hw;
  const half = ((tip - top) * o.hw) / (2 * o.hh);
  if (half <= 0) return false;
  const dx = Math.abs(x - o.cx);
  const over = Math.max(top - y, (dx * 2 * o.hh + (y - tip) * o.hw) / len);
  if (over <= 0) return true;
  // The nearest of the top side and the slanted one (this half of it).
  const toSide = (ax: number, ay: number, bx: number, by: number) => {
    const [ux, uy] = [bx - ax, by - ay];
    const f = Math.min(1, Math.max(0, ((dx - ax) * ux + (y - ay) * uy) / (ux * ux + uy * uy)));
    return Math.hypot(dx - ax - f * ux, y - ay - f * uy);
  };
  return Math.min(toSide(0, top, half, top), toSide(half, top, 0, tip)) < round + out;
}

/**
 * A printed stamp on a 63 × 88 mm card, mm: half its width, its height for its width, how far down
 * the card its middle is. Every stamp Wizards prints is one size (measured on 40 of Scryfall's
 * scans: ovals 2.5 to 2.9, triangles 2.8 to 3.1, within 0.25 mm of the card's middle); the ranges
 * leave room for a picture cropped or framed a little off.
 */
const REAL = {
  oval: { flat: [0.46, 0.5, 0.54], from: 2.3, to: 3.1 },
  triangle: { flat: [0.56], from: 2.5, to: 3.4 },
} as const;
const REAL_CY: [number, number] = [81.1, 83.1];
const REAL_CX = 0.6;
/** The least of the rim that must look like a stamp's. */
const RIM = 0.6;

/**
 * Empty the stamp and leave its notch as it is. What findStamp encloses can take in the notch, or
 * miss part of the stamp, so the stamp's own outline is looked for where a real one prints, at a
 * real one's size: the oval or triangle with the most of its rim unlike what lies just outside,
 * and that outside all one colour (the notch); failing that, a rim of one light colour unlike what
 * lies outside it (a flat stamp straight on the art). Then it is filled from what's round it: with
 * a notch, the few samples that land on the frame line's ends are left out, so the line can't
 * bleed in. Each pixel is the samples' mean by nearness, so shading carries across. With no such
 * outline it paints nothing and says so: half a stamp in a smear is worse than the stamp.
 */
function emptyStamp(pixels: Uint8ClampedArray, w: number, h: number, kind: Stamp["kind"], cardW: number, cardH: number): boolean {
  const bleed = detectBleedPx(w, h, cardW, cardH);
  // Pixels in a millimetre of a 63 × 88 mm card.
  const [ux, uy] = [(w - 2 * bleed) / 63, (h - 2 * bleed) / 88];
  if (!(ux > 0.5 && uy > 0.5)) return false;
  type Colour = [number, number, number];
  const at = (p: { x: number; y: number }): Colour | null => {
    const [x, y] = [Math.floor(p.x), Math.floor(p.y)];
    if (x < 0 || y < 0 || x >= w || y >= h) return null;
    const o = (y * w + x) * 4;
    return [pixels[o]!, pixels[o + 1]!, pixels[o + 2]!];
  };
  const median = (cs: Colour[]): Colour => [0, 1, 2].map((k) => cs.map((c) => c[k]!).sort((p, q) => p - q)[cs.length >> 1]!) as Colour;
  const like = (c: Colour, u: Colour) => c.every((v, k) => Math.abs(v - u[k]!) <= RING_OFF);
  const edge = Math.max(1.2, 0.14 * ux);

  // How much of an outline's rim looks like a stamp's: in a notch of one colour, or itself one light colour.
  const score = (o: Outline, flat: boolean): number => {
    const outer = outlinePoints(o, edge).map(at);
    const inner = outlinePoints(o, -edge * 1.5).map(at);
    const seen = (flat ? inner : outer).filter((c): c is Colour => !!c);
    if (seen.length < RING / 2) return 0;
    const one = median(seen);
    if (flat && 0.299 * one[0] + 0.587 * one[1] + 0.114 * one[2] < 45) return 0;
    const [is, isnt] = flat ? [inner, outer] : [outer, inner];
    let n = 0;
    for (let i = 0; i < RING; i++) if (is[i] && isnt[i] && like(is[i]!, one) && !like(isnt[i]!, one)) n++;
    return n / RING;
  };
  const steps = (from: number, to: number, by: number) => Array.from({ length: Math.round((to - from) / by) + 1 }, (_, i) => from + i * by);
  interface Try {
    score: number;
    hw: number;
    flat: number;
    x: number;
    y: number;
    triangle: boolean;
  }
  const outline = (t: Omit<Try, "score">): Outline => ({ cx: bleed + (31.5 + t.x) * ux, cy: bleed + t.y * uy, hw: t.hw * ux, hh: t.hw * t.flat * ux, triangle: t.triangle });
  const search = (flat: boolean): Try | null => {
    // Everywhere it could be, roughly, then closely round the best few.
    const rough: Try[] = [];
    for (const triangle of kind === "triangle" ? [true] : kind === "oval" ? [false] : [false, true]) {
      const real = triangle ? REAL.triangle : REAL.oval;
      for (const f of real.flat)
        for (const hw of steps(real.from, real.to, 0.2))
          for (const y of steps(REAL_CY[0], REAL_CY[1], 0.2))
            for (const x of steps(-REAL_CX, REAL_CX, 0.2)) {
              const t = { hw, flat: f, x, y, triangle };
              rough.push({ ...t, score: score(outline(t), flat) });
            }
    }
    let best: Try | null = null;
    for (const r of rough.sort((p, q) => q.score - p.score).slice(0, 4))
      for (const hw of steps(r.hw + 0.15, r.hw - 0.15, -0.05).filter((v) => v > 0))
        for (const y of steps(r.y - 0.15, r.y + 0.15, 0.05))
          for (const x of steps(r.x - 0.15, r.x + 0.15, 0.05)) {
            const t = { ...r, hw, x, y };
            t.score = score(outline(t), flat);
            // Of two as good, the wider: it leaves nothing of the stamp's edge behind.
            if (!best || t.score > best.score + 1e-9 || (t.score > best.score - 1e-9 && t.hw > best.hw + 1e-9)) best = t;
          }
    return best && best.score > RIM ? best : null;
  };
  const found = search(false) ?? search(true);
  if (!found) return false;
  const shape = outline(found);

  const ring = outlinePoints(shape, edge + Math.max(1, edge * 0.5)).flatMap((p) => {
    const c = at(p);
    return c ? [{ ...p, c }] : [];
  });
  if (!ring.length) return false;
  const notch = median(ring.map((r) => r.c));
  const same = ring.filter((r) => like(r.c, notch));
  const from = same.length * 2 >= ring.length ? same : ring;
  for (let y = Math.max(0, Math.floor(shape.cy - shape.hh - 2 * edge)); y <= Math.min(h - 1, Math.ceil(shape.cy + shape.hh + 2 * edge)); y++)
    for (let x = Math.max(0, Math.floor(shape.cx - shape.hw - 2 * edge)); x <= Math.min(w - 1, Math.ceil(shape.cx + shape.hw + 2 * edge)); x++) {
      if (!inOutline(shape, x + 0.5, y + 0.5, edge)) continue;
      let sum = 0;
      const c = [0, 0, 0];
      for (const r of from) {
        const near = 1 / ((x + 0.5 - r.x) ** 2 + (y + 0.5 - r.y) ** 2 + 0.25);
        sum += near;
        for (let k = 0; k < 3; k++) c[k]! += near * r.c[k]!;
      }
      const o = (y * w + x) * 4;
      for (let k = 0; k < 3; k++) pixels[o + k] = Math.round(c[k]! / sum);
    }
  return true;
}
