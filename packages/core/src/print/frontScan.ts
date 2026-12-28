// Front-sheet flatbed scan alignment (Bryan, 16 Dec 2026): when a front sheet feeds slightly
// crooked through the printer, scanning it face-down on a flatbed (e.g. Epson ET-8550 at 200 dpi)
// lets Yama find the Silhouette registration marks, measure how far the front shifted and turned
// on the paper, mirror that delta into back coordinates and compose it with the profile's normal
// back alignment to produce one-time back settings for that sheet alone.
//
// Everything here runs on plain grayscale bytes (`Uint8Array`) with no DOM dependency so core
// tests can verify synthetic rotated/shifted/noisy scans deterministically.
import { grid, registrationMarks, type Grid, type Rect } from "./layout";
import { activeRegistrationLength, SCM_BORDERLESS_INSET, SCM_INSET, SCM_SQUARE, scmFor } from "./silhouette";
import type { BackFit } from "./shared/backFit";
import type { PrintSettings } from "./types";

/** Fastest scan resolution with sub-0.05 mm mark accuracy on a flatbed (1 px = 0.127 mm). */
export const RECOMMENDED_SCAN_DPI = 200;

/** RMS residual above this (mm) suggests a misdetected mark, curved paper or heavy distortion. */
export const FRONT_SCAN_MISFIT = 0.35;

/** Scale error above this fraction (0.8%, ~2 mm over Letter) flags a scaled print or wrong DPI. */
export const FRONT_SCAN_SCALE_WARN = 0.008;

export interface Pt {
  x: number;
  y: number;
}

/** A scanned image's DPI from its file header. */
export interface ImageDpi {
  dpiX: number;
  dpiY: number;
  source: "png-phys" | "jpeg-exif" | "jpeg-jfif";
}

/** How a scan's resolution was determined. */
export type DpiSource = ImageDpi["source"] | "manual" | "paper-size" | "flatbed-width";

export interface ResolvedDpi {
  dpi: number;
  source: DpiSource;
}

/** A rigid pose of the front print on the sheet in layout coordinates (x right, y down, turn CW). */
export interface FrontPose {
  /** Clockwise rotation about the page centre, degrees. */
  turn: number;
  /** Shift of the page centre, mm right and down in layout coordinates. */
  x: number;
  y: number;
}

/** Saved baseline from scanning one straight front sheet on the same flatbed scanner. */
export interface FrontScanBaseline extends FrontPose {
  /** Date recorded, YYYY-MM-DD. */
  date: string;
  /** Scan DPI used when recording the baseline (informational). */
  dpi: number;
  /** Quarter-turn orientation of the baseline scan, to warn if a later scan is placed rotated differently on the glass. */
  rot90?: 0 | 90 | 180 | 270;
  /** The scan corner the sheet was set in when it was recorded, if one was given. */
  corner?: CornerId;
}

export type CornerId = "tl" | "tr" | "bl" | "br";
export type MarkId = "sq" | "tl" | "tr" | "bl" | "br";

export interface ExpectedMark {
  id: MarkId;
  kind: "square" | "L";
  corner: CornerId;
  /** Nominal reference point in layout coordinates (mm): square centre or L arm centerline intersection. */
  nominal: Pt;
}

export interface ExpectedFrontMarks {
  mode: 3 | 4;
  inset: number;
  length: number;
  marks: ExpectedMark[];
}

export interface DetectedMark {
  id: MarkId;
  kind: "square" | "L";
  corner: CornerId;
  /** Detected position in scan image pixels (for verification overlay). */
  scanPx: Pt;
  /** Detected position in layout coordinates (mm), after orienting the paper box. */
  layoutMm: Pt;
  /** Nominal position in layout coordinates (mm). */
  nominalMm: Pt;
  /** Residual distance from the rigid fit, mm. */
  missMm: number;
}

/** Grayscale image buffer (row-major, 0 = black, 255 = white). */
export interface GrayScan {
  width: number;
  height: number;
  gray: Uint8Array;
}

export interface FrontScanResult {
  /** Quarter-turn CW needed to rotate the scan into upright layout coordinates (0, 90, 180, 270). */
  rot90: 0 | 90 | 180 | 270;
  /** Resolution used, dots per inch. */
  dpi: number;
  dpiSource: DpiSource;
  /** Detected paper rectangle in scan image pixels (useful when scanning on a larger flatbed). */
  paperRectPx: Rect;
  /** Whether the scan was larger than the paper (e.g. A4 bed scanning Letter) and anchored to one edge. */
  oversizedScan: boolean;
  /**
   * The scan and the paper differ by a few tenths of a millimetre to 3 mm: enough to move the
   * reading, too little to tell which side of the sheet it is on.
   */
  looseOrigin: boolean;
  /** `looseOrigin` with no corner given: the pose may be off by half that difference, so don't apply it. */
  originUncertain: boolean;
  marks: DetectedMark[];
  /** Absolute front pose measured against the paper box, in layout coordinates. */
  frontPose: FrontPose;
  /** Extra crookedness relative to `baseline` (or equal to `frontPose` when no baseline is given). */
  delta: FrontPose;
  /** Whether a baseline was subtracted. */
  usedBaseline: boolean;
  /** RMS residual of the rigid fit across the detected marks, mm. */
  spread: number;
  /** Measured mark-to-mark scale ratio (1.000 = exact 100%). */
  scale: number;
  /** Extra back adjustment mirrored from `delta`, in back-page coordinates. */
  backDelta: BackFit;
  /** One-time back settings combining `settings` with `backDelta`, rounded and clamped to Yama's range. */
  next: BackFit;
  /** True when `next` hit Yama's ±3° or ±50 mm limits. */
  clamped: boolean;
}

const round = (v: number, step: number) => Number((Math.round(v / step) * step).toFixed(3)) + 0;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

const u16be = (b: Uint8Array, i: number) => (b[i]! << 8) | b[i + 1]!;
const u16le = (b: Uint8Array, i: number) => b[i]! | (b[i + 1]! << 8);
const u32be = (b: Uint8Array, i: number) => ((b[i]! << 24) | (b[i + 1]! << 16) | (b[i + 2]! << 8) | b[i + 3]!) >>> 0;
const u32le = (b: Uint8Array, i: number) => (b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16) | (b[i + 3]! << 24)) >>> 0;

function validDpiPair(x: number, y: number): boolean {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  if (x < 50 || x > 4800 || y < 50 || y > 4800) return false;
  return Math.abs(x - y) / Math.max(x, y) <= 0.025;
}

