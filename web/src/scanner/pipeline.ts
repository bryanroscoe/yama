// Frame in, ranked card candidates out. See docs/scanner.md for why this is OCR-first.
//
//   frame ─▶ grey ─▶ card quad (guide frame, snapped to the card's edges when they are clear)
//         ─▶ collector line crop ─▶ OCR ─▶ set + number ─▶ catalog lookup
//         ─▶ title crop ─────────▶ OCR ─▶ fuzzy name match (checks the lookup; fallback for old cards)

import { STRIP, stripSize } from "./crops";
import { fittingDistance, NameIndex } from "./fuzzy";
import { cropToTextBand, prepareText, toGray, warpRegion, type CardRegion } from "./image";
import { refineQuad } from "./locate";
import { MARK_STRIP_MAX, readMarkGlyph, type GlyphRead } from "./mark";
import { normaliseName, parseCollector } from "./parse";
import { pickPrinting } from "./pick";
import { RIGHT_STRIP, stripQuality, type StripQuality } from "./quality";
import type { CatalogPrinting, Gray, OcrEngine, OcrResult, Quad, RgbaImage, ScanCandidate, ScanCatalog, ScanResult } from "./types";

/** Bottom-left collector block (two lines) on 2015+ frames, with room for a misaligned card. */
export const COLLECTOR_REGION: CardRegion = { x0: 0.03, y0: 0.91, x1: 0.5, y1: 0.99 };
/**
 * The same corner cut wider and down to the card's edge: the detector's corners can sit a little
 * inside the card, and on borderless and older frames the line runs lower or further right. To
 * 0.72 since 28 Nov 2026: on 2003 to 2014 frames the number sits at 0.54 to 0.63 of the width, and
 * 0.62 cut "172/224" to "172/22".
 */
export const WIDE_COLLECTOR_REGION: CardRegion = { x0: 0.01, y0: 0.88, x1: 0.72, y1: 1 };
/**
 * The bottom right of the card, read too (Bryan, 15 Nov 2026: on some frames, showcase and
 * borderless ones, two-faced cards' backs and some promos, the set code and number sit there or
 * spill right; and the right is where a back face's power and toughness is, which evidence.ts
 * knows isn't a number).
 */
export const RIGHT_COLLECTOR_REGION: CardRegion = { x0: 0.38, y0: 0.88, x1: 0.99, y1: 1 };
/** Title bar, stopping before most mana costs. The text band inside is found per crop. */
export const NAME_REGION: CardRegion = { x0: 0.05, y0: 0.03, x1: 0.8, y1: 0.125 };
/** Tighter title crop, tried when the first read matched nothing (busy old frames). */
export const ALT_NAME_REGION: CardRegion = { x0: 0.07, y0: 0.04, x1: 0.72, y1: 0.11 };
/** Official-name bar directly under the title on Godzilla / Universes Beyond / custom reskin cards. */
export const NICKNAME_REGION: CardRegion = { x0: 0.07, y0: 0.105, x1: 0.85, y1: 0.168 };

/** Pixels per card height at which each crop is sampled for OCR. */
const COLLECTOR_DENSITY = 2400;
const NAME_DENSITY = 1200;

const COLLECTOR_WHITELIST = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ/•*-+ ";

/** Accept without asking at or above this confidence. */
export const SURE = 0.8;

export interface ScanOptions {
  ocr: OcrEngine;
  catalog: ScanCatalog;
  /** Build once with `new NameIndex(catalog.names())` and reuse it across frames. */
  names: NameIndex;
  /** Where the on-screen guide puts the card, in frame pixels. */
  guide: Quad;
  /** Snap the guide to the card's actual edges when they are clear. Default true. */
  refine?: boolean;
  /** Retry upside down when nothing sure was found. Default true. */
  tryUpsideDown?: boolean;
  /** Skip collector-line OCR (deck checks and proxy scans ignore collector lines). Default false. */
  skipCollector?: boolean;
}

const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

