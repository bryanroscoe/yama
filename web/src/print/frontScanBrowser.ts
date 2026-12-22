// Browser helpers for flatbed front-sheet scans: decoding PNG/JPEG/WebP into grayscale bytes,
// reading file DPI metadata, rendering the upright verification overlay, and keeping an optional
// per-scanner straight-front baseline in localStorage. Nothing ever leaves the browser.
import {
  analyzeFrontScan,
  readImageDpi,
  type CornerId,
  type FrontScanBaseline,
  type FrontScanResult,
  type GrayScan,
  type ImageDpi,
  type PrintSettings,
} from "@yama/core/print";

/** Cap decoded scan edge so accidental 600–1200 dpi scans stay fast and within mobile Safari canvas limits. */
const MAX_SCAN_EDGE_PX = 3400;

export interface LoadedFrontScan {
  fileName: string;
  origWidth: number;
  origHeight: number;
  /** Downscale factor applied to the scan pixels (`scan.width / origWidth`, <= 1). */
  downscale: number;
  /** DPI parsed from the original file header (before downscaling), if present. */
  rawFileDpi: ImageDpi | null;
  scan: GrayScan;
  /** Decoded colour canvas at `scan.width × scan.height` for drawing the verification overlay. */
  previewCanvas: HTMLCanvasElement;
}

function decodeImageBlob(blob: Blob): Promise<{ width: number; height: number; draw: (ctx: CanvasRenderingContext2D, w: number, h: number) => void; close: () => void }> {
  if (typeof createImageBitmap === "function") {
    return createImageBitmap(blob).then((bmp) => ({
      width: bmp.width,
      height: bmp.height,
      draw: (ctx, w, h) => ctx.drawImage(bmp, 0, 0, w, h),
      close: () => bmp.close(),
    }));
  }
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      resolve({
        width: img.naturalWidth,
        height: img.naturalHeight,
        draw: (ctx, w, h) => ctx.drawImage(img, 0, 0, w, h),
        close: () => URL.revokeObjectURL(url),
      });
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Couldn't decode that image file. Try a PNG or JPEG scan."));
    };
    img.src = url;
  });
}

/** Loads a dropped flatbed scan file into a grayscale buffer + preview canvas and reads its DPI header. */
export async function loadFrontScanFile(file: File): Promise<LoadedFrontScan> {
  if (file.type === "application/pdf" || /\.pdf$/i.test(file.name)) {
    throw new Error("Scan or export as PNG or JPEG (200 dpi is fastest) — browsers can't read registration marks from a PDF directly.");
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  const rawFileDpi = readImageDpi(bytes);
  const decoded = await decodeImageBlob(file);
  try {
    const origWidth = decoded.width;
    const origHeight = decoded.height;
    if (origWidth < 200 || origHeight < 200) {
      throw new Error("That image is too small to read registration marks. Scan the full sheet at 200 dpi (PNG or JPEG).");
    }
    const maxEdge = Math.max(origWidth, origHeight);
    const downscale = maxEdge > MAX_SCAN_EDGE_PX ? MAX_SCAN_EDGE_PX / maxEdge : 1;
    const width = Math.max(1, Math.round(origWidth * downscale));
    const height = Math.max(1, Math.round(origHeight * downscale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) throw new Error("Couldn't read image pixels in this browser.");
    // Fill white first so PNGs with transparent margins don't turn black.
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, width, height);
    decoded.draw(ctx, width, height);
    const rgba = ctx.getImageData(0, 0, width, height).data;
    const gray = new Uint8Array(width * height);
    for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
      gray[i] = Math.round(0.299 * rgba[p]! + 0.587 * rgba[p + 1]! + 0.114 * rgba[p + 2]!);
    }
    return {
      fileName: file.name,
      origWidth,
      origHeight,
      downscale: width / origWidth,
      rawFileDpi,
      scan: { width, height, gray },
      previewCanvas: canvas,
    };
  } finally {
    decoded.close();
  }
}

/** Runs `analyzeFrontScan` on a loaded scan, resolving DPI on original dimensions before scaling to canvas pixels. */
export function runFrontScanAnalysis(
  loaded: LoadedFrontScan,
  settings: PrintSettings,
  opts: { manualDpi?: number | null; baseline?: FrontScanBaseline | null; flip180?: boolean; corner?: CornerId | null } = {},
): FrontScanResult | string {
  return analyzeFrontScan(loaded.scan, settings, {
    fileDpi: loaded.rawFileDpi,
    manualDpi: opts.manualDpi,
    origWidth: loaded.origWidth,
    origHeight: loaded.origHeight,
    baseline: opts.baseline,
    flip180: opts.flip180,
    corner: opts.corner,
  });
}