/** Reads physical DPI from PNG `pHYs` or JPEG EXIF / JFIF headers; null if absent or unusable. */
export function readImageDpi(bytes: Uint8Array): ImageDpi | null {
  // PNG: 8-byte signature followed by length/type/data/crc chunks.
  if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    let at = 8;
    while (at + 12 <= bytes.length) {
      const len = u32be(bytes, at);
      const type = String.fromCharCode(bytes[at + 4]!, bytes[at + 5]!, bytes[at + 6]!, bytes[at + 7]!);
      if (at + 12 + len > bytes.length) break;
      if (type === "pHYs" && len === 9) {
        const ppuX = u32be(bytes, at + 8);
        const ppuY = u32be(bytes, at + 12);
        const unit = bytes[at + 16]!;
        if (unit === 1) {
          const dpiX = ppuX * 0.0254;
          const dpiY = ppuY * 0.0254;
          if (validDpiPair(dpiX, dpiY)) return { dpiX, dpiY, source: "png-phys" };
        }
      }
      if (type === "IDAT" || type === "IEND") break;
      at += 12 + len;
    }
    return null;
  }

  // JPEG: scan APP0 (JFIF) and APP1 (EXIF) before SOS. Prefer EXIF over JFIF when both exist
  // because Epson Scan 2 and macOS Image Capture often leave JFIF at 72 while writing real DPI in EXIF.
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let jfif: ImageDpi | null = null;
    let exif: ImageDpi | null = null;
    let at = 2;
    while (at + 4 <= bytes.length) {
      if (bytes[at] !== 0xff) break;
      let marker = bytes[at + 1]!;
      while (marker === 0xff && at + 2 < bytes.length) {
        at++;
        marker = bytes[at + 1]!;
      }
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        at += 2;
        continue;
      }
      const len = u16be(bytes, at + 2);
      if (len < 2 || at + 2 + len > bytes.length) break;
      const start = at + 4;
      const bodyLen = len - 2;
      if (marker === 0xe0 && bodyLen >= 12 && bytes[start] === 0x4a && bytes[start + 1] === 0x46 && bytes[start + 2] === 0x49 && bytes[start + 3] === 0x46 && bytes[start + 4] === 0) {
        const units = bytes[start + 7]!;
        const xd = u16be(bytes, start + 8);
        const yd = u16be(bytes, start + 10);
        const factor = units === 1 ? 1 : units === 2 ? 2.54 : 0;
        if (factor && validDpiPair(xd * factor, yd * factor)) jfif = { dpiX: xd * factor, dpiY: yd * factor, source: "jpeg-jfif" };
      } else if (marker === 0xe1 && bodyLen >= 14 && String.fromCharCode(...bytes.subarray(start, start + 6)) === "Exif\0\0") {
        const parsed = parseExifDpi(bytes, start + 6, bodyLen - 6);
        if (parsed) exif = parsed;
      }
      at += 2 + len;
    }
    return exif ?? jfif;
  }
  return null;
}

function parseExifDpi(bytes: Uint8Array, tiff: number, len: number): ImageDpi | null {
  if (len < 8 || tiff + len > bytes.length) return null;
  const le = bytes[tiff] === 0x49 && bytes[tiff + 1] === 0x49;
  const be = bytes[tiff] === 0x4d && bytes[tiff + 1] === 0x4d;
  if (!le && !be) return null;
  const r16 = (off: number) => (le ? u16le(bytes, tiff + off) : u16be(bytes, tiff + off));
  const r32 = (off: number) => (le ? u32le(bytes, tiff + off) : u32be(bytes, tiff + off));
  if (r16(2) !== 42) return null;
  const ifd0 = r32(4);
  if (ifd0 + 2 > len) return null;
  const entries = r16(ifd0);
  let xRes: number | null = null;
  let yRes: number | null = null;
  let unit = 2; // EXIF default: inches
  for (let i = 0; i < entries; i++) {
    const e = ifd0 + 2 + i * 12;
    if (e + 12 > len) break;
    const tag = r16(e);
    const type = r16(e + 2);
    const count = r32(e + 4);
    if ((tag === 0x011a || tag === 0x011b) && type === 5 && count === 1) {
      const valOff = r32(e + 8);
      if (valOff + 8 <= len) {
        const num = r32(valOff);
        const den = r32(valOff + 4);
        if (den > 0) {
          if (tag === 0x011a) xRes = num / den;
          else yRes = num / den;
        }
      }
    } else if (tag === 0x0128 && type === 3 && count === 1) {
      unit = r16(e + 8);
    }
  }
  if (xRes == null || yRes == null) return null;
  const factor = unit === 2 ? 1 : unit === 3 ? 2.54 : 0;
  if (!factor) return null;
  const dpiX = xRes * factor;
  const dpiY = yRes * factor;
  return validDpiPair(dpiX, dpiY) ? { dpiX, dpiY, source: "jpeg-exif" } : null;
}

const STANDARD_DPIS = [100, 150, 200, 240, 300, 400, 600, 1200] as const;

/**
 * Determines the scan's DPI from (in order): a manual override, plausible file metadata, exact
 * paper-size match, or a standard flatbed DPI matching the paper's short edge (e.g. Letter scanned
 * on an A4 bed). Bogus metadata tags (such as a stale 72 dpi JFIF tag after EXIF was stripped) are
 * ignored when paper-size or flatbed-width matching gives a plausible fit.
 */
export function resolveScanDpi(imgW: number, imgH: number, s: PrintSettings, fileDpi?: ImageDpi | null, manualDpi?: number | null): ResolvedDpi | null {
  if (typeof manualDpi === "number" && Number.isFinite(manualDpi) && manualDpi >= 50 && manualDpi <= 4800) {
    return { dpi: manualDpi, source: "manual" };
  }
  const g = grid(s);
  const [shortMm, longMm] = g.problem ? [0, 0] : [Math.min(g.pageW, g.pageH), Math.max(g.pageW, g.pageH)];
  const [shortPx, longPx] = [Math.min(imgW, imgH), Math.max(imgW, imgH)];
  const plausibleForPaper = (dpi: number) => {
    if (g.problem) return true;
    const sMm = (shortPx * 25.4) / dpi;
    const lMm = (longPx * 25.4) / dpi;
    return sMm >= shortMm - 8 && lMm >= longMm - 8 && sMm <= shortMm + 120 && lMm <= longMm + 120;
  };
  if (fileDpi && validDpiPair(fileDpi.dpiX, fileDpi.dpiY)) {
    const dpi = (fileDpi.dpiX + fileDpi.dpiY) / 2;
    if (plausibleForPaper(dpi)) return { dpi, source: fileDpi.source };
  }
  if (g.problem) return null;
  const dpiS = (shortPx * 25.4) / shortMm;
  const dpiL = (longPx * 25.4) / longMm;
  if (validDpiPair(dpiS, dpiL)) {
    return { dpi: (dpiS + dpiL) / 2, source: "paper-size" };
  }
  // Full-bed scan (e.g. Letter on an A4 glass: short edge matches paper, long edge is longer).
  if (dpiS >= 72 && dpiS <= 2400 && (longPx / dpiS) * 25.4 > longMm && (longPx / dpiS) * 25.4 <= longMm + 50) {
    const snapped = STANDARD_DPIS.find((d) => Math.abs(dpiS - d) / d <= 0.015);
    if (snapped) return { dpi: snapped, source: "flatbed-width" };
  }
  // If file metadata was present but implausible and no fallback matched, return it so the caller can report a clear size/DPI mismatch.
  if (fileDpi && validDpiPair(fileDpi.dpiX, fileDpi.dpiY)) {
    return { dpi: (fileDpi.dpiX + fileDpi.dpiY) / 2, source: fileDpi.source };
  }
  return null;
}

