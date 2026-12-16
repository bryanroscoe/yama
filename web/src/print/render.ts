// Making the files in the browser: each picture fetched once, made ready for the page (a holo
// stamp painted out if asked, brought up to the PDF's resolution, its colour adjusted, its bleed
// cut or grown to what the sheet asks for), then the PDF, the ZIP of card pictures, or the
// cutting template. Nothing goes to Yama's server.
import {
  bleedMm,
  calibrationPages,
  changesColour,
  cutRadius,
  cutTemplateDxf,
  cutTemplateStudio3,
  cutTemplateSvg,
  cutTestPages,
  cutTrims,
  detectBleedPx,
  grid,
  imageKey,
  imagesNeeded,
  jpegInfo,
  paginate,
  sheetPages,
  sheetTrims,
  sorted,
  studio3CornerRadius,
  studio3MarkLength,
  upscaleFor,
  writePdf,
  zipStore,
  type Extent,
  type ImageRef,
  type JpegInfo,
  type PrintMode,
  type PrintProject,
  type PrintSettings,
  type Upscale,
} from "@yama/core/print";
import { getCustomCard } from "./customApi";
import { renderCustomCardCanvas } from "./customRender";
import { getUpload, mpcFull, scryfallImage, yamaImage } from "./images";
import { processPicture, stopWorker } from "./upscaler";

/** A picture ready for the PDF: a JPEG, what its header says, and how far it reaches past the cut. */
export interface Ready {
  key: string;
  info: JpegInfo;
  data: Blob;
  extent: Extent;
  /** What was done to it. */
  upscaled: Upscale;
  covered: boolean;
  engine: "webgpu" | "wasm" | null;
}

export interface Progress {
  done: number;
  total: number;
  /** What's happening, in a few words. */
  label: string;
}

/** What a print did to its pictures, for the dialog and the print log. */
export interface Report {
  upscaled: Partial<Record<Upscale, number>>;
  covered: number;
  engine: "webgpu" | "wasm" | null;
}

/** Pictures fetched at once. MPC Autofill's service answers each in a second or two. */
const AT_ONCE = 4;
/**
 * JPEG quality for pictures Yama has to redraw (bleed added, upscaled, a PNG, a huge upload): 100
 * by default, as Silhouette Card Maker saves (Bryan, 7 Dec 2026, on a test sheet: "make sure
 * it's at 100 now not 95"), or 92 for a much smaller file.
 */
export const jpegQuality = (s: Pick<PrintSettings, "pictureQuality">) => (s.pictureQuality === "smaller" ? 0.92 : 1);
/** The card every MPC Autofill image shows (mm): a Magic card, whatever the sheet's card is. */
const MAGIC = { w: 63, h: 88 };
/** More bleed than this is a picture of another shape, not bleed. */
const MAX_BLEED_MM = 4.5;

async function fetchBytes(ref: ImageRef, dpi: number, signal?: AbortSignal): Promise<Blob> {
  if (ref.src === "upload") {
    const blob = await getUpload(ref.key);
    if (!blob) throw new Error(`An uploaded picture${ref.name ? ` (${ref.name})` : ""} isn't in this browser. Upload it again here, or pick another picture.`);
    return blob;
  }
  if (ref.src === "custom") {
    throw new Error("Custom cards render directly via prepareCustom.");
  }
  const url = ref.src === "mpc" ? mpcFull(ref.id, dpi) : ref.src === "yama" ? yamaImage(ref.id, "print") : scryfallImage(ref.id, ref.face ?? "front", "png");
  let last: unknown = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, { credentials: "omit", signal });
      if (res.ok) return await res.blob();
      last = new Error(`${ref.src === "mpc" ? "MPC Autofill" : ref.src === "yama" ? "Yama" : "Scryfall"} answered ${res.status} for a picture.`);
      if (res.status < 500 && res.status !== 429) break;
    } catch (e) {
      if (signal?.aborted) throw e;
      last = e;
    }
    await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
  }
  throw last instanceof Error ? last : new Error("A picture didn't load.");
}

function canvasOf(w: number, h: number): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
}

/** Give a canvas's memory back at once (Safari holds it until the page goes otherwise). */
const release = (c: HTMLCanvasElement) => {
  c.width = 0;
  c.height = 0;
};

