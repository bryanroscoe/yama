// Making the files in the browser: each picture fetched once, made ready for the page (its bleed
// cut or grown to what the sheet asks for), then the PDF, the ZIP of card pictures, or the
// cutting template. Nothing goes to Yama's server.
import {
  alignmentPages,
  bleedMm,
  cutTemplateSvg,
  detectBleedPx,
  grid,
  imageKey,
  imagesNeeded,
  jpegInfo,
  paginate,
  sheetPages,
  writePdf,
  zipStore,
  type Extent,
  type ImageRef,
  type JpegInfo,
  type PrintMode,
  type PrintProject,
  type PrintSettings,
} from "@yama/core/print";
import { getUpload, mpcFull, scryfallImage } from "./images";

/** A picture ready for the PDF: a JPEG, what its header says, and how far it reaches past the cut. */
export interface Ready {
  key: string;
  info: JpegInfo;
  data: Blob;
  extent: Extent;
}

export interface Progress {
  done: number;
  total: number;
  /** What's happening, in a few words. */
  label: string;
}

/** Pictures fetched at once. MPC Autofill's service answers each in a second or two. */
const AT_ONCE = 4;
/** JPEG quality for pictures Yama has to redraw (bleed added, a PNG, a huge upload). */
const QUALITY = 0.92;

async function fetchBytes(ref: ImageRef, dpi: number, signal?: AbortSignal): Promise<Blob> {
  if (ref.src === "upload") {
    const blob = await getUpload(ref.key);
    if (!blob) throw new Error("An uploaded picture isn't in this browser. Upload it again here, or pick another picture.");
    return blob;
  }
  const url = ref.src === "mpc" ? mpcFull(ref.id, dpi) : scryfallImage(ref.id, ref.face ?? "front", "png");
  let last: unknown = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, { credentials: "omit", signal });
      if (res.ok) return await res.blob();
      last = new Error(`${ref.src === "mpc" ? "MPC Autofill" : "Scryfall"} answered ${res.status} for a picture.`);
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

function toJpeg(c: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => c.toBlob((b) => (b ? resolve(b) : reject(new Error("The browser couldn't make a picture."))), "image/jpeg", QUALITY));
}

/** The colour around a picture's edge, to fill the rounded corners of a card photographed without bleed. */
function edgeColor(img: ImageBitmap): string {
  const c = canvasOf(32, 32);
  const ctx = c.getContext("2d")!;
  ctx.drawImage(img, 0, 0, 32, 32);
  const px = ctx.getImageData(0, 0, 32, 32).data;
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  // A ring two pixels in from the edge, away from the corners.
  for (let i = 6; i < 26; i++) {
    for (const [x, y] of [[i, 1], [i, 30], [1, i], [30, i]] as const) {
      const at = (y * 32 + x) * 4;
      if (px[at + 3]! < 200) continue;
      r += px[at]!;
      g += px[at + 1]!;
      b += px[at + 2]!;
      n++;
    }
  }
  return n ? `rgb(${Math.round(r / n)} ${Math.round(g / n)} ${Math.round(b / n)})` : "#000";
}

/**
 * Draw a picture with exactly `bleed` mm around its card: the picture's own bleed where it has
 * some, the rest made by stretching its edge pixels outward, mirroring them, or black. At the
 * picture's own resolution, capped at `dpi`: a small picture isn't blown up here (the PDF scales
 * it), a huge upload is brought down.
 */
export async function redraw(blob: Blob, s: PrintSettings, bleed: number): Promise<{ data: Blob; info: JpegInfo; extent: Extent }> {
  // The browser turns a photo the way its EXIF says.
  const img = await createImageBitmap(blob);
  try {
    // The picture's own card, inside the bleed it already has. A picture of another shape (a
    // square photo) is cropped, centred, to fill the card: the card's face is always picture.
    const b = detectBleedPx(img.width, img.height, s.cardW, s.cardH);
    const srcW = img.width - 2 * b;
    const srcH = img.height - 2 * b;
    const pxmm = Math.min(Math.min(srcW / s.cardW, srcH / s.cardH), s.dpi / 25.4);
    const pad = bleed * pxmm;
    const cw = s.cardW * pxmm;
    const ch = s.cardH * pxmm;
    const c = canvasOf(cw + 2 * pad, ch + 2 * pad);
    const W = c.width;
    const H = c.height;
    const ctx = c.getContext("2d")!;
    ctx.imageSmoothingQuality = "high";
    ctx.fillStyle = s.bleedFill === "black" ? "#000" : edgeColor(img);
    ctx.fillRect(0, 0, W, H);
    const k = Math.max(cw / srcW, ch / srcH);
    const x = pad + (cw - srcW * k) / 2 - b * k;
    const y = pad + (ch - srcH * k) / 2 - b * k;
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
    const data = await toJpeg(c);
    const info = jpegInfo(new Uint8Array(await data.arrayBuffer()));
    if (!info) throw new Error("The browser made a picture the PDF can't hold.");
    return { data, info, extent: { l: bleed, t: bleed, r: bleed, b: bleed } };
  } finally {
    img.close();
  }
}