function crop(gray: Gray, quad: Quad, r: CardRegion, density: number, band: boolean): Gray {
  const h = Math.round((r.y1 - r.y0) * density);
  const w = Math.round(((r.x1 - r.x0) * density * 63) / 88);
  const g = prepareText(warpRegion(gray, quad, r, w, h), band ? 0 : 12);
  return band ? prepareText(cropToTextBand(g)) : g;
}

/** How well OCR'd title text matches a card name (any face). 0..1. */
export function nameAgreement(cardName: string, ocrText: string): number {
  const text = normaliseName(ocrText);
  if (!text) return 0;
  let best = 0;
  for (const face of cardName.split(" // ")) {
    const n = normaliseName(face);
    if (!n) continue;
    best = Math.max(best, 1 - fittingDistance(n, text) / n.length);
  }
  return best;
}

const fromPrinting = (p: CatalogPrinting, confidence: number, method: ScanCandidate["method"]): ScanCandidate => ({
  name: p.name,
  set: p.set,
  number: p.number,
  lang: p.lang,
  scryfall_id: p.scryfall_id,
  image: p.image,
  confidence,
  method,
});

/** Turn the two OCR reads into ranked candidates. Exported for tests. */
export async function decide(collectorText: string, nameText: string, opts: Pick<ScanOptions, "catalog" | "names">): Promise<ScanCandidate[]> {
  const { catalog } = opts;
  const read = parseCollector(collectorText, (c) => catalog.hasSet(c));
  let printing: CatalogPrinting | null = null;
  let strong = false;
  outer: for (const set of read.sets.slice(0, 3)) {
    for (const number of read.numbers.slice(0, 3)) {
      printing = await catalog.lookup(set, number, read.lang);
      if (printing) {
        strong = read.anchored && read.exactSets.includes(set) && read.strongNumbers.includes(number);
        break outer;
      }
    }
  }
  const agree = printing && nameText ? nameAgreement(printing.name, nameText) : 0;
  if (printing && agree >= 0.7) return [fromPrinting(printing, 0.97, "collector+name")];

  const matches = nameText ? opts.names.match(nameText, 3) : [];
  const top = matches[0];
  const margin = top ? top.score - (matches[1]?.score ?? 0) : 0;
  const topName = top ? (catalog.fullName?.(top.name) ?? top.name) : null;
  const nameSure = !!top && top.score >= 0.8 && margin >= 0.05;

  // A clear title plus part of the collector line (set code with a misread number, a
  // misread set code with a good number, or the "59/274" of 2003-2014 frames, which print no
  // set code) can still pin the printing.
  if (top && topName && top.score >= 0.7 && catalog.printingsOf && (read.rawSets.length > 0 || read.numbers.length > 0)) {
    const pick = pickPrinting(await catalog.printingsOf(topName), read.sets.slice(0, 3), read.numbers.slice(0, 3), read.rawSets);
    if (pick) return [fromPrinting(pick.printing, nameSure ? (pick.how === "set" ? 0.9 : 0.8) : 0.6, "collector+name")];
  }

  const nameCandidate = (): ScanCandidate | null =>
    top && topName && top.score >= 0.6
      ? { name: topName, confidence: Math.min(0.9, top.score * (margin > 0.1 ? 0.95 : 0.75)), method: "name" }
      : null;

  if (printing) {
    // The title read clearly as a different card: the number was probably misread.
    if (nameSure && agree < 0.5) {
      const other = nameCandidate();
      return other ? [{ ...other, confidence: Math.min(other.confidence, 0.6) }, fromPrinting(printing, 0.3, "collector")] : [];
    }
    // Title unreadable (sideways battles, busy frames): the collector line alone.
    return [fromPrinting(printing, strong ? 0.85 : 0.5, "collector")];
  }
  const byName = nameCandidate();
  return byName ? [byName] : [];
}

/**
 * OCR of the collector line alone, for a card whose quad is already known (the art recognizer's).
 * The quad is snapped to the card's edges first when they are clear.
 */
export async function readCollectorLine(frame: RgbaImage, quad: Quad, ocr: OcrEngine): Promise<string> {
  for await (const text of readCollectorLines(frame, quad, ocr)) return text;
  return "";
}