function toJpeg(c: HTMLCanvasElement, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) =>
    c.toBlob((b) => (b ? resolve(b) : reject(new Error("The browser couldn't make a picture: it may be out of memory. Try fewer sheets at once, a lower resolution, or smaller files (Layout, Pictures)."))), "image/jpeg", quality),
  );
}

/** The colour just inside a picture's edge, to fill a card photographed without bleed (its rounded corners too). */
function edgeColor(img: ImageBitmap): string {
  const c = canvasOf(64, 64);
  const ctx = c.getContext("2d", { willReadFrequently: true })!;
  ctx.drawImage(img, 0, 0, 64, 64);
  const px = ctx.getImageData(0, 0, 64, 64).data;
  release(c);
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  // A ring one pixel in from the edge (the border, not the frame inside it), away from the corners.
  for (let i = 12; i < 52; i++) {
    for (const [x, y] of [[i, 1], [i, 62], [1, i], [62, i]] as const) {
      const at = (y * 64 + x) * 4;
      if (px[at + 3]! < 200) continue;
      r += px[at]!;
      g += px[at + 1]!;
      b += px[at + 2]!;
      n++;
    }
  }
  return n ? `rgb(${Math.round(r / n)} ${Math.round(g / n)} ${Math.round(b / n)})` : "#000";
}

/** The card a picture shows and the bleed it already has, in its own pixels. */
function ownCard(img: { width: number; height: number }, source: ImageRef["src"], s: PrintSettings) {
  // Scryfall's and Yama's own are the card exactly; MPC Autofill's are Magic cards with about 3 mm; an upload is the sheet's card, bleed from its shape.
  const card = source === "mpc" ? MAGIC : { w: s.cardW, h: s.cardH };
  let b = source === "scryfall" || source === "yama" ? 0 : detectBleedPx(img.width, img.height, card.w, card.h);
  if (b && (b * card.w) / (img.width - 2 * b) > MAX_BLEED_MM) b = 0;
  const srcW = img.width - 2 * b;
  const srcH = img.height - 2 * b;
  return { card, b, srcW, srcH, dpi: Math.min(srcW / card.w, srcH / card.h) * 25.4 };
}

export interface RedrawOptions {
  source: ImageRef["src"];
  /** Paint out a holo stamp if the picture has one. */
  cover?: boolean;
  signal?: AbortSignal;
  onProgress?: (label: string) => void;
}

/** The most pixels a picture is brought up to (a 1200 dpi Magic card with 3 mm of bleed is about 14.5 million). */
const MAX_PIXELS = 24e6;
/**
 * The largest picture the AI upscales: it makes one four times the size before it's brought down
 * (48 million pixels, 192 MB, past which a phone's tab runs out of memory), and a picture that
 * big upscales well by Lanczos. A 500 dpi Magic card is about 2.5 million.
 */
export const AI_MAX_PIXELS = 3e6;

/**
 * The part of an upload of another shape (a wide photo) that can land on the card and the bleed
 * asked for, centred; null for one shaped like the card with up to MAX_BLEED_MM of bleed (within
 * 1%), which is the card as it is: ownCard finds its bleed.
 */
export function uploadCrop(img: { width: number; height: number }, s: Pick<PrintSettings, "cardW" | "cardH">, bleed: number): { x: number; y: number; w: number; h: number } | null {
  const shaped = (b: number) => (s.cardW + 2 * b) / (s.cardH + 2 * b);
  const [lo, hi] = [shaped(0), shaped(MAX_BLEED_MM)].sort((a, b) => a - b) as [number, number];
  const have = img.width / img.height;
  if (have >= lo * 0.99 && have <= hi * 1.01) return null;
  const want = shaped(Math.min(bleed, MAX_BLEED_MM));
  const w = have > want ? Math.round(img.height * want) : img.width;
  const h = have > want ? img.height : Math.round(img.width / want);
  return { x: Math.round((img.width - w) / 2), y: Math.round((img.height - h) / 2), w, h };
}