/** Expected Silhouette registration mark reference points in layout coordinates (mm). */
export function expectedFrontMarks(s: PrintSettings, sheetGrid?: Grid): ExpectedFrontMarks | null {
  if (s.registration === "none") return null;
  const g = sheetGrid ?? grid(s);
  if (g.problem || !g.perPage) return null;
  if (s.registration === "scm" && !("layout" in scmFor(s))) return null;
  // Sanity-check that registrationMarks actually draws marks for this layout.
  if (!registrationMarks(g, s).marks.length) return null;
  const inset = s.registration === "scm" ? (s.scmBorderless ? SCM_BORDERLESS_INSET : SCM_INSET) : s.registrationInset;
  const length = activeRegistrationLength(s);
  const mode: 3 | 4 = s.registration === "scm" && s.scmMarks === 4 ? 4 : 3;
  const W = g.pageW;
  const H = g.pageH;
  if (mode === 4) {
    return {
      mode,
      inset,
      length,
      marks: [
        { id: "tl", kind: "L", corner: "tl", nominal: { x: inset, y: inset } },
        { id: "tr", kind: "L", corner: "tr", nominal: { x: W - inset, y: inset } },
        { id: "bl", kind: "L", corner: "bl", nominal: { x: inset, y: H - inset } },
        { id: "br", kind: "L", corner: "br", nominal: { x: W - inset, y: H - inset } },
      ],
    };
  }
  // 3-mark: solid 6×6 mm square top-left (drawn at [inset-0.5, inset+5.5], centre at inset+2.5),
  // L-brackets top-right and bottom-left with arm centerlines meeting at (W-inset, inset) and (inset, H-inset).
  return {
    mode,
    inset,
    length,
    marks: [
      { id: "sq", kind: "square", corner: "tl", nominal: { x: inset + SCM_SQUARE / 2, y: inset + SCM_SQUARE / 2 } },
      { id: "tr", kind: "L", corner: "tr", nominal: { x: W - inset, y: inset } },
      { id: "bl", kind: "L", corner: "bl", nominal: { x: inset, y: H - inset } },
    ],
  };
}

/** Exact 2D rigid fit (Kabsch / Procrustes) of measured front marks to nominal layout marks. */
export function fitFrontPose(nominal: Pt[], measured: Pt[], pageW: number, pageH: number): { pose: FrontPose; spread: number; scale: number; misses: number[] } {
  const n = nominal.length;
  const cx = pageW / 2;
  const cy = pageH / 2;
  let nx = 0;
  let ny = 0;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i++) {
    nx += nominal[i]!.x;
    ny += nominal[i]!.y;
    mx += measured[i]!.x;
    my += measured[i]!.y;
  }
  nx /= n;
  ny /= n;
  mx /= n;
  my /= n;

  let sCross = 0;
  let cDot = 0;
  let u2 = 0;
  let v2 = 0;
  for (let i = 0; i < n; i++) {
    const ux = nominal[i]!.x - nx;
    const uy = nominal[i]!.y - ny;
    const vx = measured[i]!.x - mx;
    const vy = measured[i]!.y - my;
    sCross += ux * vy - uy * vx;
    cDot += ux * vx + uy * vy;
    u2 += ux * ux + uy * uy;
    v2 += vx * vx + vy * vy;
  }
  const rad = Math.atan2(sCross, cDot);
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const scale = u2 > 1e-9 ? Math.sqrt(v2 / u2) : 1;

  // Center translation: measured = C + R(rad) * (nominal - C) + (tx, ty)
  const rnx = (nx - cx) * cos - (ny - cy) * sin;
  const rny = (nx - cx) * sin + (ny - cy) * cos;
  const tx = mx - (cx + rnx);
  const ty = my - (cy + rny);

  const misses: number[] = [];
  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    const dx = nominal[i]!.x - cx;
    const dy = nominal[i]!.y - cy;
    const px = cx + dx * cos - dy * sin + tx;
    const py = cy + dx * sin + dy * cos + ty;
    const err = Math.hypot(px - measured[i]!.x, py - measured[i]!.y);
    misses.push(err);
    sumSq += err * err;
  }
  const spread = Math.sqrt(sumSq / n);
  return { pose: { turn: (rad * 180) / Math.PI, x: tx, y: ty }, spread, scale, misses };
}

/** Relative crookedness of `measured` compared to a saved straight-front `baseline`. */
export function frontDeltaFromBaseline(measured: FrontPose, baseline?: Pick<FrontPose, "turn" | "x" | "y"> | null): FrontPose {
  if (!baseline) return { ...measured };
  // Direct subtraction cancels both fixed scanner glass-corner margin and normal printer front drift.
  return {
    turn: measured.turn - baseline.turn,
    x: measured.x - baseline.x,
    y: measured.y - baseline.y,
  };
}

/**
 * Mirrors a front-page extra error `delta` into back-page coordinates and composes it with the
 * profile's existing back alignment (`backRotate`, `backOffsetX`, `backOffsetY`).
 *
 * Flipping a sheet is a reflection: `mirrorColumns` mirrors X (`dx -> -dx, dy -> +dy`), otherwise
 * Y (`dx -> +dx, dy -> -dy`), and any reflection reverses rotation handedness (`turn -> -turn`).
 * The delta is measured on the printed paper, so it comes after the printer's own error, not
 * before it. Yama draws a back point `q` at `R(θ)(q + o)` about the page centre; the saved settings
 * cancel the printer, so the printer turns a drawn `p` into `R(-θ_0) p - o_0`. For the backs to
 * land where the front did, at `R(dθ_b) q + dt_b`:
 *   θ_new = θ_0 + dθ_b
 *   o_new = R(-dθ_b) · (o_0 + dt_b)
 * (exact for a straight baseline front; one turned 0.7° leaves a few hundredths of a mm).
 */