/**
 * One crop's read, timed (Scanner diagnostics): when it was handed to the reader (`Date.now()`),
 * how long the reader took to answer, and the engine's own part of that where it says (ML Kit).
 */
export interface CropTime {
  sentAt: number;
  ms: number;
  engineMs?: number;
}

/**
 * Reads of the collector line, one crop at a time: the corner cut wide, to the card's edge, with
 * no band clean-up; then the usual corner at the card's snapped edges; then at the detector's own
 * corners (when snapping moved them); then the bottom right. `timed` hears each crop's time as its
 * read comes back.
 *
 * `done`, asked after each crop of the left with every read so far, ends the frame there: the
 * caller's evidence says the reads settle the printing on its number and set code (evidence.ts,
 * `frameDone`), so the rest, the bottom right included, would only read the same pixels again.
 * Otherwise every crop is read, as before.
 *
 * `gate` judges the left corner's strip (quality.ts); a frame it turns away has its left unread,
 * and the bottom right is read only if its own strip passes `gate` too, so a left corner in glare
 * doesn't keep a readable right from being read.
 *
 * The order is from Bryan's frames (25 Nov 2026, "we still struggle to quickly find a
 * high-quality version of the card number"): in his Scanner diagnostics of 22 to 25 Nov 2026, the
 * read that held the number the card was filed under was the wide cut's on 103 of 142 frames, the
 * usual corner's at the snapped edges on 70 of 142 and at the detector's corners on 63 of 107, and
 * the bottom right's on 1 of 142 [ran]; each crop is a reader's pass of about 175 ms on his Pixel
 * (ML Kit), read one after another.
 */
export async function* readCollectorLines(
  frame: RgbaImage,
  quad: Quad,
  ocr: OcrEngine,
  opts: {
    gate?: (q: StripQuality) => boolean;
    timed?: (t: CropTime) => void;
    done?: (reads: readonly string[], glyph?: GlyphRead) => boolean;
    skipRight?: (leftReads: number) => boolean;
    maxLeft?: () => number;
    glyph?: (g: GlyphRead) => void;
  } = {},
): AsyncGenerator<string> {
  const gray = toGray(frame);
  const refined = refineQuad(gray, quad);
  const q = refined ?? quad;
  // The finish mark by its shape (mark.ts), from the strip before any crop is read, blurred or not:
  // where it settles all the caller wants (the mark alone), no crop is read at all.
  let glyph: GlyphRead | undefined;
  if (opts.glyph) {
    // At most as wide as the saved strips it was measured on (scan photos', about 1,500 px): a 4K
    // frame's strip is no surer for it, only slower.
    const { width, height } = stripSize(q);
    const k = Math.min(1, MARK_STRIP_MAX / width);
    glyph = readMarkGlyph(warpRegion(gray, q, STRIP, Math.round(width * k), Math.max(8, Math.round(height * k))));
    opts.glyph(glyph);
    if (glyph.mark && opts.done?.([], glyph)) return;
  }
  const read = async (at: Quad, region: CardRegion, pad: number) => {
    const img = prepareText(warpRegion(gray, at, region, Math.round(((region.x1 - region.x0) * COLLECTOR_DENSITY * 63) / 88), Math.round((region.y1 - region.y0) * COLLECTOR_DENSITY)), pad);
    const sentAt = Date.now();
    const t0 = now();
    const r = await ocr.read(img, { mode: "block", whitelist: COLLECTOR_WHITELIST });
    opts.timed?.({ sentAt, ms: now() - t0, ...(r.ms != null ? { engineMs: r.ms } : {}) });
    return r.text;
  };
  // A blurred or glare-clipped strip isn't worth the reader's time (quality.ts).
  const leftOk = !opts.gate || opts.gate(stripQuality(gray, q));
  const reads: string[] = [];
  if (leftOk) {
    const left: [Quad, CardRegion, number][] = [[q, WIDE_COLLECTOR_REGION, 16], [q, COLLECTOR_REGION, 12], ...(refined ? [[quad, COLLECTOR_REGION, 12] as [Quad, CardRegion, number]] : [])];
    for (const [at, region, pad] of left) {
      if (reads.length >= (opts.maxLeft?.() ?? Infinity)) break;
      const text = await read(at, region, pad);
      reads.push(text);
      yield text;
      if (opts.done?.(reads, glyph)) return;
      if (reads.length >= (opts.maxLeft?.() ?? Infinity)) break;
    }
  }
  if (opts.skipRight?.(reads.length)) return;
  if (!leftOk && !opts.gate!(stripQuality(gray, q, RIGHT_STRIP))) return;
  yield await read(q, RIGHT_COLLECTOR_REGION, 16);
}