/** How a picture is brought up: the project's way, but Lanczos for one too big for the AI. */
export function upscaleMethod(dpi: number, pixels: number, s: Pick<PrintSettings, "dpi" | "upscale">): Upscale {
  const asked = upscaleFor(dpi, s);
  return asked === "ai" && pixels > AI_MAX_PIXELS ? "lanczos" : asked;
}

/**
 * Draw a picture with exactly `bleed` mm around its card: the picture's own bleed where it has
 * some, the rest made by stretching its edge pixels outward, mirroring them, or black. A picture
 * below the PDF's resolution is brought up to it the project's way (upscale.worker.ts); one above
 * is brought down. A picture of another shape is cropped, centred, to fill the card.
 */
export async function redraw(blob: Blob, s: PrintSettings, bleed: number, opts: RedrawOptions): Promise<Omit<Ready, "key">> {
  // The browser turns a photo the way its EXIF says.
  let img = await createImageBitmap(blob);
  // A picture of another shape (a wide photo) is cropped first to what can land on the card and
  // its bleed, so the rest isn't upscaled only to be thrown away. One shaped like the card with
  // up to MAX_BLEED_MM of bleed is the card as it is (ownCard finds its bleed), never cropped.
  const crop = opts.source === "upload" ? uploadCrop(img, s, bleed) : null;
  if (crop) {
    const cropped = await createImageBitmap(img, crop.x, crop.y, crop.w, crop.h);
    img.close();
    img = cropped;
  }
  try {
    const own = ownCard(img, opts.source, s);
    const fill = s.bleedFill === "black" ? "#000" : edgeColor(img);
    const upscaled = upscaleMethod(own.dpi, img.width * img.height, s);
    const colour = changesColour(s) ? { brightness: s.brightness, contrast: s.contrast, saturation: s.saturation, gamma: s.gamma } : null;
    let covered = false;
    let engine: Ready["engine"] = null;
    if (upscaled !== "none" || colour || opts.cover) {
      // The picture's pixels on its edge colour (no see-through corners to smear), through the worker.
      const flat = canvasOf(img.width, img.height);
      const fctx = flat.getContext("2d", { willReadFrequently: true })!;
      fctx.fillStyle = fill;
      fctx.fillRect(0, 0, flat.width, flat.height);
      fctx.drawImage(img, 0, 0);
      const pixels = fctx.getImageData(0, 0, flat.width, flat.height).data.buffer as ArrayBuffer;
      release(flat);
      // Never past MAX_PIXELS, however small the picture began.
      const k = upscaled === "none" ? 1 : Math.min(s.dpi / own.dpi, Math.sqrt(MAX_PIXELS / (img.width * img.height)));
      const done = await processPicture(
        { pixels, width: img.width, height: img.height, cover: !!opts.cover, cardW: own.card.w, cardH: own.card.h, method: upscaled, target: upscaled === "none" ? null : { width: Math.round(img.width * k), height: Math.round(img.height * k) }, colour },
        opts.onProgress,
        opts.signal,
      );
      covered = done.covered;
      engine = done.engine;
      img.close();
      img = await createImageBitmap(new ImageData(new Uint8ClampedArray(done.pixels), done.width, done.height));
    }
    // Its card and bleed again, at the size it is now.
    const now = ownCard(img, opts.source, s);
    const pxmm = Math.min(now.srcW / s.cardW, now.srcH / s.cardH, s.dpi / 25.4);
    const pad = bleed * pxmm;
    const cw = s.cardW * pxmm;
    const ch = s.cardH * pxmm;
    const c = canvasOf(cw + 2 * pad, ch + 2 * pad);
    try {
      const W = c.width;
      const H = c.height;
      const ctx = c.getContext("2d")!;
      ctx.imageSmoothingQuality = "high";
      ctx.fillStyle = fill;
      ctx.fillRect(0, 0, W, H);
      const k = Math.max(cw / now.srcW, ch / now.srcH);
      const x = pad + (cw - now.srcW * k) / 2 - now.b * k;
      const y = pad + (ch - now.srcH * k) / 2 - now.b * k;
      const w = img.width * k;
      const h = img.height * k;
      ctx.drawImage(img, x, y, w, h);
      // Grow the edge on each side where the picture stops short of the bleed asked for.
      if (s.bleedFill !== "black") {
        const L = x > 0.5 ? Math.ceil(x) + 1 : 0;
        const T = y > 0.5 ? Math.ceil(y) + 1 : 0;
        const R = x + w < W - 0.5 ? Math.floor(x + w) - 1 : W;
        const B = y + h < H - 0.5 ? Math.floor(y + h) - 1 : H;
        if (s.bleedFill === "edge") {
          // Each short side's last line of pixels, stretched to the sheet's edge; the corners take the corner pixel.
          if (T > 0) ctx.drawImage(c, L, T, R - L, 1, L, 0, R - L, T);
          if (B < H) ctx.drawImage(c, L, B - 1, R - L, 1, L, B, R - L, H - B);
          if (L > 0) ctx.drawImage(c, L, 0, 1, H, 0, 0, L, H);
          if (R < W) ctx.drawImage(c, R - 1, 0, 1, H, R, 0, W - R, H);
        } else {
          // Mirrored: the strip just inside each short side, flipped outward.
          const strip = (sx: number, sy: number, sw: number, sh: number, dx: number, dy: number, flipX: boolean, flipY: boolean) => {
            if (sw <= 0 || sh <= 0) return;
            ctx.save();
            ctx.translate(dx + (flipX ? sw : 0), dy + (flipY ? sh : 0));
            ctx.scale(flipX ? -1 : 1, flipY ? -1 : 1);
            ctx.drawImage(c, sx, sy, sw, sh, 0, 0, sw, sh);
            ctx.restore();
          };
          if (T > 0) strip(L, T, R - L, Math.min(T, B - T), L, T - Math.min(T, B - T), false, true);
          if (B < H) strip(L, B - Math.min(H - B, B - T), R - L, Math.min(H - B, B - T), L, B, false, true);
          if (L > 0) strip(L, 0, Math.min(L, R - L), H, L - Math.min(L, R - L), 0, true, false);
          if (R < W) strip(R - Math.min(W - R, R - L), 0, Math.min(W - R, R - L), H, R, 0, true, false);
        }
      }
      const data = await toJpeg(c, jpegQuality(s));
      const info = jpegInfo(new Uint8Array(await data.slice(0, 256 * 1024).arrayBuffer()));
      if (!info) throw new Error("The browser made a picture the PDF can't hold.");
      return { data, info, extent: { l: bleed, t: bleed, r: bleed, b: bleed }, upscaled, covered, engine };
    } finally {
      release(c);
    }
  } finally {
    img.close();
  }
}