export function backSettingsForFrontDelta(
  s: Pick<PrintSettings, "backRotate" | "backOffsetX" | "backOffsetY">,
  g: Pick<Grid, "mirrorColumns">,
  delta: FrontPose,
): { backDelta: BackFit; next: BackFit; clamped: boolean } {
  const dTurn = -delta.turn;
  const dX = g.mirrorColumns ? -delta.x : delta.x;
  const dY = g.mirrorColumns ? delta.y : -delta.y;
  const nextTurn = s.backRotate + dTurn;
  const rad = (-dTurn * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const [oX, oY] = [s.backOffsetX + dX, s.backOffsetY + dY];
  const nextX = oX * cos - oY * sin;
  const nextY = oX * sin + oY * cos;
  const clamped = Math.abs(nextTurn) > 3 + 0.025 || Math.abs(nextX) > 50 + 0.05 || Math.abs(nextY) > 50 + 0.05;
  return {
    backDelta: { backRotate: dTurn, backOffsetX: dX, backOffsetY: dY },
    next: {
      backRotate: clamp(round(nextTurn, 0.05), -3, 3),
      backOffsetX: clamp(round(nextX, 0.1), -50, 50),
      backOffsetY: clamp(round(nextY, 0.1), -50, 50),
    },
    clamped,
  };
}

// ---------------------------------------------------------------------------
// Grayscale corner mark detection
// ---------------------------------------------------------------------------

interface CornerDef {
  id: CornerId;
  /** Inward direction from this corner (+1 or -1 along x and y). */
  inX: 1 | -1;
  inY: 1 | -1;
}

const CORNERS: CornerDef[] = [
  { id: "tl", inX: 1, inY: 1 },
  { id: "tr", inX: -1, inY: 1 },
  { id: "bl", inX: 1, inY: -1 },
  { id: "br", inX: -1, inY: -1 },
];

/** Maps a layout corner to the scan corner when the scan needs `rot90` CW to become upright layout. */
function layoutCornerToScanCorner(corner: CornerId, rot90: 0 | 90 | 180 | 270): CornerId {
  // rot90 = CW rotation applied to SCAN to get LAYOUT.
  // Inverse (LAYOUT -> SCAN): rotate layout by -rot90 CW (= +rot90 CCW).
  const ccw: Record<CornerId, CornerId> = { tl: "bl", bl: "br", br: "tr", tr: "tl" };
  let cur = corner;
  const steps = rot90 / 90;
  for (let i = 0; i < steps; i++) cur = ccw[cur];
  return cur;
}

/** Transforms a point `(px, py)` inside a paper box of size `(pw, ph)` into layout `(W, H)` mm. */
function paperMmToLayout(px: number, py: number, W: number, H: number, rot90: 0 | 90 | 180 | 270): Pt {
  if (rot90 === 0) return { x: px, y: py };
  if (rot90 === 90) return { x: W - py, y: px };
  if (rot90 === 180) return { x: W - px, y: H - py };
  return { x: py, y: H - px };
}

/** Bilinear sample of grayscale buffer in continuous pixel coordinates (pixel `i` centre is `i + 0.5`). */
function sampleGray(scan: GrayScan, cx: number, cy: number): number {
  const { width, height, gray } = scan;
  const x = Math.max(0, Math.min(width - 1.0001, cx - 0.5));
  const y = Math.max(0, Math.min(height - 1.0001, cy - 0.5));
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = x - x0;
  const fy = y - y0;
  const i00 = y0 * width + x0;
  const i10 = i00 + 1;
  const i01 = i00 + width;
  const i11 = i01 + 1;
  return (
    gray[i00]! * (1 - fx) * (1 - fy) +
    gray[i10]! * fx * (1 - fy) +
    gray[i01]! * (1 - fx) * fy +
    gray[i11]! * fx * fy
  );
}

/** Box-averaged grayscale downsample of a region `[x0, x0+w) × [y0, y0+h)` into a coarse grid at `stepPx`. */
interface CoarsePatch {
  x0: number;
  y0: number;
  stepPx: number;
  cols: number;
  rows: number;
  data: Float32Array;
}

function buildCoarsePatch(scan: GrayScan, x0: number, y0: number, wPx: number, hPx: number, stepPx: number): CoarsePatch {
  const cols = Math.max(4, Math.floor(wPx / stepPx));
  const rows = Math.max(4, Math.floor(hPx / stepPx));
  const data = new Float32Array(cols * rows);
  const { width, height, gray } = scan;
  for (let r = 0; r < rows; r++) {
    const sy0 = Math.max(0, Math.floor(y0 + r * stepPx));
    const sy1 = Math.min(height, Math.max(sy0 + 1, Math.ceil(y0 + (r + 1) * stepPx)));
    for (let c = 0; c < cols; c++) {
      const sx0 = Math.max(0, Math.floor(x0 + c * stepPx));
      const sx1 = Math.min(width, Math.max(sx0 + 1, Math.ceil(x0 + (c + 1) * stepPx)));
      let sum = 0;
      let cnt = 0;
      for (let py = sy0; py < sy1; py++) {
        const rowOff = py * width;
        for (let px = sx0; px < sx1; px++) {
          sum += gray[rowOff + px]!;
          cnt++;
        }
      }
      data[r * cols + c] = cnt ? sum / cnt : 255;
    }
  }
  return { x0, y0, stepPx, cols, rows, data };
}

function sampleCoarse(patch: CoarsePatch, c: number, r: number): number {
  const ci = Math.max(0, Math.min(patch.cols - 1, Math.round(c)));
  const ri = Math.max(0, Math.min(patch.rows - 1, Math.round(r)));
  return patch.data[ri * patch.cols + ci]!;
}

interface CoarseHit {
  score: number;
  /** Scan pixel coordinate of the candidate mark reference point. */
  px: Pt;
}

/**
 * Coarse matched-filter search for an isolated 6×6 mm solid black square in a corner patch.
 * Scores high only when the interior is uniformly dark AND surrounding in-bounds sides are bright,
 * rejecting solid black card corners and thin L-marks while still reaching borderless 3.5 mm marks.
 */
function findCoarseSquare(patch: CoarsePatch, stepMm: number): CoarseHit {
  // Interior 5×5 samples within ±2.0 mm of square centre (the square itself is ±3.0 mm).
  const innerOffsets: [number, number][] = [];
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
      innerOffsets.push([(dx * 1.0) / stepMm, (dy * 1.0) / stepMm]);
    }
  }
  // White halo at 4.0 mm from centre (1.0 mm outside the 6×6 mm square edge), grouped by side.
  const haloDist = 4.0 / stepMm;
  const along = [-2.0, 0, 2.0].map((v) => v / stepMm);
  // Keep the 6×6 mm interior inside the patch; allow an outer halo side to clip on shifted borderless sheets.
  const pad = Math.ceil(2.5 / stepMm) + 1;
  let bestScore = -1;
  let bestC = 0;
  let bestR = 0;

  for (let r = pad; r < patch.rows - pad; r++) {
    for (let c = pad; c < patch.cols - pad; c++) {
      // Quick reject: centre pixel must be reasonably dark.
      if (patch.data[r * patch.cols + c]! > 175) continue;
      let inSum = 0;
      let inMax = 0;
      for (const [dx, dy] of innerOffsets) {
        const v = sampleCoarse(patch, c + dx, r + dy);
        inSum += v;
        if (v > inMax) inMax = v;
      }
      const inMean = inSum / innerOffsets.length;
      if (inMean > 150) continue;

      const sides: number[] = [];
      const addSide = (inBounds: boolean, sample: (a: number) => number) => {
        if (!inBounds) return;
        let sum = 0;
        for (const a of along) sum += sample(a);
        sides.push(sum / along.length);
      };
      addSide(r - haloDist >= 0, (a) => sampleCoarse(patch, c + a, r - haloDist));
      addSide(r + haloDist <= patch.rows - 1, (a) => sampleCoarse(patch, c + a, r + haloDist));
      addSide(c - haloDist >= 0, (a) => sampleCoarse(patch, c - haloDist, r + a));
      addSide(c + haloDist <= patch.cols - 1, (a) => sampleCoarse(patch, c + haloDist, r + a));
      if (sides.length < 3) continue;
      sides.sort((a, b) => a - b);
      // 2nd-darkest side rejects solid black card corners (which have 2 dark interior sides) while
      // still finding the square if a card sits close to one side without corner clearing.
      const haloWhite = sides[1]!;
      // Blend mean and worst interior sample so a hollow/L shape can't masquerade as a filled square.
      const effDark = 0.65 * inMean + 0.35 * inMax;
      const score = (haloWhite - effDark) / 255;
      if (score > bestScore) {
        bestScore = score;
        bestC = c;
        bestR = r;
      }
    }
  }
  return {
    score: bestScore,
    px: { x: patch.x0 + (bestC + 0.5) * patch.stepPx, y: patch.y0 + (bestR + 0.5) * patch.stepPx },
  };
}