/** Draws the scanned sheet rotated upright (`result.rot90`) with green crosshairs on the detected marks. */
export function drawScanOverlay(target: HTMLCanvasElement, loaded: LoadedFrontScan, result: FrontScanResult): void {
  const src = loaded.previewCanvas;
  const rot = result.rot90;
  const outW = rot === 90 || rot === 270 ? src.height : src.width;
  const outH = rot === 90 || rot === 270 ? src.width : src.height;
  const maxThumb = 420;
  const s = Math.min(1, maxThumb / Math.max(outW, outH));
  const cw = Math.max(1, Math.round(outW * s));
  const ch = Math.max(1, Math.round(outH * s));
  target.width = cw;
  target.height = ch;
  const ctx = target.getContext("2d");
  if (!ctx) return;

  ctx.save();
  ctx.clearRect(0, 0, cw, ch);
  // Rotate source image clockwise by `rot` degrees to match upright layout orientation.
  if (rot === 90) {
    ctx.translate(cw, 0);
    ctx.rotate(Math.PI / 2);
  } else if (rot === 180) {
    ctx.translate(cw, ch);
    ctx.rotate(Math.PI);
  } else if (rot === 270) {
    ctx.translate(0, ch);
    ctx.rotate(-Math.PI / 2);
  }
  ctx.drawImage(src, 0, 0, src.width * s, src.height * s);

  // Draw paper rectangle (dashed cyan) in scan pixel space when the scan isn't the paper's size.
  if (result.oversizedScan || result.looseOrigin) {
    const r = result.paperRectPx;
    ctx.strokeStyle = "#38bdf8";
    ctx.lineWidth = 1.5;
    ctx.setLineDash([4, 3]);
    ctx.strokeRect(r.x * s, r.y * s, r.w * s, r.h * s);
    ctx.setLineDash([]);
  }

  // Draw crisp green crosshairs on each detected mark (in scan pixel coordinates, rotated with the image).
  for (const m of result.marks) {
    const x = m.scanPx.x * s;
    const y = m.scanPx.y * s;
    const arm = 10;
    ctx.strokeStyle = "#0b1220";
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.moveTo(x - arm, y);
    ctx.lineTo(x + arm, y);
    ctx.moveTo(x, y - arm);
    ctx.lineTo(x, y + arm);
    ctx.stroke();

    ctx.strokeStyle = "#22c55e";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(x - arm, y);
    ctx.lineTo(x + arm, y);
    ctx.moveTo(x, y - arm);
    ctx.lineTo(x, y + arm);
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(x, y, 5, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.restore();
}

const CORNER_KEY = "yama:print:scan-corner:v1";
const isCorner = (v: unknown): v is CornerId => v === "tl" || v === "tr" || v === "bl" || v === "br";

/** The scan corner sheets are pushed into: the scanner's, so one for the browser, not a profile's. */
export function loadScanCorner(): CornerId | null {
  try {
    const v = localStorage.getItem(CORNER_KEY);
    return isCorner(v) ? v : null;
  } catch {
    return null;
  }
}

export function saveScanCorner(corner: CornerId | null): void {
  try {
    if (corner) localStorage.setItem(CORNER_KEY, corner);
    else localStorage.removeItem(CORNER_KEY);
  } catch {
    // Private mode / quota exceeded: the choice lasts until the page closes.
  }
}

const BASELINE_PREFIX = "yama:print:front-baseline:v1:";

/** Storage key scoped to both profile (if any) and physical page/registration layout so mismatched baselines never apply. */
export function frontBaselineKey(s: PrintSettings, profileId: string | null): string {
  const inset = s.registration === "scm" ? (s.scmBorderless ? "b" : "n") : String(s.registrationInset);
  return `${BASELINE_PREFIX}${profileId ?? "none"}:${s.pageW}x${s.pageH}:${s.landscape ? "L" : "P"}:${s.registration}:${s.scmMarks}:${inset}`;
}

export function loadFrontBaseline(s: PrintSettings, profileId: string | null): FrontScanBaseline | null {
  try {
    const raw = localStorage.getItem(frontBaselineKey(s, profileId));
    if (!raw) return null;
    const o = JSON.parse(raw) as Partial<FrontScanBaseline> | null;
    if (!o || typeof o.turn !== "number" || typeof o.x !== "number" || typeof o.y !== "number" || typeof o.date !== "string") return null;
    if (!Number.isFinite(o.turn) || !Number.isFinite(o.x) || !Number.isFinite(o.y)) return null;
    const rot90 = o.rot90 === 0 || o.rot90 === 90 || o.rot90 === 180 || o.rot90 === 270 ? o.rot90 : undefined;
    return {
      turn: o.turn,
      x: o.x,
      y: o.y,
      date: o.date,
      dpi: typeof o.dpi === "number" && Number.isFinite(o.dpi) ? o.dpi : 200,
      ...(rot90 !== undefined ? { rot90 } : {}),
      ...(isCorner(o.corner) ? { corner: o.corner } : {}),
    };
  } catch {
    return null;
  }
}

export function saveFrontBaseline(s: PrintSettings, profileId: string | null, baseline: FrontScanBaseline): void {
  try {
    localStorage.setItem(frontBaselineKey(s, profileId), JSON.stringify(baseline));
  } catch {
    // Private mode / quota exceeded: ignore gracefully.
  }
}

export function clearFrontBaseline(s: PrintSettings, profileId: string | null): void {
  try {
    localStorage.removeItem(frontBaselineKey(s, profileId));
  } catch {
    // Ignore storage errors.
  }
}