/**
 * A picture ready for the sheet. An MPC Autofill JPEG that already is what the sheet needs (the
 * card's shape, at least the bleed asked for, at the PDF's resolution, no colour change and no
 * stamp to paint out) goes in as it is: the PDF clips it. Any other is redrawn.
 */
/**
 * The bleed an MPC Autofill JPEG brings when it can go in as it is (the card's shape, at least
 * `need` mm of bleed, no more resolution than the PDF uses and nothing to upscale), or null when
 * it has to be redrawn.
 */
export function asIsBleed(info: { width: number; height: number }, s: PrintSettings, need: number): number | null {
  const own = bleedMm(info.width, info.height, MAGIC.w, MAGIC.h);
  const shape = Math.abs(info.width / info.height - (s.cardW + 2 * own) / (s.cardH + 2 * own));
  const dpi = (info.width / (s.cardW + 2 * own)) * 25.4;
  return own <= MAX_BLEED_MM && shape < 0.015 && own + 0.05 >= need && dpi <= s.dpi * 1.5 && upscaleFor(dpi, s) === "none" ? own : null;
}

// Painted out when asked, unless the picture is known to have none: Yama's scanned card back and
// custom cards have no holo stamp, and scanning 12 megapixels wastes memory.
export const coversStamp = (ref: ImageRef, s: Pick<PrintSettings, "coverStamp">) => !!s.coverStamp && ref.src !== "yama" && ref.src !== "custom" && !(ref.src === "mpc" && ref.stamp === false);