/**
 * The title of a card whose quad is known: the usual title cut, then the tighter one, each read as
 * one line. `opts.flipped` is told when the title was read at the other end: the card lies upside
 * down in `quad`, so its collector line is at the other end too. With `opts.isDone`, also tries the Godzilla/UB nickname bar and, when upright reads
 * fail to match cleanly (e.g. an upside-down proxy without a copyright line), flips the quad 180°
 * and tries the other end. For telling cards apart when the art isn't sure (fuse.ts).
 */
export async function readTitles(
  frame: RgbaImage,
  quad: Quad,
  ocr: OcrEngine,
  opts?: { isDone?: (texts: readonly string[]) => boolean; extended?: boolean; flipped?: () => void },
): Promise<string[]> {
  const gray = toGray(frame);
  const q = refineQuad(gray, quad) ?? quad;
  const one = (at: Quad, r: CardRegion) => ocr.read(crop(gray, at, r, NAME_DENSITY, true), { mode: "line" }).then((x) => x.text);
  const read = async (at: Quad) => [await one(at, NAME_REGION), await one(at, ALT_NAME_REGION)];
  const flipped: Quad = [q[2], q[3], q[0], q[1]];
  const out = await read(q);
  // A crop read the card's legal line ("© 2026 Wizards of the Coast", or a proxy's bottom footer),
  // printed at the bottom: the card was cut upside down, so its title is at the other end.
  if (out.some(legalLine)) {
    opts?.flipped?.();
    const f = await read(flipped);
    if (opts?.extended !== false && opts?.isDone && !opts.isDone(f)) f.push(await one(flipped, NICKNAME_REGION));
    return f;
  }
  if (opts?.extended === false || !opts?.isDone || opts.isDone(out)) return out;
  out.push(await one(q, NICKNAME_REGION));
  if (opts.isDone(out)) return out;
  for (const r of [NAME_REGION, ALT_NAME_REGION, NICKNAME_REGION]) {
    out.push(await one(flipped, r));
    if (opts.isDone(out)) {
      opts.flipped?.();
      return out;
    }
  }
  return out;
}

/**
 * Whether a read is a card's legal line or proxy footer: its copyright year with "Wizards" or "Coast",
 * or a proxy footer phrase (never a card's name: "Wizards of Thay" and Un-cards have no year).
 */
export const legalLine = (text: string): boolean =>
  (/(?:19|20)\d\d/.test(text) && /w\s*[il1]?\s*z\s*a\s*r\s*d|c\s*o\s*a\s*s/i.test(text)) ||
  /\b(?:not\s*for\s*sale|mpc\s*proxy|make\s*playing\s*cards)\b/i.test(text);

/**
 * OCR of a close-up: the person holds the camera close to the collector line or the title and
 * the image is just the box they lined it up in. Collector boxes should be about 200 px tall,
 * title boxes about 110 px (the densities `scanFrame` samples at).
 */