/**
 * Coarse matched-filter search for an inward-facing 1 mm L-bracket in a corner patch.
 * Takes a ±0.5 mm perpendicular minimum along each arm so sheets skewed up to ±7° still score high,
 * while requiring bright white paper on both flanks of each arm and inside the elbow. Outer halo
 * samples near the scan edge are skipped when out of bounds so borderless 3.5 mm marks still match.
 */
function findCoarseL(patch: CoarsePatch, stepMm: number, inX: 1 | -1, inY: 1 | -1, armLengthMm: number): CoarseHit {
  const L = Math.max(4.5, Math.min(armLengthMm, 10));
  const armSteps: number[] = [];
  for (let d = 0.5; d <= L - 0.5; d += 1.0) armSteps.push(d / stepMm);
  const haloSteps: number[] = [];
  for (let d = 2.0; d <= L - 0.5; d += 1.5) haloSteps.push(d / stepMm);
  const perpTol = Math.max(1, Math.round(0.55 / stepMm));
  const flank = 2.1 / stepMm;
  const elbow = 2.6 / stepMm;
  const outer = 2.1 / stepMm;
  const edgePad = Math.max(1, Math.floor(1.0 / stepMm));

  const minC = inX > 0 ? edgePad : Math.ceil(L / stepMm) + 1;
  const maxC = inX > 0 ? patch.cols - Math.ceil(L / stepMm) - 1 : patch.cols - edgePad;
  const minR = inY > 0 ? edgePad : Math.ceil(L / stepMm) + 1;
  const maxR = inY > 0 ? patch.rows - Math.ceil(L / stepMm) - 1 : patch.rows - edgePad;

  let bestScore = -1;
  let bestC = 0;
  let bestR = 0;

  for (let r = minR; r < maxR; r++) {
    for (let c = minC; c < maxC; c++) {
      if (patch.data[r * patch.cols + c]! > 185) continue;
      let hSum = 0;
      let vSum = 0;
      for (const d of armSteps) {
        let hMin = 255;
        let vMin = 255;
        for (let p = -perpTol; p <= perpTol; p++) {
          const hv = sampleCoarse(patch, c + inX * d, r + p);
          if (hv < hMin) hMin = hv;
          const vv = sampleCoarse(patch, c + p, r + inY * d);
          if (vv < vMin) vMin = vv;
        }
        hSum += hMin;
        vSum += vMin;
      }
      const hMean = hSum / armSteps.length;
      const vMean = vSum / armSteps.length;
      const armDark = Math.max(hMean, vMean); // Both arms must be dark (rejects single straight borders).
      if (armDark > 155) continue;

      const haloTerms: number[] = [];
      const hOutR = r - inY * flank;
      const vOutC = c - inX * flank;
      let hIn = 0;
      let vIn = 0;
      let hOut = 0;
      let vOut = 0;
      const hasHOut = hOutR >= 0 && hOutR <= patch.rows - 1;
      const hasVOut = vOutC >= 0 && vOutC <= patch.cols - 1;
      for (const d of haloSteps) {
        hIn += sampleCoarse(patch, c + inX * d, r + inY * flank);
        vIn += sampleCoarse(patch, c + inX * flank, r + inY * d);
        if (hasHOut) hOut += sampleCoarse(patch, c + inX * d, hOutR);
        if (hasVOut) vOut += sampleCoarse(patch, vOutC, r + inY * d);
      }
      const nH = haloSteps.length;
      haloTerms.push(hIn / nH, vIn / nH, sampleCoarse(patch, c + inX * elbow, r + inY * elbow));
      if (hasHOut) haloTerms.push(hOut / nH);
      if (hasVOut) haloTerms.push(vOut / nH);
      const outC = c - inX * outer;
      const outR = r - inY * outer;
      if (outC >= 0 && outC <= patch.cols - 1 && outR >= 0 && outR <= patch.rows - 1) {
        haloTerms.push(sampleCoarse(patch, outC, outR));
      }
      const minHalo = Math.min(...haloTerms);
      const score = (minHalo - armDark) / 255;
      if (score > bestScore) {
        bestScore = score;
        bestC = c;
        bestR = r;
      }
    }
  }
  return {
    score: bestScore,
    px: { x: patch.x0 + (bestC + 0.5) * patch.stepPx, y: patch.y0 + (bestR + 0.5) * patch.stepPx },
  };
}

function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1))));
  return sorted[idx]!;
}

/**
 * Refines the 6×6 mm solid square to sub-pixel precision using local adaptive thresholding and
 * connected-component intensity-weighted centroiding.
 */