/** Render a custom card directly at the sheet's exact DPI and requested bleed mm, preserving exact geometry through optional colour adjustments. */
async function prepareCustom(ref: Extract<ImageRef, { src: "custom" }>, s: PrintSettings, bleed: number, opts: { signal?: AbortSignal; onProgress?: (label: string) => void }): Promise<Ready> {
  opts.onProgress?.(`Rendering custom card${ref.name ? ` (${ref.name})` : ""}`);
  const card = await getCustomCard(ref.id, opts.signal);
  let actualBleed = Math.max(0, Math.min(10, bleed));
  const canvas = await renderCustomCardCanvas(card.spec, {
    dpi: s.dpi,
    cardW: s.cardW,
    cardH: s.cardH,
    bleedMm: actualBleed,
    strictArt: true,
    strictText: true,
    onMetrics: (m) => {
      actualBleed = m.bleedMm;
    },
  });
  try {
    if (opts.signal?.aborted) throw new DOMException("Stopped", "AbortError");
    if (changesColour(s)) {
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) throw new Error("The browser couldn't adjust colours on that custom card.");
      const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data.buffer as ArrayBuffer;
      const done = await processPicture(
        {
          pixels,
          width: canvas.width,
          height: canvas.height,
          cover: false,
          cardW: s.cardW,
          cardH: s.cardH,
          method: "none",
          target: null,
          colour: { brightness: s.brightness, contrast: s.contrast, saturation: s.saturation, gamma: s.gamma },
        },
        opts.onProgress,
        opts.signal,
      );
      ctx.putImageData(new ImageData(new Uint8ClampedArray(done.pixels), done.width, done.height), 0, 0);
    }
    const rendered = await toJpeg(canvas, jpegQuality(s));
    const info = jpegInfo(new Uint8Array(await rendered.slice(0, 256 * 1024).arrayBuffer()));
    if (!info) throw new Error("The browser made a custom card picture the PDF can't hold.");
    return {
      key: imageKey(ref),
      info,
      data: rendered,
      extent: { l: actualBleed, t: actualBleed, r: actualBleed, b: actualBleed },
      upscaled: "none",
      covered: false,
      engine: null,
    };
  } finally {
    release(canvas);
  }
}

export async function prepare(ref: ImageRef, s: PrintSettings, opts: { signal?: AbortSignal; onProgress?: (label: string) => void; bleed?: number } = {}): Promise<Ready> {
  // The bleed it needs: more than the sheet's when it prints on the backs, for their outside edges.
  const need = Math.max(s.bleed, opts.bleed ?? 0);
  if (ref.src === "custom") return prepareCustom(ref, s, need, opts);
  const blob = await fetchBytes(ref, s.dpi, opts.signal);
  const key = imageKey(ref);
  const cover = coversStamp(ref, s);
  // Only MPC Autofill's JPEGs go in as they are: an upload may carry an EXIF turn a PDF wouldn't
  // follow, and Scryfall's are PNGs.
  const info = ref.src === "mpc" ? jpegInfo(new Uint8Array(await blob.slice(0, 256 * 1024).arrayBuffer())) : null;
  const own = info && !cover && !changesColour(s) ? asIsBleed(info, s, need) : null;
  if (info && own != null) return { key, info, data: blob, extent: { l: own, t: own, r: own, b: own }, upscaled: "none", covered: false, engine: null };
  return { key, ...(await redraw(blob, s, need, { source: ref.src, cover, signal: opts.signal, onProgress: opts.onProgress })) };
}

/**
 * Run `work` on each item, a few at a time, results in order. The first failure stops the rest
 * (no more start, and their progress no longer counts) and is thrown once they've settled.
 */
async function pool<T, R>(items: T[], work: (item: T, i: number, signal: AbortSignal) => Promise<R>, signal?: AbortSignal): Promise<R[]> {
  const out = new Array<R>(items.length);
  const stop = new AbortController();
  // Stopped or failed: the picture worker goes at once (a long AI upscale or a stalled download
  // would otherwise hold the print), and every job still waiting for it fails.
  const end = (why: unknown) => {
    if (stop.signal.aborted) return;
    stop.abort(why);
    stopWorker();
  };
  const onAbort = () => end(signal?.reason);
  signal?.addEventListener("abort", onAbort);
  if (signal?.aborted) onAbort();
  let next = 0;
  let failure: unknown = null;
  const runners = Array.from({ length: Math.min(AT_ONCE, items.length) }, async () => {
    while (next < items.length && !stop.signal.aborted) {
      const i = next++;
      try {
        out[i] = await work(items[i]!, i, stop.signal);
      } catch (e) {
        if (!failure && !stop.signal.aborted) failure = e;
        end(e);
      }
    }
  });
  await Promise.allSettled(runners);
  signal?.removeEventListener("abort", onAbort);
  if (signal?.aborted) throw new DOMException("Stopped", "AbortError");
  if (failure) throw failure;
  return out;
}