/**
 * A picture ready for the sheet. An MPC Autofill JPEG with at least the bleed asked for, and not
 * far above the resolution asked for, goes in as it is: the PDF clips it. Any other is redrawn.
 */
export async function prepare(ref: ImageRef, s: PrintSettings, signal?: AbortSignal): Promise<Ready> {
  const blob = await fetchBytes(ref, s.dpi, signal);
  const key = imageKey(ref);
  const head = new Uint8Array(await blob.slice(0, 256 * 1024).arrayBuffer());
  const info = jpegInfo(head);
  // Only MPC Autofill's JPEGs go in as they are: an upload may carry an EXIF turn a PDF wouldn't
  // follow, and Scryfall's are PNGs.
  if (info && ref.src === "mpc") {
    const own = bleedMm(info.width, info.height, s.cardW, s.cardH);
    const dpi = (info.width / (s.cardW + 2 * own)) * 25.4;
    if (own + 0.05 >= s.bleed && dpi <= s.dpi * 1.5) {
      return { key, info, data: blob, extent: { l: own, t: own, r: own, b: own } };
    }
  }
  return { key, ...(await redraw(blob, s, s.bleed)) };
}

/** Run `work` on each item, a few at a time, in order of the results. */
async function pool<T, R>(items: T[], work: (item: T, i: number) => Promise<R>, signal?: AbortSignal): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(AT_ONCE, items.length) }, async () => {
    while (next < items.length) {
      if (signal?.aborted) throw new DOMException("Stopped", "AbortError");
      const i = next++;
      out[i] = await work(items[i]!, i);
    }
  });
  await Promise.all(runners);
  return out;
}

/** The project's PDF. `pages` limits it to those sheets (0-based). */
export async function buildPdf(p: PrintProject, mode: PrintMode, opts: { pages?: number[]; signal?: AbortSignal; onProgress?: (p: Progress) => void } = {}): Promise<Blob> {
  const refs = imagesNeeded(p, mode, opts.pages);
  let done = 0;
  const total = refs.length;
  opts.onProgress?.({ done, total, label: `Getting ${total} ${total === 1 ? "picture" : "pictures"}` });
  const ready = await pool(
    refs,
    async (ref) => {
      const r = await prepare(ref, p.settings, opts.signal);
      done++;
      opts.onProgress?.({ done, total, label: `Got ${done} of ${total} pictures` });
      return r;
    },
    opts.signal,
  );
  opts.signal?.throwIfAborted();
  const byKey = new Map(ready.map((r) => [r.key, r]));
  const pages = sheetPages(p, mode, (ref) => byKey.get(imageKey(ref)) ?? null, opts.pages);
  opts.onProgress?.({ done, total, label: "Putting the PDF together" });
  const images = new Map(ready.map((r) => [r.key, { ...r.info, length: r.data.size, data: r.data }]));
  return new Blob(writePdf(pages, images, { title: p.name }) as BlobPart[], { type: "application/pdf" });
}

/** Two pages to check how a duplex printer lines the backs up. */
export function alignmentPdf(s: PrintSettings): Blob {
  return new Blob(writePdf(alignmentPages(s), new Map(), { title: "Duplex alignment test" }) as BlobPart[], { type: "application/pdf" });
}

const fileSafe = (s: string) => s.replace(/[\\/:*?"<>|]+/g, "").trim() || "card";

/** Every card line's picture with the sheet's bleed, numbered in print order, as one ZIP. */
export async function buildZip(p: PrintProject, opts: { signal?: AbortSignal; onProgress?: (p: Progress) => void } = {}): Promise<Blob> {
  const s = p.settings;
  const seen = new Set<string>();
  const lines = paginate(p.cards, s, grid(s))
    .flat()
    .filter((pl) => pl.card.front && !seen.has(pl.card.id) && !!seen.add(pl.card.id))
    .map((pl) => pl.card);
  let done = 0;
  const files = await pool(
    lines,
    async (c, i) => {
      const blob = await fetchBytes(c.front!, s.dpi, opts.signal);
      const made = await redraw(blob, s, c.bleed ?? s.bleed);
      done++;
      opts.onProgress?.({ done, total: lines.length, label: `Made ${done} of ${lines.length} pictures` });
      return { name: `${String(i + 1).padStart(3, "0")} ${fileSafe(c.name)}${c.count > 1 ? ` x${c.count}` : ""}.jpg`, data: new Uint8Array(await made.data.arrayBuffer()) };
    },
    opts.signal,
  );
  opts.signal?.throwIfAborted();
  return new Blob(zipStore(files) as BlobPart[], { type: "application/zip" });
}

/** One page's cutting-machine template (the slots its first sheet fills). */
export function cutTemplate(p: PrintProject): Blob {
  const g = grid(p.settings);
  const first = paginate(p.cards, p.settings, g)[0] ?? [];
  const slots = first.length ? first.map((pl) => pl.slot) : Array.from({ length: g.perPage }, (_, i) => i).filter((i) => !p.settings.skip.includes(i));
  return new Blob([cutTemplateSvg(g, p.settings, slots)], { type: "image/svg+xml" });
}

/** A file name from the project's name. */
export const fileName = (p: { name: string }, ext: string) => `${fileSafe(p.name)}.${ext}`;