function refineSquare(scan: GrayScan, approx: Pt, pxPerMm: number): Pt | null {
  const halfPx = Math.ceil(5.2 * pxPerMm);
  const x0 = Math.max(0, Math.floor(approx.x - halfPx));
  const y0 = Math.max(0, Math.floor(approx.y - halfPx));
  const x1 = Math.min(scan.width - 1, Math.ceil(approx.x + halfPx));
  const y1 = Math.min(scan.height - 1, Math.ceil(approx.y + halfPx));
  const w = x1 - x0 + 1;
  const h = y1 - y0 + 1;
  if (w < 8 || h < 8) return null;

  const vals: number[] = [];
  for (let y = y0; y <= y1; y++) {
    const off = y * scan.width;
    for (let x = x0; x <= x1; x++) vals.push(scan.gray[off + x]!);
  }
  const dark = percentile(vals, 0.08);
  const light = percentile(vals, 0.9);
  if (light - dark < 35) return null;
  const thr = dark + 0.5 * (light - dark);

  // Locate seed pixel nearest `approx` that is below threshold.
  const seedRadius = Math.ceil(2.5 * pxPerMm);
  let seedX = -1;
  let seedY = -1;
  let bestDist2 = Infinity;
  for (let y = Math.max(y0, Math.round(approx.y) - seedRadius); y <= Math.min(y1, Math.round(approx.y) + seedRadius); y++) {
    for (let x = Math.max(x0, Math.round(approx.x) - seedRadius); x <= Math.min(x1, Math.round(approx.x) + seedRadius); x++) {
      if (scan.gray[y * scan.width + x]! < thr) {
        const d2 = (x - approx.x) ** 2 + (y - approx.y) ** 2;
        if (d2 < bestDist2) {
          bestDist2 = d2;
          seedX = x;
          seedY = y;
        }
      }
    }
  }
  if (seedX < 0) return null;

  // BFS connected component inside the local window.
  const visited = new Uint8Array(w * h);
  const queueX = new Int32Array(w * h);
  const queueY = new Int32Array(w * h);
  let head = 0;
  let tail = 0;
  const push = (px: number, py: number) => {
    const li = (py - y0) * w + (px - x0);
    if (visited[li]) return;
    visited[li] = 1;
    queueX[tail] = px;
    queueY[tail] = py;
    tail++;
  };
  push(seedX, seedY);
  let minX = seedX;
  let maxX = seedX;
  let minY = seedY;
  let maxY = seedY;
  while (head < tail) {
    const px = queueX[head]!;
    const py = queueY[head]!;
    head++;
    if (px < minX) minX = px;
    if (px > maxX) maxX = px;
    if (py < minY) minY = py;
    if (py > maxY) maxY = py;
    if (px > x0 && scan.gray[py * scan.width + px - 1]! < thr) push(px - 1, py);
    if (px < x1 && scan.gray[py * scan.width + px + 1]! < thr) push(px + 1, py);
    if (py > y0 && scan.gray[(py - 1) * scan.width + px]! < thr) push(px, py - 1);
    if (py < y1 && scan.gray[(py + 1) * scan.width + px]! < thr) push(px, py + 1);
  }

  // Expected square is 6×6 mm (36 mm²); check area and bounding dimensions.
  const areaMm2 = tail / (pxPerMm * pxPerMm);
  const boxWMm = (maxX - minX + 1) / pxPerMm;
  const boxHMm = (maxY - minY + 1) / pxPerMm;
  if (areaMm2 < 16 || areaMm2 > 68 || boxWMm < 4.0 || boxWMm > 8.8 || boxHMm < 4.0 || boxHMm > 8.8) return null;

  // Intensity-weighted centroid over the component dilated by 1 px to capture antialias edges cleanly.
  let sumW = 0;
  let sumX = 0;
  let sumY = 0;
  const bx0 = Math.max(x0, minX - 1);
  const bx1 = Math.min(x1, maxX + 1);
  const by0 = Math.max(y0, minY - 1);
  const by1 = Math.min(y1, maxY + 1);
  for (let y = by0; y <= by1; y++) {
    for (let x = bx0; x <= bx1; x++) {
      // Include only pixels belonging to or immediately adjacent to the connected square.
      let near = false;
      for (let dy = -1; dy <= 1 && !near; dy++) {
        const ny = y + dy;
        if (ny < y0 || ny > y1) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if (nx >= x0 && nx <= x1 && visited[(ny - y0) * w + (nx - x0)]) {
            near = true;
            break;
          }
        }
      }
      if (!near) continue;
      const wgt = Math.max(0, light - scan.gray[y * scan.width + x]!);
      if (wgt <= 0) continue;
      sumW += wgt;
      sumX += wgt * (x + 0.5);
      sumY += wgt * (y + 0.5);
    }
  }
  return sumW > 0 ? { x: sumX / sumW, y: sumY / sumW } : null;
}

/** Robust linear fit `dep = m * indep + b` with one outlier-rejection pass. */
function fitLineRobust(pts: [number, number][], maxResidualPx: number): { m: number; b: number } | null {
  const fit = (list: [number, number][]) => {
    const n = list.length;
    if (n < 3) return null;
    let sx = 0;
    let sy = 0;
    for (const [x, y] of list) {
      sx += x;
      sy += y;
    }
    const mx = sx / n;
    const my = sy / n;
    let sxx = 0;
    let sxy = 0;
    for (const [x, y] of list) {
      sxx += (x - mx) ** 2;
      sxy += (x - mx) * (y - my);
    }
    if (sxx < 1e-6) return null;
    const m = sxy / sxx;
    return { m, b: my - m * mx };
  };
  const first = fit(pts);
  if (!first) return null;
  const kept = pts.filter(([x, y]) => Math.abs(y - (first.m * x + first.b)) <= maxResidualPx);
  return kept.length >= 3 ? fit(kept) : first;
}

/**
 * Refines an L-mark's centerline corner to sub-pixel precision by tracking the 1 mm horizontal and
 * vertical arms away from the corner, fitting each arm's centerline, and intersecting the two lines.
 */