const summarise = (ready: { upscaled: Upscale; covered: boolean; engine: Ready["engine"] }[]): Report => {
  const upscaled: Report["upscaled"] = {};
  for (const r of ready) if (r.upscaled !== "none") upscaled[r.upscaled] = (upscaled[r.upscaled] ?? 0) + 1;
  return { upscaled, covered: ready.filter((r) => r.covered).length, engine: ready.find((r) => r.engine)?.engine ?? null };
};

/** The project's PDF and what was done to its pictures. `pages` limits it to those sheets (0-based). */
export async function buildPdf(p: PrintProject, mode: PrintMode, opts: { pages?: number[]; signal?: AbortSignal; onProgress?: (p: Progress) => void } = {}): Promise<{ blob: Blob; report: Report }> {
  const refs = imagesNeeded(p, mode, opts.pages);
  // Pictures that print on the backs reach further, for the outer cards' extra bleed (printedArea).
  const onBacks = mode === "fronts" ? new Set<string>() : new Set(imagesNeeded(p, "backs", opts.pages).map(imageKey));
  const backBleed = p.settings.bleed + p.settings.backOuterBleed;
  let done = 0;
  const total = refs.length;
  let live = true;
  const say = (label: string) => live && opts.onProgress?.({ done, total, label });
  say(`Getting ${total} ${total === 1 ? "picture" : "pictures"}`);
  try {
    const ready = await pool(
      refs,
      async (ref, _i, signal) => {
        const r = await prepare(ref, p.settings, { signal, onProgress: (label) => say(`Picture ${done + 1} of ${total}: ${label}`), bleed: onBacks.has(imageKey(ref)) ? backBleed : undefined });
        done++;
        say(`Got ${done} of ${total} pictures`);
        return r;
      },
      opts.signal,
    );
    const byKey = new Map(ready.map((r) => [r.key, r]));
    // The day it's made, in this browser's time, for each sheet's label.
    const now = new Date();
    const made = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    const pages = sheetPages(p, mode, (ref) => byKey.get(imageKey(ref)) ?? null, opts.pages, made);
    say("Putting the PDF together");
    const images = new Map(ready.map((r) => [r.key, { ...r.info, length: r.data.size, data: r.data }]));
    const parts = writePdf(pages, images, { title: p.name, duplex: mode === "duplex" && p.settings.flip !== "hand" ? p.settings.flip : undefined }) as BlobPart[];
    return { blob: new Blob(parts, { type: "application/pdf" }), report: summarise(ready) };
  } finally {
    live = false;
  }
}

/** The calibration sheet: two plain-paper pages to read how the backs land against the fronts, with a ruler to check the scale. */
export function calibrationPdf(s: PrintSettings): Blob {
  const made = new Date().toISOString().slice(0, 10);
  return new Blob(writePdf(calibrationPages(s, made), new Map(), { title: "Calibration sheet", duplex: s.flip === "hand" ? undefined : s.flip }) as BlobPart[], { type: "application/pdf" });
}