export async function readCloseup(image: RgbaImage, kind: "collector" | "title", ocr: OcrEngine): Promise<string> {
  const gray = toGray(image);
  if (kind === "collector") return (await ocr.read(prepareText(gray, 12), { mode: "block", whitelist: COLLECTOR_WHITELIST })).text;
  // The box holds the title bar with the card's frame and art around it, so the majority of the
  // box is the wrong guide to which way the text runs. Read the middle, where the name sits,
  // leaving out the mana cost at the right.
  const mid = cropGray(gray, 0.02, 0.2, 0.8, 0.8);
  // A read counts when it has a few letters and the engine is fairly sure of them: a text band
  // found on the card's frame or the art reads as a few unsure letters (PaddleOCR, 2026-11-13:
  // 38 on such noise, 93 and up on real titles).
  const title = (r: OcrResult) => r.text.replace(/[^A-Za-z]/g, "").length >= 3 && r.confidence >= 50;
  const banded = await ocr.read(prepareText(cropToTextBand(prepareText(mid, 0))), { mode: "line" });
  if (title(banded)) return banded.text;
  const plain = await ocr.read(prepareText(mid, 12), { mode: "line" });
  if (title(plain)) return plain.text;
  // A box framed loosely around the name: find the text band in all of it.
  return (await ocr.read(prepareText(cropToTextBand(prepareText(gray, 0))), { mode: "line" })).text;
}

/** Part of a grey image, by fractions of its width and height. */
function cropGray(g: Gray, x0: number, y0: number, x1: number, y1: number): Gray {
  const left = Math.round(g.width * x0);
  const top = Math.round(g.height * y0);
  const w = Math.max(1, Math.round(g.width * x1) - left);
  const h = Math.max(1, Math.round(g.height * y1) - top);
  const data = new Uint8ClampedArray(w * h);
  for (let y = 0; y < h; y += 1) data.set(g.data.subarray((top + y) * g.width + left, (top + y) * g.width + left + w), y * w);
  return { width: w, height: h, data };
}

interface Attempt {
  candidates: ScanCandidate[];
  collector: OcrResult;
  name: OcrResult;
  quad: Quad;
}

const bestConfidence = (a: Attempt | null) => a?.candidates[0]?.confidence ?? 0;

/** Recognise the card in one camera frame. */
export async function scanFrame(frame: RgbaImage, opts: ScanOptions): Promise<ScanResult> {
  const t0 = now();
  const gray = toGray(frame);
  const quad = opts.refine === false ? opts.guide : (refineQuad(gray, opts.guide) ?? opts.guide);
  const t1 = now();
  let collectorMs = 0;
  let nameMs = 0;
  let matchMs = 0;

  const attempt = async (q: Quad): Promise<Attempt> => {
    const a = now();
    const collectorP = opts.skipCollector
      ? Promise.resolve<OcrResult>({ text: "", confidence: 0 })
      : opts.ocr.read(crop(gray, q, COLLECTOR_REGION, COLLECTOR_DENSITY, false), { mode: "block", whitelist: COLLECTOR_WHITELIST });
    const nameP = opts.ocr.read(crop(gray, q, NAME_REGION, NAME_DENSITY, true), { mode: "line" });
    const collector = await collectorP;
    const b = now();
    let name = await nameP;
    nameMs += now() - b;
    if (!opts.skipCollector) collectorMs += b - a;
    let m = now();
    let candidates = await decide(collector.text, name.text, opts);
    matchMs += now() - m;
    for (const region of [ALT_NAME_REGION, NICKNAME_REGION]) {
      if ((candidates[0]?.confidence ?? 0) >= SURE) break;
      const c = now();
      const alt = await opts.ocr.read(crop(gray, q, region, NAME_DENSITY, true), { mode: "line" });
      nameMs += now() - c;
      m = now();
      const altCandidates = await decide(collector.text, alt.text, opts);
      matchMs += now() - m;
      if ((altCandidates[0]?.confidence ?? 0) > (candidates[0]?.confidence ?? 0)) {
        candidates = altCandidates;
        name = alt;
      }
    }
    return { candidates, collector, name, quad: q };
  };

  let best = await attempt(quad);
  if (bestConfidence(best) < SURE && opts.tryUpsideDown !== false) {
    const flipped = await attempt([quad[2], quad[3], quad[0], quad[1]]);
    if (bestConfidence(flipped) > bestConfidence(best)) best = flipped;
  }
  return {
    candidates: best.candidates,
    quad: best.quad,
    raw: { collector: best.collector.text, name: best.name.text },
    timings: { totalMs: now() - t0, locateMs: t1 - t0, collectorOcrMs: collectorMs, nameOcrMs: nameMs, matchMs },
  };
}