function refineLMark(scan: GrayScan, approx: Pt, pxPerMm: number, inX: 1 | -1, inY: 1 | -1, armLengthMm: number): Pt | null {
  const L = Math.max(4.5, Math.min(armLengthMm, 13));
  // Estimate local ink/paper contrast in a tight box around both arms.
  const vals: number[] = [];
  const sampleBand = (horizontal: boolean) => {
    for (let d = 1.5; d <= L - 0.5; d += 0.5) {
      for (let p = -2.2; p <= 2.2; p += 0.5) {
        const x = approx.x + (horizontal ? inX * d : p) * pxPerMm;
        const y = approx.y + (horizontal ? p : inY * d) * pxPerMm;
        if (x >= 0 && x < scan.width - 1 && y >= 0 && y < scan.height - 1) vals.push(sampleGray(scan, x, y));
      }
    }
  };
  sampleBand(true);
  sampleBand(false);
  if (vals.length < 20) return null;
  const dark = percentile(vals, 0.06);
  const light = percentile(vals, 0.9);
  if (light - dark < 35) return null;
  const thr = dark + 0.5 * (light - dark);

  const traceArm = (horizontal: boolean): [number, number][] => {
    const pts: [number, number][] = [];
    const startMm = 2.0;
    const endMm = Math.max(startMm + 1.5, L - 0.8);
    const stepMm = Math.max(0.25, 1 / pxPerMm);
    let trackPerp = horizontal ? approx.y : approx.x;
    const minStrokePx = Math.max(1, 0.4 * pxPerMm);
    const maxStrokePx = Math.max(4, 2.3 * pxPerMm);

    for (let d = startMm; d <= endMm; d += stepMm) {
      const along = (horizontal ? approx.x + inX * d * pxPerMm : approx.y + inY * d * pxPerMm);
      const searchHalf = (pts.length === 0 ? 2.6 : 1.4) * pxPerMm;
      const p0 = Math.max(0, Math.floor(trackPerp - searchHalf));
      const p1 = Math.min((horizontal ? scan.height : scan.width) - 1, Math.ceil(trackPerp + searchHalf));
      if (along < 0 || along >= (horizontal ? scan.width : scan.height) - 1) continue;

      // Find contiguous dark runs along the perpendicular slice; pick the valid ~1 mm run closest to `trackPerp`.
      let bestCenter: number | null = null;
      let bestDist = Infinity;
      let p = p0;
      while (p <= p1) {
        const v = horizontal ? sampleGray(scan, along, p + 0.5) : sampleGray(scan, p + 0.5, along);
        if (v >= thr) {
          p++;
          continue;
        }
        const runStart = p;
        while (p <= p1 && (horizontal ? sampleGray(scan, along, p + 0.5) : sampleGray(scan, p + 0.5, along)) < thr) p++;
        const runEnd = p - 1;
        const runLen = runEnd - runStart + 1;
        if (runLen < minStrokePx || runLen > maxStrokePx) continue;
        // Weighted centre over the run + 1 px antialias margin, in continuous pixel coordinates.
        let sw = 0;
        let sp = 0;
        for (let k = Math.max(p0, runStart - 1); k <= Math.min(p1, runEnd + 1); k++) {
          const kv = horizontal ? sampleGray(scan, along, k + 0.5) : sampleGray(scan, k + 0.5, along);
          const w = Math.max(0, light - kv);
          sw += w;
          sp += w * (k + 0.5);
        }
        if (sw <= 0) continue;
        const centre = sp / sw;
        const dist = Math.abs(centre - trackPerp);
        if (dist < bestDist) {
          bestDist = dist;
          bestCenter = centre;
        }
      }
      if (bestCenter !== null) {
        pts.push([along, bestCenter]);
        trackPerp = bestCenter;
      }
    }
    return pts;
  };

  const hPts = traceArm(true); // [x, y]
  const vPts = traceArm(false); // [y, x]
  if (hPts.length < 5 || vPts.length < 5) return null;

  const hLine = fitLineRobust(hPts, Math.max(1.5, 0.35 * pxPerMm)); // y = mH * x + bH
  const vLine = fitLineRobust(vPts, Math.max(1.5, 0.35 * pxPerMm)); // x = mV * y + bV
  if (!hLine || !vLine) return null;

  // Arms must be nearly perpendicular (small-angle: mH ≈ -mV for a rigid rotation).
  const angleDiffDeg = (Math.abs(Math.atan(hLine.m) + Math.atan(vLine.m)) * 180) / Math.PI;
  if (angleDiffDeg > 4.5) return null;

  const denom = 1 - hLine.m * vLine.m;
  if (Math.abs(denom) < 0.5) return null;
  const y = (hLine.m * vLine.b + hLine.b) / denom;
  const x = vLine.m * y + vLine.b;
  if (Math.hypot(x - approx.x, y - approx.y) > 4.0 * pxPerMm) return null;
  return { x, y };
}

/** A scan this much bigger than the paper shows which edge the sheet is against by its marks alone, mm. */
const OVERSIZED_MM = 3;
/** A scan within this of the paper's size is the paper's, whichever edge it was against, mm. */
const LOOSE_ORIGIN_MM = 0.3;

/**
 * Analyzes a flatbed scan of a printed front sheet: finds all Silhouette registration marks,
 * fits the front sheet's pose, optionally subtracts a saved straight-front baseline, and computes
 * one-time back settings (`backRotate`, `backOffsetX`, `backOffsetY`) to match that crooked front.
 *
 * Returns a human-readable error string if the marks can't be found cleanly.
 */