const fileSafe = (s: string) => s.replace(/[\\/:*?"<>|]+/g, "").trim() || "card";

/**
 * Every card line's picture with the sheet's bleed as one ZIP, numbered in print order: its front,
 * its back face or own back beside it ("012 Name - back.jpg"), and the card back first.
 */
export async function buildZip(p: PrintProject, opts: { signal?: AbortSignal; onProgress?: (p: Progress) => void; backs?: boolean } = {}): Promise<Blob> {
  const s = p.settings;
  const lines = sorted(p.cards, s.sort);
  const jobs: { ref: ImageRef; name: string; bleed: number }[] = [];
  if (opts.backs !== false && p.back) jobs.push({ ref: p.back, name: "000 Card back.jpg", bleed: s.bleed });
  lines.forEach((c, i) => {
    const n = String(i + 1).padStart(3, "0");
    const x = c.count > 1 ? ` x${c.count}` : "";
    if (c.front) jobs.push({ ref: c.front, name: `${n} ${fileSafe(c.name)}${x}.jpg`, bleed: c.bleed ?? s.bleed });
    if (opts.backs !== false && c.back) jobs.push({ ref: c.back, name: `${n} ${fileSafe(c.backName ?? c.name)}${x} - back.jpg`, bleed: c.bleed ?? s.bleed });
  });
  let done = 0;
  let live = true;
  try {
    const files = await pool(
      jobs,
      async (job, _i, signal) => {
        const made =
          job.ref.src === "custom"
            ? await prepareCustom(job.ref, s, job.bleed, { signal })
            : await redraw(await fetchBytes(job.ref, s.dpi, signal), s, job.bleed, { source: job.ref.src, cover: coversStamp(job.ref, s), signal });
        done++;
        if (live) opts.onProgress?.({ done, total: jobs.length, label: `Made ${done} of ${jobs.length} pictures` });
        return { name: job.name, data: new Uint8Array(await made.data.arrayBuffer()) };
      },
      opts.signal,
    );
    return new Blob(zipStore(files) as BlobPart[], { type: "application/zip" });
  } finally {
    live = false;
  }
}

function firstSheetSlots(p?: PrintProject, s?: PrintSettings): number[] {
  const settings = p?.settings ?? s!;
  const g = grid(settings);
  const first = p ? (paginate(p.cards, settings, g)[0] ?? []) : [];
  return first.length ? first.map((pl) => pl.slot) : Array.from({ length: g.perPage }, (_, i) => i).filter((i) => !settings.skip.includes(i));
}

/** One page's cutting-machine SVG template (cut outlines only, shifted by cut offset). */
export function cutTemplate(p: PrintProject): Blob {
  const g = grid(p.settings);
  return new Blob([cutTemplateSvg(g, p.settings, firstSheetSlots(p))], { type: "image/svg+xml" });
}

/** One page's cutting-machine DXF R12 template (opens in Silhouette Studio Free Edition on any paper size). */
export function cutTemplateDxfFile(s: PrintSettings, p?: PrintProject): Blob {
  const { pageW, pageH, trims } = sheetTrims(s, firstSheetSlots(p, s));
  return new Blob([cutTemplateDxf(pageW, pageH, cutTrims(trims, s), cutRadius(s))], { type: "application/dxf" });
}

/**
 * Ready-to-open Silhouette Studio 5 (.studio3) cut file: US Letter, CAMEO 5, 3 marks (10 mm inset),
 * configured for the chosen mat (Standard 12 × 12 in or Electrostatic 12 × 12 in) and cut offset.
 */
export function cutTemplateStudio3File(s: PrintSettings, p?: PrintProject): Blob {
  const { pageW, pageH, trims } = sheetTrims(s, firstSheetSlots(p, s));
  const bytes = cutTemplateStudio3(pageW, pageH, cutTrims(trims, s), studio3CornerRadius(s), studio3MarkLength(s), s.cutMat);
  return new Blob([bytes as BlobPart], { type: "application/octet-stream" });
}

/** Plain-paper Cut Test Sheet PDF with registration marks and ±2.5 mm edge scales to measure Cut offset. */
export function cutTestPdf(s: PrintSettings, p?: PrintProject): Blob {
  const now = new Date();
  const made = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const pages = cutTestPages(s, firstSheetSlots(p, s), made);
  return new Blob(writePdf(pages, new Map(), { title: "Cut test sheet" }) as BlobPart[], { type: "application/pdf" });
}

/** A file name from the project's name. */
export const fileName = (p: { name: string }, ext: string) => `${fileSafe(p.name)}.${ext}`;

/** File name for a .studio3 cut file, labelling Electrostatic Mat files so they aren't mixed up with sticky mat files. */
export const studio3FileName = (name: string, s: Pick<PrintSettings, "cutMat">) =>
  `${fileSafe(name)} cut${s.cutMat === "electrostatic" ? " (electrostatic)" : ""}.studio3`;