export function analyzeFrontScan(
  scan: GrayScan,
  s: PrintSettings,
  opts: {
    fileDpi?: ImageDpi | null;
    manualDpi?: number | null;
    /** Original image dimensions before any caller downscaling, so DPI inference and errors use original pixels. */
    origWidth?: number;
    origHeight?: number;
    baseline?: Pick<FrontPose, "turn" | "x" | "y"> | null;
    flip180?: boolean;
    /** The corner of the scan image the sheet was pushed into; its two edges there are the paper's. */
    corner?: CornerId | null;
  } = {},
): FrontScanResult | string {
  const g = grid(s);
  if (g.problem) return g.problem;
  const expected = expectedFrontMarks(s, g);
  if (!expected) return "Front scan alignment needs Silhouette registration marks turned on (Cutter tab).";

  const origW = opts.origWidth && opts.origWidth > 0 ? opts.origWidth : scan.width;
  const origH = opts.origHeight && opts.origHeight > 0 ? opts.origHeight : scan.height;
  const resolved = resolveScanDpi(origW, origH, s, opts.fileDpi, opts.manualDpi);
  if (!resolved) {
    return "Couldn't tell the scan's resolution (DPI) from the file. Enter the scan DPI you used (200 dpi is recommended) or scan at your paper's exact size.";
  }
  const { dpi, source: dpiSource } = resolved;
  // Scale DPI proportionally to `scan` pixels when the caller downscaled a high-DPI image.
  const downscale = scan.width / origW;
  const effDpi = dpi * downscale;
  const pxPerMm = effDpi / 25.4;
  const mmPerPx = 25.4 / effDpi;
  const scanW = scan.width * mmPerPx;
  const scanH = scan.height * mmPerPx;
  const [shortMm, longMm] = [Math.min(g.pageW, g.pageH), Math.max(g.pageW, g.pageH)];
  const [shortScan, longScan] = [Math.min(scanW, scanH), Math.max(scanW, scanH)];
  if (shortScan < shortMm - 8 || longScan < longMm - 8) {
    return `The scan looks smaller than the paper (${Math.round(scanW)} × ${Math.round(scanH)} mm at ${Math.round(dpi)} dpi vs ${Math.round(g.pageW)} × ${Math.round(g.pageH)} mm): check the scan DPI or scan the full sheet.`;
  }
  if (shortScan > shortMm + 120 || longScan > longMm + 120) {
    return `The scan looks much larger than the paper (${Math.round(scanW)} × ${Math.round(scanH)} mm at ${Math.round(dpi)} dpi vs ${Math.round(g.pageW)} × ${Math.round(g.pageH)} mm): enter the actual scan DPI you used (e.g. 200 or 300 dpi).`;
  }

  // Extra margin along each scan axis if scanned on a larger flatbed (e.g. Letter on an A4 bed).
  const isScanLandscape = scanW >= scanH;
  const paperAlongScanX = isScanLandscape ? longMm : shortMm;
  const paperAlongScanY = isScanLandscape ? shortMm : longMm;
  const extraX = Math.max(0, Math.min(55, scanW - paperAlongScanX));
  const extraY = Math.max(0, Math.min(55, scanH - paperAlongScanY));

  const searchXMm = Math.min(scanW / 2 - 2, expected.inset + expected.length + 14 + extraX);
  const searchYMm = Math.min(scanH / 2 - 2, expected.inset + expected.length + 14 + extraY);
  const searchXPx = Math.max(20, Math.round(searchXMm * pxPerMm));
  const searchYPx = Math.max(20, Math.round(searchYMm * pxPerMm));

  // Coarse grid at ~0.5 mm/cell (~50 dpi): fast and noise-resistant.
  const stepPx = Math.max(1, Math.round(0.5 * pxPerMm));
  const stepMm = stepPx * mmPerPx;
  const patchCols = Math.max(4, Math.floor(searchXPx / stepPx));
  const patchRows = Math.max(4, Math.floor(searchYPx / stepPx));
  const patchWPx = patchCols * stepPx;
  const patchHPx = patchRows * stepPx;

  const coarseSq = {} as Record<CornerId, CoarseHit>;
  const coarseL = {} as Record<CornerId, CoarseHit>;
  for (const c of CORNERS) {
    // Align far-edge patches flush to the scan border so borderless 3.5 mm marks never get truncated.
    const x0 = c.inX > 0 ? 0 : Math.max(0, scan.width - patchWPx);
    const y0 = c.inY > 0 ? 0 : Math.max(0, scan.height - patchHPx);
    const patch = buildCoarsePatch(scan, x0, y0, patchWPx, patchHPx, stepPx);
    coarseSq[c.id] = findCoarseSquare(patch, stepMm);
    coarseL[c.id] = findCoarseL(patch, stepMm, c.inX, c.inY, expected.length);
  }

  // Pick the sheet's quarter-turn orientation (0, 90, 180, 270 CW to bring scan to layout).
  const isLayoutLandscape = g.pageW >= g.pageH;
  const aspectCandidates: (0 | 90 | 180 | 270)[] =
    Math.abs(g.pageW - g.pageH) < 5
      ? [0, 90, 180, 270]
      : isScanLandscape === isLayoutLandscape
        ? [0, 180]
        : [90, 270];

  let rot90: 0 | 90 | 180 | 270;
  if (expected.mode === 3) {
    let bestRot: 0 | 90 | 180 | 270 = aspectCandidates[0]!;
    let bestScore = -Infinity;
    for (const cand of aspectCandidates) {
      const sqC = layoutCornerToScanCorner("tl", cand);
      const trC = layoutCornerToScanCorner("tr", cand);
      const blC = layoutCornerToScanCorner("bl", cand);
      const brC = layoutCornerToScanCorner("br", cand);
      const score = coarseSq[sqC].score + coarseL[trC].score + coarseL[blC].score - 0.25 * Math.max(0, coarseSq[brC].score);
      if (score > bestScore) {
        bestScore = score;
        bestRot = cand;
      }
    }
    rot90 = bestRot;
  } else {
    rot90 = opts.flip180 ? (((aspectCandidates[0]! + 180) % 360) as 0 | 90 | 180 | 270) : aspectCandidates[0]!;
  }

  // Refine every expected mark at full scan resolution.
  const refined: { exp: ExpectedMark; scanPx: Pt }[] = [];
  for (const exp of expected.marks) {
    const sc = layoutCornerToScanCorner(exp.corner, rot90);
    const def = CORNERS.find((x) => x.id === sc)!;
    const hit = exp.kind === "square" ? coarseSq[sc] : coarseL[sc];
    if (hit.score < 0.18) {
      return `Couldn't find all ${expected.mode} Silhouette registration marks cleanly (missed the ${exp.kind === "square" ? "solid square" : "corner L"} mark). Scan the full front sheet at 200–300 dpi (PNG or JPEG) with the paper flat against the scanner corner.`;
    }
    const fine = exp.kind === "square" ? refineSquare(scan, hit.px, pxPerMm) : refineLMark(scan, hit.px, pxPerMm, def.inX, def.inY, expected.length);
    if (!fine) {
      return `Found a mark candidate near the ${sc.toUpperCase()} corner, but couldn't lock onto its edges cleanly. Make sure the scan is flat, clear, and at 200–300 dpi.`;
    }
    refined.push({ exp, scanPx: fine });
  }

  // Anchor the physical paper rectangle `(paperWScan × paperHScan)` inside the scan.
  const paperWScan = rot90 === 0 || rot90 === 180 ? g.pageW : g.pageH;
  const paperHScan = rot90 === 0 || rot90 === 180 ? g.pageH : g.pageW;
  const markXsMm = refined.map((r) => r.scanPx.x * mmPerPx);
  const markYsMm = refined.map((r) => r.scanPx.y * mmPerPx);
  const minMX = Math.min(...markXsMm);
  const maxMX = Math.max(...markXsMm);
  const minMY = Math.min(...markYsMm);
  const maxMY = Math.max(...markYsMm);

  const [spareX, spareY] = [scanW - paperWScan, scanH - paperHScan];
  const oversizedX = spareX > OVERSIZED_MM;
  const oversizedY = spareY > OVERSIZED_MM;
  const isLoose = (spare: number) => Math.abs(spare) > LOOSE_ORIGIN_MM && spare <= OVERSIZED_MM;
  const looseOrigin = isLoose(spareX) || isLoose(spareY);
  const corner = CORNERS.find((c) => c.id === opts.corner);
  const originAlong = (spare: number, inward: 1 | -1 | undefined, marksNearStart: boolean) => {
    if (spare > OVERSIZED_MM) return marksNearStart ? 0 : spare;
    if (inward) return inward > 0 ? 0 : spare;
    return spare / 2;
  };
  const oxMm = originAlong(spareX, corner?.inX, minMX <= scanW - maxMX);
  const oyMm = originAlong(spareY, corner?.inY, minMY <= scanH - maxMY);

  // Map refined mark positions from scan pixels -> layout mm, then fit rigid front pose.
  const layoutPts = refined.map((r) => paperMmToLayout(r.scanPx.x * mmPerPx - oxMm, r.scanPx.y * mmPerPx - oyMm, g.pageW, g.pageH, rot90));
  const nominalPts = refined.map((r) => r.exp.nominal);
  const fit = fitFrontPose(nominalPts, layoutPts, g.pageW, g.pageH);

  const marks: DetectedMark[] = refined.map((r, i) => ({
    id: r.exp.id,
    kind: r.exp.kind,
    corner: r.exp.corner,
    scanPx: r.scanPx,
    layoutMm: layoutPts[i]!,
    nominalMm: r.exp.nominal,
    missMm: fit.misses[i]!,
  }));

  const delta = frontDeltaFromBaseline(fit.pose, opts.baseline);
  const { backDelta, next, clamped } = backSettingsForFrontDelta(s, g, delta);

  return {
    rot90,
    dpi,
    dpiSource,
    paperRectPx: { x: oxMm * pxPerMm, y: oyMm * pxPerMm, w: paperWScan * pxPerMm, h: paperHScan * pxPerMm },
    oversizedScan: oversizedX || oversizedY,
    looseOrigin,
    originUncertain: looseOrigin && !corner,
    marks,
    frontPose: fit.pose,
    delta,
    usedBaseline: !!opts.baseline,
    spread: fit.spread,
    scale: fit.scale,
    backDelta,
    next,
    clamped,
  };
}
