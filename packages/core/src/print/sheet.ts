// A project's pages as PDF drawing: each copy's picture placed so its card fills the cut and its
// bleed is clipped to the bleed asked for, the backs mirrored behind their fronts, then the cut
// guides and registration marks on top.
import {
  backCutLayout,
  backMarkProblem,
  backFaceBeside,
  cellOf,
  clipLines,
  cornerClearing,
  feedNote,
  feedWords,
  grid,
  guideLines,
  helveticaWidth,
  isTwoSidedDfc,
  paginate,
  printedArea,
  printedAreasOnPaper,
  registrationMarks,
  sheetOffsetsCompact,
  sheetOffsetsWords,
  sheetTrims,
  TRAILING_EDGE_ZONE_MM,
  trimOf,
  turnedBox,
  turnedByHand,
  turnedToPortrait,
  type FeedEdge,
  type Grid,
  type Placed,
  type Rect,
} from "./layout";
import { paperGaugeBox, paperGaugeOps, paperGauges, type PaperGauge } from "./paperGauges";
import { pt, rgb, type PdfOp, type PdfPage } from "./pdf";
import { activeRegistrationLength, cutRadius, SCM_CLEAR_ZONE, scmAlphaBands, scmFor, scmReach } from "./silhouette";
import { backOf, type ImageRef, type PrintCard, type PrintProject, type PrintSettings } from "./types";

/** How far a picture reaches past its card's cut on each side, mm. */
export interface Extent {
  l: number;
  t: number;
  r: number;
  b: number;
}

/** A picture ready for the PDF: the key it's stored under, how far it reaches past the cut, and optional seamless sheet-tiling period. */
export interface Prepared {
  key: string;
  extent: Extent;
  /** When set, a mathematically seamless square tile of this period (mm), tiled continuously in sheet coordinates across every slot. */
  tileMm?: number;
  /** Wrapped toroidal apron on each edge of the tile image (mm) so overlapping tiles never show viewer hairlines. */
  tilePadMm?: number;
}

/**
 * The bleed a picture already has around its card, in its own pixels, from its shape alone: a
 * picture of the card exactly (Scryfall's) has none, and MPC Autofill's scans carry about 3 mm a
 * side (69 × 94 mm for a 63 × 88 card). Under 1% of the width counts as none.
 */
export function detectBleedPx(w: number, h: number, cardW: number, cardH: number): number {
  if (cardH === cardW) return 0;
  const b = (cardH * w - cardW * h) / (2 * (cardH - cardW));
  return b > w * 0.01 && 2 * b < Math.min(w, h) / 2 ? b : 0;
}

/** That bleed in mm, for a picture whose card is drawn `cardW` wide. */
export function bleedMm(w: number, h: number, cardW: number, cardH: number): number {
  const b = detectBleedPx(w, h, cardW, cardH);
  return b ? (b * cardW) / (w - 2 * b) : 0;
}

export type PrintMode = "fronts" | "duplex" | "backs";

/** A stable key for an image reference, the same for every copy that uses it. */
export function imageKey(ref: ImageRef): string {
  if (ref.src === "mpc") return `mpc:${ref.id}`;
  if (ref.src === "scryfall") return `scryfall:${ref.id}:${ref.face ?? "front"}`;
  if (ref.src === "yama") return `yama:${ref.id}`;
  if (ref.src === "custom") return `custom:${ref.id}:${ref.rev ?? 0}`;
  return `upload:${ref.key}`;
}

/** Stable key for one placed copy on a sheet (unique across copies, faces, sleeve copies and deck-box copies). */
export const placedKey = (pl: Pick<Placed, "card" | "copy" | "face" | "sleeveCopy" | "boxCopy">): string =>
  `${pl.card.id}:${pl.copy}:${pl.face}${pl.sleeveCopy ? ":sleeve" : pl.boxCopy ? ":box" : ""}`;

/** A card's front face name: the front half of "A // B" on a double-faced card, else its full name. */
export const frontFaceName = (card: Pick<PrintCard, "name" | "backName">): string =>
  (card.backName && card.name.includes(" // ") ? card.name.split(" // ")[0]!.trim() : "") || card.name;

/**
 * One-time opposite-face back pairing for sheets whose fronts were already printed with
 * `dfcBacks: "beside"` (each face printed in its own front slot):
 * - `true`: every split double-faced slot prints its opposite face on the back (front face gets
 *   `card.back`, back face gets `card.front`).
 * - `ReadonlySet<string>`: only the placed slots whose `placedKey(pl)` is in the set print their
 *   opposite face; unchecked slots keep the common card back.
 */
export type SplitBackPairing = boolean | ReadonlySet<string>;

export interface SheetOptions {
  /** Which printed faces carry registration marks for this export. Defaults to front. */
  cutMarks?: "front" | "back" | "both";
  /** One-time backs-only override: print the opposite face behind split double-faced slots without re-paginating. */
  pairSplitBacks?: SplitBackPairing;
  /** Where the PDF came from, for each sheet's settings line. */
  about?: SheetAbout;
}

/**
 * Where a sheet came from, printed on its settings line with every setting it was made with, so a
 * printed sheet says exactly how it was made (Bryan, 19 Dec 2026: "make sure we're printing all
 * the details and stuff that we can about settings onto the sheet").
 */
export interface SheetAbout {
  /** The saved profile these settings are exactly, or null when they match none. */
  profile?: string | null;
  /** The profile the project last used, when its settings have changed since (or are a one-time override). */
  changedFrom?: string | null;
  /** When it was made, HH:MM in this browser's time (the date is on the sheet's label). */
  at?: string;
  /** Yama's build, a short commit. */
  build?: string;
}

const signed2 = (v: number) => (v < 0 ? "-" : "") + Math.abs(v).toFixed(2);

/** How a settings line fits: whole if it can, else the numbers alone (offsets first), never cut short mid-offset if avoidable. */
const settingsFit = (s: PrintSettings, side: "front" | "back", about?: SheetAbout): LabelFitOptions => {
  const compact = sheetSettingsWords(s, side, about, true);
  // The offsets lead it: the backs', the grid's and the cut's (none without marks).
  const offsets = (side === "back" ? 1 : 0) + 1 + (s.registration === "none" ? 0 : 1);
  const lead = compact.split("; ").slice(0, offsets).join("; ");
  return { mustFit: sheetSettingsWords(s, side, about), compactText: compact, compactMustFit: lead };
};

/**
 * One sheet side's settings line: every setting that decides where its ink and its cut go, zeros
 * included, so a printed sheet can be checked against its project. Short words and semicolons so
 * it fits one margin (ASCII but the degree sign, for PDF Helvetica).
 */
export function sheetSettingsWords(s: PrintSettings, side: "front" | "back", about?: SheetAbout, compact = false): string {
  const g = grid(s);
  // Unknown (the preview, or profiles not loaded) says nothing rather than "No saved profile".
  const profile = about?.profile
    ? `Profile ${about.profile}`
    : about?.changedFrom
      ? `Profile ${about.changedFrom}, changed (not saved)`
      : about?.profile === null
        ? "No saved profile"
        : null;
  const found = s.registration === "scm" ? scmFor(s) : null;
  const marks =
    s.registration === "scm"
      ? found && "layout" in found
        ? `SCM ${found.template.replace(/\.studio3$/, "")}, ${s.scmMarks} marks${s.scmBorderless ? " borderless" : ""}`
        : `SCM, ${s.scmMarks} marks`
      : s.registration === "silhouette"
        ? `Silhouette 3 marks, inset ${s.registrationInset}, arms ${activeRegistrationLength(s)}`
        : "no marks";
  // A custom page or card, or gaps between cards, named by their sizes: two custom layouts never read alike.
  const sizes = [
    s.page === "custom" ? `page ${s.pageW}x${s.pageH}` : null,
    s.card === "custom" ? `card ${s.cardW}x${s.cardH}` : null,
    s.gapX || s.gapY ? `gaps ${s.gapX}x${s.gapY}` : null,
  ].filter(Boolean);
  const paper = `${s.page} ${g.pageW > g.pageH ? "landscape" : "portrait"} ${g.cols}x${g.rows}${sizes.length ? ` (${sizes.join(", ")})` : ""}`;
  if (compact) {
    // The numbers alone, for a margin too short for the words.
    const parts = [
      side === "back" ? `Back ${signed2(s.backRotate)}° R${signed2(s.backOffsetX)} D${signed2(s.backOffsetY)}` : null,
      `Grid R${signed2(s.offsetX)} D${signed2(s.offsetY)}`,
      s.registration === "none" ? null : `Cut landed R${signed2(s.cutShiftX)} D${signed2(s.cutShiftY)} ${s.cutMat === "electrostatic" ? "ES" : "std"}`,
      `bleed ${s.bleed}${side === "back" ? `+${s.backOuterBleed}` : ""}`,
      side === "back" ? (turnedByHand(s) ? `by hand${s.flip === "hand-same" ? ", same end" : ""}` : `duplex ${s.flip}`) : null,
      `${s.dpi}dpi`,
      profile,
      about?.at,
      about?.build,
    ];
    return parts.filter(Boolean).join("; ") + " (mm)";
  }
  const grid0 = `grid R${signed2(s.offsetX)} D${signed2(s.offsetY)}`;
  const cut = s.registration === "none" ? null : `cut ${s.cutMat === "electrostatic" ? "electrostatic" : "standard"} mat, landed R${signed2(s.cutShiftX)} D${signed2(s.cutShiftY)}`;
  const turn = turnedByHand(s) ? `turned by hand, ${s.flip === "hand-same" ? "same" : "other"} end first` : `duplex ${s.flip} edge`;
  const parts =
    side === "front"
      ? [profile, paper, marks, `bleed ${s.bleed}`, `${s.dpi} dpi`, grid0, cut]
      : [profile, `backs turn ${signed2(s.backRotate)}°, R${signed2(s.backOffsetX)} D${signed2(s.backOffsetY)}`, `bleed ${s.bleed}, outer ${s.backOuterBleed}`, turn, paper, marks, `${s.dpi} dpi`, grid0, cut];
  return [...parts, about?.at ? `at ${about.at}` : null, about?.build ? `Yama ${about.build}` : null].filter(Boolean).join("; ") + " (mm)";
}

/** Whether a placed slot uses one-time opposite-face back printing (applies only to split DFC slots). */
export function isPairedSplitBack(p: Pick<PrintProject, "settings">, pl: Placed, pairSplitBacks?: SplitBackPairing): boolean {
  if (!pairSplitBacks || !backFaceBeside(pl.card, p.settings)) return false;
  return pairSplitBacks === true || pairSplitBacks.has(placedKey(pl));
}

/**
 * The picture a placed copy prints on one side of the sheet. On the front: its face (a
 * double-faced card's back face, when that has a slot of its own). On the back: the opposite face
 * when one-time `pairSplitBacks` pairs a split double-faced slot, the card back for an unpaired
 * split face, else the card's own back (backOf).
 */
export function pictureAt(p: PrintProject, pl: Placed, side: "front" | "back", opts?: SheetOptions): ImageRef | null {
  if (side === "front") return pl.face === "back" ? (pl.card.back ?? null) : pl.card.front;
  if (isPairedSplitBack(p, pl, opts?.pairSplitBacks)) {
    return pl.face === "back" ? pl.card.front : (pl.card.back ?? null);
  }
  if (pl.face === "back" || pl.sleeveCopy || backFaceBeside(pl.card, p.settings)) return p.back;
  return backOf(p, pl.card);
}

/** The name of what a placed copy shows on one side: a double-faced card's back face by its own name. */
export function nameAt(p: PrintProject, pl: Placed, side: "front" | "back", opts?: SheetOptions): string {
  const c = pl.card;
  if (side === "front") return pl.face === "back" && c.backName ? c.backName : c.name;
  if (isPairedSplitBack(p, pl, opts?.pairSplitBacks)) {
    return pl.face === "back" ? frontFaceName(c) : (c.backName ?? c.name);
  }
  return isTwoSidedDfc(pl, p.settings) && c.backName ? c.backName : c.name;
}

const chosenPages = (p: PrintProject, pages?: number[]) => {
  const all = paginate(p.cards, p.settings);
  return pages ? pages.filter((i) => i >= 0 && i < all.length).map((i) => all[i]!) : all;
};

/** Every distinct picture a print needs, in first-use order. */
export function imagesNeeded(p: PrintProject, mode: PrintMode, pages?: number[], opts?: SheetOptions): ImageRef[] {
  const out = new Map<string, ImageRef>();
  for (const pl of chosenPages(p, pages).flat()) {
    const front = mode !== "backs" ? pictureAt(p, pl, "front", opts) : null;
    const back = mode !== "fronts" ? pictureAt(p, pl, "back", opts) : null;
    if (front) out.set(imageKey(front), front);
    if (back) out.set(imageKey(back), back);
  }
  return [...out.values()];
}

/** Card names with no picture for a face the print needs, on the sheets it prints (0-based; all when none given). */
export function missingFaces(p: PrintProject, mode: PrintMode, pages?: number[], opts?: SheetOptions): string[] {
  const out = new Set<string>();
  for (const pl of chosenPages(p, pages).flat()) {
    const c = pl.card;
    if (mode !== "backs" && !pictureAt(p, pl, "front", opts)) out.add(pl.face === "back" ? (c.backName ?? c.name) : c.name);
    // A back face behind its front (or a split double-faced slot paired for a one-time backs
    // print), with no picture: the card back doesn't stand in for it.
    if (mode !== "fronts") {
      if (isPairedSplitBack(p, pl, opts?.pairSplitBacks)) {
        if (!pictureAt(p, pl, "back", opts)) out.add(nameAt(p, pl, "back", opts));
      } else if (isTwoSidedDfc(pl, p.settings) && !c.back) {
        out.add(c.backName!);
      }
    }
  }
  return [...out];
}

const toPdf = (g: Grid, r: { x: number; y: number; w: number; h: number }) => ({ x: pt(r.x), y: pt(g.pageH - r.y - r.h), w: pt(r.w), h: pt(r.h) });

/**
 * Whether the backs print upside down on the sheet: when the printer turns it so the rows mirror
 * (landscape on the long edge, portrait on the short), a back drawn upright would read upside down
 * once the card is cut and turned over side to side, as cards are.
 */
export const backsTurned = (g: Grid) => !g.mirrorColumns;

function cardOps(g: Grid, s: PrintSettings, placed: Placed[], side: "front" | "back", face: (pl: Placed) => ImageRef | null, prepared: (ref: ImageRef) => Prepared | null): PdfOp[] {
  const ops: PdfOp[] = [];
  const turn = side === "back" && backsTurned(g);
  const filled = new Set(placed.map((pl) => pl.slot));
  // Precompute each placed slot's image and clip so abutting same-back slots can underlap by a
  // tiny 0.2 mm (eliminating rotated-clip anti-aliasing hairlines in PDFKit / Preview / printers).
  const items = placed.flatMap((pl) => {
    const ref = face(pl);
    const img = ref && prepared(ref);
    if (!img) return [];
    const trim = trimOf(cellOf(g, s, pl.slot, side), s);
    const bleed = Math.min(pl.card.bleed ?? s.bleed, s.bleed);
    const clip = printedArea(g, s, pl.slot, side, bleed, filled);
    const e = turn ? { l: img.extent.r, t: img.extent.b, r: img.extent.l, b: img.extent.t } : img.extent;
    return [{ pl, img, trim, bleed, clip, e }];
  });
  const LAP = 0.2;
  const near = (a: number, b: number) => Math.abs(a - b) < 0.02;
  const rectInside = (r: Rect, box: Rect) =>
    r.x >= box.x - 0.02 && r.y >= box.y - 0.02 && r.x + r.w <= box.x + box.w + 0.02 && r.y + r.h <= box.y + box.h + 0.02;
  const emitClip = (img: Prepared, trim: Rect, clip: Rect, e: { l: number; t: number; r: number; b: number }) => {
    if (img.tileMm && img.tileMm > 0) {
      // Seamless sheet-space tiling anchored to the page centre: neighbouring cards share exact tile
      // phase across their clip boundary, so shifting backs several mm produces zero interior seam.
      const t = img.tileMm;
      const pad = img.tilePadMm ?? 0;
      const ox = g.pageW / 2;
      const oy = g.pageH / 2;
      const c0 = Math.floor((clip.x - ox) / t);
      const c1 = Math.ceil((clip.x + clip.w - ox) / t) - 1;
      const r0 = Math.floor((clip.y - oy) / t);
      const r1 = Math.ceil((clip.y + clip.h - oy) / t) - 1;
      const pdfClip = toPdf(g, clip);
      for (let r = r0; r <= r1; r++) {
        for (let c = c0; c <= c1; c++) {
          const tileRect = { x: ox + c * t - pad, y: oy + r * t - pad, w: t + 2 * pad, h: t + 2 * pad };
          ops.push({ op: "image", image: img.key, ...toPdf(g, tileRect), clip: pdfClip, ...(turn ? { turn: true } : {}) });
        }
      }
      return;
    }
    // Turned half way round, the picture's left reach lands on the right.
    const rect = { x: trim.x - e.l, y: trim.y - e.t, w: trim.w + e.l + e.r, h: trim.h + e.t + e.b };
    ops.push({ op: "image", image: img.key, ...toPdf(g, rect), clip: toPdf(g, clip), ...(turn ? { turn: true } : {}) });
  };

  for (let i = 0; i < items.length; i++) {
    const a = items[i]!;
    let drawClip = a.clip;
    const strips: Rect[] = [];
    if (side === "back") {
      // Prevent rotated-clip anti-aliasing hairlines between touching same-back clips: expand
      // `a.clip` directly when a later same-back clip spans the full edge (and any 2-axis corner
      // is covered by a later slot), otherwise draw a narrow overlap strip bounded strictly to the
      // shared edge segment so nothing ever spills into a margin or blank diagonal slot.
      type Seam = { edge: "l" | "r" | "t" | "b"; fullSpan: boolean; strip: Rect };
      const seams: Seam[] = [];
      for (let j = i + 1; j < items.length; j++) {
        const b = items[j]!;
        if (b.img.key !== a.img.key) continue;
        const y0 = Math.max(a.clip.y, b.clip.y);
        const y1 = Math.min(a.clip.y + a.clip.h, b.clip.y + b.clip.h);
        if (y1 - y0 > 0.02) {
          const fullY = b.clip.y <= a.clip.y + 0.02 && b.clip.y + b.clip.h >= a.clip.y + a.clip.h - 0.02;
          const inA = Math.min(LAP, a.clip.w);
          const intoB = Math.min(LAP, b.clip.w);
          if (near(a.clip.x + a.clip.w, b.clip.x) && (a.img.tileMm || a.trim.x + a.trim.w + a.e.r >= a.clip.x + a.clip.w + intoB - 0.01)) {
            seams.push({ edge: "r", fullSpan: fullY, strip: { x: a.clip.x + a.clip.w - inA, y: y0, w: inA + intoB, h: y1 - y0 } });
          }
          if (near(b.clip.x + b.clip.w, a.clip.x) && (a.img.tileMm || a.trim.x - a.e.l <= a.clip.x - intoB + 0.01)) {
            seams.push({ edge: "l", fullSpan: fullY, strip: { x: a.clip.x - intoB, y: y0, w: intoB + inA, h: y1 - y0 } });
          }
        }
        const x0 = Math.max(a.clip.x, b.clip.x);
        const x1 = Math.min(a.clip.x + a.clip.w, b.clip.x + b.clip.w);
        if (x1 - x0 > 0.02) {
          const fullX = b.clip.x <= a.clip.x + 0.02 && b.clip.x + b.clip.w >= a.clip.x + a.clip.w - 0.02;
          const inA = Math.min(LAP, a.clip.h);
          const intoB = Math.min(LAP, b.clip.h);
          if (near(a.clip.y + a.clip.h, b.clip.y) && (a.img.tileMm || a.trim.y + a.trim.h + a.e.b >= a.clip.y + a.clip.h + intoB - 0.01)) {
            seams.push({ edge: "b", fullSpan: fullX, strip: { x: x0, y: a.clip.y + a.clip.h - inA, w: x1 - x0, h: inA + intoB } });
          }
          if (near(b.clip.y + b.clip.h, a.clip.y) && (a.img.tileMm || a.trim.y - a.e.t <= a.clip.y - intoB + 0.01)) {
            seams.push({ edge: "t", fullSpan: fullX, strip: { x: x0, y: a.clip.y - intoB, w: x1 - x0, h: intoB + inA } });
          }
        }
      }
      let exL = seams.some((s) => s.edge === "l" && s.fullSpan) ? LAP : 0;
      let exR = seams.some((s) => s.edge === "r" && s.fullSpan) ? LAP : 0;
      let exT = seams.some((s) => s.edge === "t" && s.fullSpan) ? LAP : 0;
      let exB = seams.some((s) => s.edge === "b" && s.fullSpan) ? LAP : 0;
      const coveredLater = (corner: Rect) => {
        for (let k = i + 1; k < items.length; k++) {
          if (rectInside(corner, items[k]!.clip)) return true;
        }
        return false;
      };
      // If expanding both X and Y would add a diagonal corner not covered by any later slot, demote
      // the Y edge expansion to its bounded horizontal strip so nothing leaks into an empty slot.
      if (exT && ((exL && !coveredLater({ x: a.clip.x - exL, y: a.clip.y - exT, w: exL, h: exT })) || (exR && !coveredLater({ x: a.clip.x + a.clip.w, y: a.clip.y - exT, w: exR, h: exT })))) {
        exT = 0;
      }
      if (exB && ((exL && !coveredLater({ x: a.clip.x - exL, y: a.clip.y + a.clip.h, w: exL, h: exB })) || (exR && !coveredLater({ x: a.clip.x + a.clip.w, y: a.clip.y + a.clip.h, w: exR, h: exB })))) {
        exB = 0;
      }
      if (exL || exR || exT || exB) {
        drawClip = { x: a.clip.x - exL, y: a.clip.y - exT, w: a.clip.w + exL + exR, h: a.clip.h + exT + exB };
      }
      const handled = (edge: Seam["edge"]) => (edge === "l" && exL > 0) || (edge === "r" && exR > 0) || (edge === "t" && exT > 0) || (edge === "b" && exB > 0);
      for (const seam of seams) {
        if (!handled(seam.edge)) strips.push(seam.strip);
      }
    }
    emitClip(a.img, a.trim, drawClip, a.e);
    for (const strip of strips) emitClip(a.img, a.trim, strip, a.e);
  }
  return ops;
}

function guideOps(g: Grid, s: PrintSettings, slots: number[], side: "front" | "back", avoid?: Rect | Rect[]): PdfOp[] {
  const color = rgb(s.guideColor);
  const dash = s.guideStyle === "dashed" ? [3, 2] : undefined;
  return guideLines(g, s, slots, side, avoid).map((l) => ({
    op: "line" as const,
    x1: pt(l.x1),
    y1: pt(g.pageH - l.y1),
    x2: pt(l.x2),
    y2: pt(g.pageH - l.y2),
    width: s.guideWidth,
    color,
    dash,
  }));
}

/** A margin this wide, mm, holds a label clear of the cards and of most printers' unprintable edge. */
const LABEL_ROOM = 7;
/** Unprintable strip along each paper edge on bordered inkjets (Epson ET-8550: 3 mm), plus slack. */
const PRINTER_EDGE = 3.5;

/** Fit `text` into `room` mm at `size` pt using actual Helvetica glyph widths; null when too narrow. */
function fitLabel(text: string, size: number, room: number): string | null {
  if (room <= 0) return null;
  if (helveticaWidth(text, size) <= room) return text;
  const ellipsis = "...";
  const dotsW = helveticaWidth(ellipsis, size);
  if (dotsW >= room) return null;
  const chars = [...text];
  let w = 0;
  let cut = 0;
  for (let i = 0; i < chars.length; i++) {
    const cw = helveticaWidth(chars[i]!, size);
    if (w + cw + dotsW > room) break;
    w += cw;
    cut = i + 1;
  }
  const head = chars.slice(0, cut).join("").trimEnd();
  return head.length >= 4 ? `${head}${ellipsis}` : null;
}

export interface LabelFitOptions {
  /** Prefix (such as active print offsets) that should stay untruncated by preferring wider margins, smaller text, or compact wording. */
  mustFit?: string;
  /** Compact full label used if `mustFit` cannot fit even on the widest available margin at 5.5 pt. */
  compactText?: string;
  /** Compact prefix corresponding to `compactText`. */
  compactMustFit?: string;
}

interface LabelCandidate {
  span: number;
  make: (fitted: string, size: number) => PdfOp;
  /** Runs along the top or bottom margin (not up a side). */
  horizontal?: boolean;
}

/** Where a second label may go: clear of the boxes already taken, along the top or bottom first. */
export interface LabelPlacement {
  exclude?: Rect[];
  horizontalFirst?: boolean;
}

function placeable(g: Grid, candidates: LabelCandidate[], text: string, place?: LabelPlacement): LabelCandidate[] {
  if (!place) return candidates;
  const exclude = place.exclude ?? [];
  const clear = candidates.filter((c) => {
    const probe = c.make(fitLabel(text, 7, c.span) ?? text, 7);
    return probe.op !== "text" || !exclude.some((r) => overlapsRect(labelTextBox(g, probe), r));
  });
  return place.horizontalFirst ? [...clear.filter((c) => c.horizontal), ...clear.filter((c) => !c.horizontal)] : clear;
}

function pickLabelOp(candidates: LabelCandidate[], text: string, opts?: LabelFitOptions): PdfOp[] {
  if (!candidates.length) return [];
  const tryAt = (c: LabelCandidate, full: string, size: number, must?: string): PdfOp[] | null => {
    const fitted = fitLabel(full, size, c.span);
    if (!fitted) return null;
    if (must && !fitted.startsWith(must)) return null;
    return [c.make(fitted, size)];
  };
  if (!opts?.mustFit) {
    for (const c of candidates) {
      const hit = tryAt(c, text, 7);
      if (hit) return hit;
    }
    return [];
  }
  const must = opts.mustFit;
  // 1. Prefer the first margin where the entire label fits untruncated at 7 pt.
  for (const c of candidates) {
    if (helveticaWidth(text, 7) <= c.span) {
      const hit = tryAt(c, text, 7, must);
      if (hit) return hit;
    }
  }
  // 2. Next, prefer the first margin where the fitted label preserves `must` completely at 7 pt.
  for (const c of candidates) {
    const hit = tryAt(c, text, 7, must);
    if (hit) return hit;
  }
  // 3. Otherwise try the widest eligible margin at slightly smaller sizes down to 5.5 pt.
  const widest = candidates.reduce((best, c) => (c.span > best.span ? c : best));
  for (const sz of [6.5, 6, 5.5]) {
    const hit = tryAt(widest, text, sz, must);
    if (hit) return hit;
  }
  // 4. Fall back to compact offset wording before ever truncating active offsets.
  if (opts.compactText && opts.compactMustFit) {
    for (const c of candidates) {
      if (helveticaWidth(opts.compactText, 7) <= c.span) {
        const hit = tryAt(c, opts.compactText, 7, opts.compactMustFit);
        if (hit) return hit;
      }
    }
    for (const c of candidates) {
      const hit = tryAt(c, opts.compactText, 7, opts.compactMustFit);
      if (hit) return hit;
    }
    for (const sz of [6.5, 6, 5.5]) {
      const hit = tryAt(widest, opts.compactText, sz, opts.compactMustFit);
      if (hit) return hit;
    }
  }
  return tryAt(widest, opts.compactText ?? text, 5.5) ?? tryAt(widest, text, 7) ?? [];
}

/**
 * The page's label: the project's name, which sheet and which side, small in the bottom margin,
 * or reading up the left one when the bottom is too tight (Letter's 3 × 3 leaves 4.7 mm there and
 * 10 mm at the sides), then top or right if needed. Left off when none has room. `avoid`: a margin
 * the feed note holds; `noteBox`: the feed note's box on SCM fronts.
 */
export function labelOps(
  g: Grid,
  s: PrintSettings,
  text: string,
  side: "front" | "back",
  avoid?: FeedEdge,
  noteBox?: Rect,
  fitOpts?: LabelFitOptions,
  place?: LabelPlacement,
): PdfOp[] {
  if (!s.pageLabels || !g.perPage) return [];
  if (side === "front" && s.registration === "scm") return scmLabelOps(g, s, text, noteBox, fitOpts, place);
  // Margin bounds in physical paper coordinates: on backs, account for backOuterBleed AND backRotate.
  const cells = printedAreasOnPaper(g, s, side);
  const bottom = g.pageH - Math.max(...cells.map((c) => c.y + c.h));
  const left = Math.min(...cells.map((c) => c.x));
  const top = Math.min(...cells.map((c) => c.y));
  const right = g.pageW - Math.max(...cells.map((c) => c.x + c.w));
  const color: [number, number, number] = [0.45, 0.45, 0.45];
  // Clear of the registration marks' corners (and on custom Silhouette fronts with cleared corners,
  // unconditionally clear of the corner-clearing squares so label text never enters the optical scan zone,
  // even on small custom sheets).
  const baseFrom = s.registration === "none" ? 8 : s.registration === "scm" ? scmReach(s) + 3 : s.registrationInset + activeRegistrationLength(s) + 3;
  const clearZone =
    side === "front" && s.registration === "silhouette" && s.scmClearCorners
      ? Math.min(Math.max(SCM_CLEAR_ZONE, s.registrationInset + activeRegistrationLength(s) + 2), g.pageW / 2, g.pageH / 2) + 2
      : 0;
  const from = Math.max(baseFrom, clearZone);
  const hOf = (sz: number) => (sz * 25.4) / 72;
  // Halfway across the margin, pushed inward past PRINTER_EDGE so bordered printers never clip the label.
  const at = (depth: number, sz: number) => Math.max(depth / 2, PRINTER_EDGE + hOf(sz) / 2);
  // Keep back margin labels square to the physical paper even when `backRotate` turns the card backs.
  const fixed = side === "back" && s.backRotate !== 0 ? { unrotated: true as const } : {};
  // On hand-flipped landscape fronts (`turnedToPortrait`), layout x = 0 is the physical trailing
  // end of Page 1 (with the ■ and └ marks): reserve the trailing 1.5-inch (38.1 mm) zone out of the
  // horizontal span BEFORE fitting text and anchor toward the leading end so even 200-char titles
  // never spill back into the trailing zone.
  const leadAlign = side === "front" && turnedToPortrait(g, s);
  const tailClear = TRAILING_EDGE_ZONE_MM + 0.4;
  const hRight = g.pageW - from;
  const hLeft = leadAlign ? Math.max(from, tailClear) : from;
  const hSpan = hRight - hLeft;
  const hx = (t: string, sz: number) => (leadAlign ? Math.max(hLeft, hRight - helveticaWidth(t, sz)) : hLeft);
  const lx = (sz: number) => (leadAlign ? Math.max(at(left, sz), tailClear + hOf(sz)) : at(left, sz));
  const eligible = (depth: number, span: number) => depth >= LABEL_ROOM && at(depth, 7) + hOf(7) / 2 <= depth - 0.5 && span > 20;
  const leftEligible = eligible(left, g.pageH - 2 * from) && (!leadAlign || lx(7) + hOf(7) / 2 <= left - 0.5);
  const rightEligible = eligible(right, g.pageH - 2 * from) && (!leadAlign || g.pageW - at(right, 7) - hOf(7) >= tailClear);
  const candidates: LabelCandidate[] = [];
  const pushBottom = () => {
    if (avoid !== "bottom" && eligible(bottom, hSpan)) {
      candidates.push({ span: hSpan, horizontal: true, make: (t, sz) => ({ op: "text", x: pt(hx(t, sz)), y: pt(at(bottom, sz)) - sz / 3, size: sz, text: t, color, ...fixed }) });
    }
  };
  const pushTop = () => {
    if (avoid !== "top" && eligible(top, hSpan)) {
      candidates.push({ span: hSpan, horizontal: true, make: (t, sz) => ({ op: "text", x: pt(hx(t, sz)), y: pt(g.pageH - at(top, sz)) - sz / 3, size: sz, text: t, color, ...fixed }) });
    }
  };
  const pushLeft = () => {
    if (avoid !== "left" && leftEligible) {
      candidates.push({ span: g.pageH - 2 * from, make: (t, sz) => ({ op: "text", x: pt(lx(sz)) + sz / 3, y: pt(from), size: sz, text: t, color, up: true, ...fixed }) });
    }
  };
  const pushRight = () => {
    if (avoid !== "right" && rightEligible) {
      candidates.push({ span: g.pageH - 2 * from, make: (t, sz) => ({ op: "text", x: pt(g.pageW - at(right, sz)) + sz / 3, y: pt(from), size: sz, text: t, color, up: true, ...fixed }) });
    }
  };
  // When cards are shifted downward on the front (`top` noticeably deeper than `bottom`), prefer
  // the open top margin over squeezing text into the narrowed bottom margin near mark/cut-test lines.
  const preferTop = side === "front" && top > bottom + 2;
  if (preferTop) pushTop();
  else pushBottom();
  if (leadAlign) pushRight();
  else pushLeft();
  if (preferTop) pushBottom();
  else pushTop();
  if (leadAlign) pushLeft();
  else pushRight();
  // If the feed note occupies a deep margin (e.g. a shifted sheet whose only deep margin is the
  // bottom) and has clean space between the cards and `noteBox`, offer it as a fallback band so
  // sheet labels and active offsets are never dropped while staying clear of both cards and note.
  if (avoid && noteBox) {
    const h7 = hOf(7);
    const minBand = h7 + 2.5;
    if (avoid === "bottom" && hSpan > 20) {
      const cardsBottom = g.pageH - bottom;
      const hi = Math.min(noteBox.y - 1.2, g.pageH - PRINTER_EDGE - h7 / 2);
      const lo = cardsBottom + 1.2;
      if (hi - lo >= minBand) {
        const midY = (lo + hi) / 2;
        candidates.push({ span: hSpan, horizontal: true, make: (t, sz) => ({ op: "text", x: pt(hx(t, sz)), y: pt(g.pageH - midY) - sz / 3, size: sz, text: t, color, ...fixed }) });
      }
    } else if (avoid === "top" && hSpan > 20) {
      const lo = Math.max(noteBox.y + noteBox.h + 1.2, PRINTER_EDGE + h7 / 2);
      const hi = top - 1.2;
      if (hi - lo >= minBand) {
        const midY = (lo + hi) / 2;
        candidates.push({ span: hSpan, horizontal: true, make: (t, sz) => ({ op: "text", x: pt(hx(t, sz)), y: pt(g.pageH - midY) - sz / 3, size: sz, text: t, color, ...fixed }) });
      }
    } else if (avoid === "left" && g.pageH - 2 * from > 20) {
      const lo = Math.max(noteBox.x + noteBox.w + 1.2, PRINTER_EDGE + h7 / 2, leadAlign ? tailClear + h7 : 0);
      const hi = left - 1.2;
      if (hi - lo >= minBand) {
        const midX = (lo + hi) / 2;
        candidates.push({ span: g.pageH - 2 * from, make: (t, sz) => ({ op: "text", x: pt(midX) + sz / 3, y: pt(from), size: sz, text: t, color, up: true, ...fixed }) });
      }
    } else if (avoid === "right" && g.pageH - 2 * from > 20) {
      const lo = Math.max(g.pageW - right + 1.2, leadAlign ? tailClear + h7 : 0);
      const hi = Math.min(noteBox.x - 1.2, g.pageW - PRINTER_EDGE - h7 / 2);
      if (hi - lo >= minBand) {
        const midX = (lo + hi) / 2;
        candidates.push({ span: g.pageH - 2 * from, make: (t, sz) => ({ op: "text", x: pt(midX) + sz / 3, y: pt(from), size: sz, text: t, color, up: true, ...fixed }) });
      }
    }
  }
  return pickLabelOp(placeable(g, candidates, text, place), text, fitOpts);
}

export function markOps(g: Grid, s: PrintSettings): PdfOp[] {
  return registrationMarks(g, s).marks.map((m) => ({ op: "rect" as const, ...toPdf(g, m), color: [0, 0, 0] as [number, number, number] }));
}

const overlapsRect = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/**
 * The label on a Silhouette Card Maker front, as Bryan's v6 sheet had one (8 Dec 2026): in a
 * margin between the marks, its run kept out of the corner squares (SCM_CLEAR_ZONE, which hold the
 * marks and the cleared corners), out of a Cameo 5 Alpha's scan bands and away from the feed
 * note: along the top first, then the bottom, then up the right or left side. Left off when no
 * margin is clear.
 */
function scmLabelOps(g: Grid, s: PrintSettings, text: string, note?: Rect, fitOpts?: LabelFitOptions, place?: LabelPlacement): PdfOp[] {
  const cells = Array.from({ length: g.perPage }, (_, i) => printedArea(g, s, i, "front", s.bleed));
  const top = Math.min(...cells.map((c) => c.y));
  const bottom = g.pageH - Math.max(...cells.map((c) => c.y + c.h));
  const left = Math.min(...cells.map((c) => c.x));
  const right = g.pageW - Math.max(...cells.map((c) => c.x + c.w));
  const found = scmFor(s);
  const bands = s.scmMarks === 4 && "layout" in found ? scmAlphaBands(g.pageW, g.pageH, s, found.layout.length) : [];
  const run = SCM_CLEAR_ZONE + 2;
  const color: [number, number, number] = [0.45, 0.45, 0.45];
  const hOf = (sz: number) => (sz * 25.4) / 72;
  const h7 = hOf(7);
  // Each margin: its depth, and the strip the label would take (pushed inward past PRINTER_EDGE).
  const at = (depth: number, sz: number) => Math.max(depth / 2, PRINTER_EDGE + hOf(sz) / 2);
  const leadAlign = turnedToPortrait(g, s);
  const tailClear = TRAILING_EDGE_ZONE_MM + 0.4;
  const hRight = g.pageW - run;
  const hLeft = leadAlign ? Math.max(run, tailClear) : run;
  const hSpan = hRight - hLeft;
  const hx = (t: string, sz: number) => (leadAlign ? Math.max(hLeft, hRight - helveticaWidth(t, sz)) : hLeft);
  const lx = (sz: number) => (leadAlign ? Math.max(at(left, sz), tailClear + hOf(sz)) : at(left, sz));
  const sides = [
    { ok: true, room: top, atDepth: at(top, 7), span: hSpan, strip: { x: hLeft, y: at(top, 7) - h7, w: hSpan, h: 2 * h7 }, make: (t: string, sz: number): PdfOp => ({ op: "text", x: pt(hx(t, sz)), y: pt(g.pageH - at(top, sz)) - sz / 3, size: sz, text: t, color }) },
    { ok: true, room: bottom, atDepth: at(bottom, 7), span: hSpan, strip: { x: hLeft, y: g.pageH - at(bottom, 7) - h7, w: hSpan, h: 2 * h7 }, make: (t: string, sz: number): PdfOp => ({ op: "text", x: pt(hx(t, sz)), y: pt(at(bottom, sz)) - sz / 3, size: sz, text: t, color }) },
    { ok: !leadAlign || g.pageW - at(right, 7) - h7 >= tailClear, room: right, atDepth: at(right, 7), span: g.pageH - 2 * run, strip: { x: g.pageW - at(right, 7) - h7, y: run, w: 2 * h7, h: g.pageH - 2 * run }, make: (t: string, sz: number): PdfOp => ({ op: "text", x: pt(g.pageW - at(right, sz)) + sz / 3, y: pt(run), size: sz, text: t, color, up: true }) },
    { ok: true, room: left, atDepth: lx(7), span: g.pageH - 2 * run, strip: { x: lx(7) - h7, y: run, w: 2 * h7, h: g.pageH - 2 * run }, make: (t: string, sz: number): PdfOp => ({ op: "text", x: pt(lx(sz)) + sz / 3, y: pt(run), size: sz, text: t, color, up: true }) },
  ];
  const candidates: LabelCandidate[] = [];
  for (const m of sides) {
    if (!m.ok || m.room < LABEL_ROOM || m.atDepth + h7 / 2 > m.room - 0.5 || m.span <= 20) continue;
    if (bands.some((b) => overlapsRect(m.strip, b)) || (note && overlapsRect(m.strip, note))) continue;
    if (place?.exclude?.some((r) => overlapsRect(m.strip, r))) continue;
    candidates.push({ span: m.span, make: m.make });
  }
  return pickLabelOp(candidates, text, fitOpts);
}

/** The fronts' corners left white around Silhouette Card Maker's marks (cornerClearing), over the cards and under the marks. */
function clearOps(g: Grid, s: PrintSettings): PdfOp[] {
  const c = cornerClearing(g, s);
  if (!c) return [];
  const white: [number, number, number] = [1, 1, 1];
  return c.zones.map((z) => ({ op: "fillAround" as const, area: toPdf(g, z), keep: c.keep.map((k) => ({ ...toPdf(g, k), r: pt(k.r) })), color: white }));
}

// The PDF turns this whole layer with the pictures. Leave the scan side free of
// margin ticks and fixed paper labels, which could otherwise cross a shifted mark.
function backRegistrationOps(g: Grid, s: PrintSettings): PdfOp[] {
  const move = <T extends { x: number; y: number }>(r: T) => ({
    ...r, x: r.x + pt(s.backOffsetX), y: r.y - pt(s.backOffsetY),
  });
  return [
    ...clearOps(g, s).map((op) => op.op === "fillAround" ? { ...op, area: move(op.area), keep: op.keep.map(move) } : op),
    ...markOps(g, s).map((op) => op.op === "rect" ? move(op) : op),
  ];
}

/** The note on a page whose opposite side follows (feedNote): how to turn it, turned by hand with an arrow either side pointing at the end that goes in first. */
export function noteOps(g: Grid, s: PrintSettings, text: string, side: "front" | "back" = "front"): PdfOp[] {
  const n = feedNote(g, s, text, side);
  if (!n) return [];
  // Helvetica's capitals stand 0.718 of the size above the line and a comma reaches 0.147 below:
  // all of it inside the band the note has, its middle `centre` from the edge.
  const ink = (size: number) => (0.865 * size * 25.4) / 72;
  let size = Math.min(9, Math.floor((4 * 2 * n.half) / ink(1)) / 4);
  while (size > 5 && helveticaWidth(text, size) > n.room) size -= 0.25;
  const w = helveticaWidth(text, size);
  // Too long for the end even at 5 pt: left off rather than run into the guides and marks.
  if (w > n.room) return [];
  const black: [number, number, number] = [0, 0, 0];
  const shift = (0.2855 * size * 25.4) / 72;
  const base = n.centre - shift;
  const t = n.arrow;
  const gap = 4 + t;
  // Back feed notes stay square to the physical paper even when `backRotate` turns the card backs.
  const fixed = side === "back" && s.backRotate !== 0 ? { unrotated: true as const } : {};
  if (n.edge === "left" || n.edge === "right") {
    const mid = g.pageH / 2;
    if (turnedToPortrait(g, s)) {
      // Reading down the edge, so the page turned upright reads it left to right along its bottom
      // (the left edge) or its top (the right one). The arrows point off the paper.
      const x = n.edge === "left" ? n.centre : g.pageW - n.centre;
      const off = n.edge === "left" ? -t : t;
      const arrow = (y: number): PdfOp => ({ op: "poly", points: [[pt(x - off), pt(g.pageH - (y - t))], [pt(x - off), pt(g.pageH - (y + t))], [pt(x + off), pt(g.pageH - y)]], color: black, ...fixed });
      const said: PdfOp = { op: "text", x: pt(x - shift), y: pt(g.pageH - (mid - w / 2)), size, text, color: black, down: true, ...fixed };
      return t ? [said, arrow(mid - w / 2 - gap), arrow(mid + w / 2 + gap)] : [said];
    }
    // Duplex fallback along the left margin when the bottom is too tight or inside an Alpha scan band.
    return [{ op: "text", x: pt(n.centre + shift), y: pt(mid - w / 2), size, text, color: black, up: true, ...fixed }];
  }
  if (n.edge === "top") {
    const mid = g.pageW / 2;
    const y = g.pageH - n.centre;
    const arrow = (x: number): PdfOp => ({ op: "poly", points: [[pt(x - t), pt(y - t)], [pt(x + t), pt(y - t)], [pt(x), pt(y + t)]], color: black, ...fixed });
    const said: PdfOp = { op: "text", x: pt(mid - w / 2), y: pt(y - shift), size, text, color: black, ...fixed };
    return t ? [said, arrow(mid - w / 2 - gap), arrow(mid + w / 2 + gap)] : [said];
  }
  const mid = g.pageW / 2;
  const arrow = (x: number): PdfOp => ({ op: "poly", points: [[pt(x - t), pt(n.centre + t)], [pt(x + t), pt(n.centre + t)], [pt(x), pt(n.centre - t)]], color: black, ...fixed });
  const said: PdfOp = { op: "text", x: pt(mid - w / 2), y: pt(base), size, text, color: black, ...fixed };
  return t ? [said, arrow(mid - w / 2 - gap), arrow(mid + w / 2 + gap)] : [said];
}

/** Bounding box (mm from page top-left, padded 1 mm) of a placed margin label text op. */
function labelTextBox(g: Grid, op: Extract<PdfOp, { op: "text" }>): Rect {
  const w = helveticaWidth(op.text, op.size);
  const h = (op.size * 25.4) / 72;
  const x = (op.x * 25.4) / 72;
  const y = g.pageH - (op.y * 25.4) / 72;
  const pad = 1;
  if (op.up) return { x: x - h - pad, y: y - w - pad, w: h + 2 * pad, h: w + 2 * pad };
  if (op.down) return { x: x - pad, y: y - pad, w: h + 2 * pad, h: w + 2 * pad };
  return { x: x - pad, y: y - h - pad, w: w + 2 * pad, h: h + 2 * pad };
}

/**
 * The margin text and arrows drawn on one side of a sheet (label + turn-over feed note), in the
 * PDF's pre-wrap coordinates. Shared by `sheetPages` and the on-screen `SheetPreview`, so the
 * preview shows the exact label, feed note, arrows and clipped cut guides the PDF prints.
 */
export function sheetChrome(
  p: PrintProject,
  placed: Placed[],
  side: "front" | "back",
  opts: { sheet: number; total: number; mode: PrintMode; backPage?: number; frontPage?: number; made?: string; pairSplitBacks?: SplitBackPairing; about?: SheetAbout; /** Where neither label line may go. */ exclude?: Rect[] },
): { label: PdfOp[]; labelBox?: Rect; labelBoxes: Rect[]; note: PdfOp[]; noteBox?: Rect } {
  const s = p.settings;
  const g = grid(s);
  const found = s.registration === "scm" ? scmFor(s) : null;
  const layout = found && "layout" in found ? `template ${found.template.replace(/\.studio3$/, "")}, ${s.scmMarks} marks` : `${g.cols} × ${g.rows}`;
  const sheetWords = `sheet ${opts.sheet + 1} of ${Math.max(1, opts.total)}`;
  const twoSidedTag = s.dfcOwnSheet && placed.length > 0 && placed.every((pl) => isTwoSidedDfc(pl, s));
  const sideLabel = side === "front" ? (twoSidedTag ? "fronts (two-sided)" : "fronts") : twoSidedTag ? "backs (two-sided)" : "backs";
  const offsets = sheetOffsetsWords(s, side);
  const compactOffsets = offsets ? sheetOffsetsCompact(s, side) : "";
  // When any offset (grid shift, cut offset, or back alignment) is active, lead the sheet's label
  // with it so a long project title truncates before the offsets and any printed sheet records
  // exactly what produced it.
  const labelText = (
    offsets
      ? [offsets, sheetWords, sideLabel, opts.made, p.name]
      : [p.name, opts.made, sheetWords, sideLabel, layout]
  )
    .filter(Boolean)
    .join(", ");
  const compactLabelText = compactOffsets ? [compactOffsets, sheetWords, sideLabel, opts.made, p.name].filter(Boolean).join(", ") : undefined;
  // Both sides carry turn-over directions so whichever side prints first says how to feed the other.
  const target =
    side === "back"
      ? opts.mode === "duplex"
        ? `PAGE ${opts.frontPage ?? 1}`
        : "FRONTS"
      : opts.mode === "duplex"
        ? `PAGE ${opts.backPage ?? 2}`
        : placed.some((pl) => pictureAt(p, pl, "back", opts))
          ? "BACKS"
          : null;
  const noteText = target ? `${target}: ${feedWords(s)}` : null;
  const fn = noteText ? feedNote(g, s, noteText, side) : null;
  const note = fn && noteText ? noteOps(g, s, noteText, side) : [];
  const noteBox = note.length ? fn!.box : undefined;
  const fitOpts: LabelFitOptions | undefined = offsets ? { mustFit: offsets, compactText: compactLabelText, compactMustFit: compactOffsets } : undefined;
  const first = labelOps(g, s, labelText, side, note.length ? fn!.edge : undefined, noteBox, fitOpts, opts.exclude?.length ? { exclude: opts.exclude } : undefined);
  const firstLabel = first.find((o): o is Extract<PdfOp, { op: "text" }> => o.op === "text");
  const labelBox = firstLabel ? labelTextBox(g, firstLabel) : undefined;
  // The second line: every setting the side was made with, in another margin.
  const settingsText = sheetSettingsWords(s, side, opts.about);
  const settings = labelOps(g, s, settingsText, side, note.length ? fn!.edge : undefined, noteBox, settingsFit(s, side, opts.about), {
    exclude: [labelBox, noteBox, ...(opts.exclude ?? [])].filter((r): r is Rect => !!r),
    horizontalFirst: true,
  });
  const label = [...first, ...settings];
  const labelBoxes = label.filter((o): o is Extract<PdfOp, { op: "text" }> => o.op === "text").map((o) => labelTextBox(g, o));
  return { label, labelBox, labelBoxes, note, noteBox };
}

/**
 * The PDF pages for a print: fronts only, each front page then its back (for a duplex printer),
 * or the backs alone. `pages` limits it to those front pages (0-based). A face whose picture
 * isn't `prepared` is left blank; check `missingFaces` first.
 */
export function sheetPages(
  p: PrintProject,
  mode: PrintMode,
  prepared: (ref: ImageRef) => Prepared | null,
  pages?: number[],
  made?: string,
  opts?: SheetOptions,
): PdfPage[] {
  const s = p.settings;
  const g = grid(s);
  const all = paginate(p.cards, s, g);
  const chosen = pages ? pages.filter((i) => i >= 0 && i < all.length).map((i) => all[i]!) : all;
  // Turned over by hand, a landscape layout prints on portrait pages, as the paper goes in.
  const size = { width: pt(g.pageW), height: pt(g.pageH), ...(turnedToPortrait(g, s) ? { portrait: true } : {}) };
  const frontMarks = mode === "fronts" || opts?.cutMarks !== "back";
  const backCut = mode !== "fronts" && (opts?.cutMarks === "back" || opts?.cutMarks === "both") ? backCutLayout(s, []).settings : null;
  if (backCut) {
    const issue = backMarkProblem(s);
    if (issue) throw new Error(issue);
  }
  const out: PdfPage[] = [];
  const numbers = pages ? pages.filter((i) => i >= 0 && i < all.length) : all.map((_, i) => i);
  chosen.forEach((placed, n) => {
    const slots = placed.map((pl) => pl.slot);
    const sheet = numbers[n] ?? n;
    if (mode !== "backs") {
      const chrome = sheetChrome(p, placed, "front", { sheet, total: all.length, mode, backPage: out.length + 2, made, pairSplitBacks: opts?.pairSplitBacks, about: opts?.about });
      const frontAvoid = [chrome.noteBox, ...chrome.labelBoxes].filter((r): r is Rect => !!r);
      out.push({
        ...size,
        ops: [
          ...cardOps(g, s, placed, "front", (pl) => pictureAt(p, pl, "front", opts), prepared),
          ...(frontMarks ? clearOps(g, s) : []),
          ...guideOps(g, s, slots, "front", frontAvoid),
          ...(frontMarks ? markOps(g, s) : []),
          ...chrome.label,
          ...chrome.note,
        ],
      });
    }
    if (mode !== "fronts") {
      const chrome = sheetChrome(p, placed, "back", { sheet, total: all.length, mode, frontPage: out.length, made, pairSplitBacks: opts?.pairSplitBacks, about: opts?.about });
      const rawAvoid = [chrome.noteBox, ...chrome.labelBoxes].filter((r): r is Rect => !!r);
      const backAvoid = s.backRotate ? rawAvoid.map((r) => turnedBox(r, { x: g.pageW / 2, y: g.pageH / 2 }, -s.backRotate)) : rawAvoid;
      out.push({
        ...size,
        ops: [
          ...cardOps(g, s, placed, "back", (pl) => pictureAt(p, pl, "back", opts), prepared),
          ...(backCut
            ? backRegistrationOps(g, backCut)
            : [...guideOps(g, s, slots, "back", backAvoid), ...chrome.label, ...chrome.note]),
        ],
        ...(s.backRotate ? { rotate: s.backRotate } : {}),
      });
    }
  });
  return out;
}

/** How far each side of the cut-test scales reaches from the printed card edge, and its steps, mm. */
export const CUT_TEST_REACH = 2.5;
export const CUT_TEST_STEP = 0.5;
/** Half a cut-test scale's lines, mm. */
const CUT_TEST_HALF = 4;
/** The cut scales' 0 line. */
const CUT_RED: [number, number, number] = [0.85, 0.05, 0.05];

/** One scale on the cut test sheet: across a card's edge, where the cut should cross its red 0. */
export interface CutTestScale {
  /** The card's number as printed in its top left corner: its slot's place on the full sheet, from 1, whichever slots are cut. */
  card: number;
  /** Its front slot (0-based, row by row). */
  slot: number;
  edge: "top" | "bottom" | "left" | "right";
  /** "x" scales (across a card's sides) read R and L; "y" scales (across its top and bottom) read D and U. */
  reads: "x" | "y";
  /** Where the printed card edge crosses the scale's middle (its red 0), mm on the page as laid out. */
  at: { x: number; y: number };
  /** The scale with its numbers and letters, so nothing else prints on it. */
  box: Rect;
  /** Where the turn-over note prints on the calibration sheet's front, which leaves this scale off. */
  underNote?: boolean;
}

/** Places along an edge to try for a scale, as fractions of a card's top or left side (its bottom and right side are tried from their other end). */
export const EDGE_SCALE_PLACES = [0.35, 0.25, 0.2, 0.75, 0.8];

/** What an edge scale covers, numbers and letters included, mm. */
export function edgeScaleBox(at: { x: number; y: number }, reads: "x" | "y"): Rect {
  const far = CUT_TEST_REACH + 1.2;
  return reads === "x"
    ? { x: at.x - far - 1.5, y: at.y - CUT_TEST_HALF - 2.5, w: 2 * (far + 1.5), h: 2 * CUT_TEST_HALF + 4 }
    : { x: at.x - CUT_TEST_HALF - 2.5, y: at.y - far - 1.5, w: 2 * CUT_TEST_HALF + 4, h: 2 * (far + 1.5) };
}

/** Where a scale goes along one edge of a card, at `f` of the way (from the far end on its bottom and right side, so neighbours in tight grids never share one). */
export function edgeScaleAt(t: Rect, edge: CutTestScale["edge"], f: number): { x: number; y: number } {
  if (edge === "top") return { x: t.x + t.w * f, y: t.y };
  if (edge === "bottom") return { x: t.x + t.w * (1 - f), y: t.y + t.h };
  if (edge === "left") return { x: t.x, y: t.y + t.h * f };
  return { x: t.x + t.w, y: t.y + t.h * (1 - f) };
}

/** Edge scales' drawing: 0.5 mm lines across the card's edge, red at 0, numbered every mm and lettered L/R or U/D. */
export function edgeScaleOps(g: Grid, scales: Pick<CutTestScale, "reads" | "at">[]): PdfOp[] {
  const black: [number, number, number] = [0, 0, 0];
  const line = (x1: number, y1: number, x2: number, y2: number, width: number, color: [number, number, number]): PdfOp => ({
    op: "line",
    x1: pt(x1),
    y1: pt(g.pageH - y1),
    x2: pt(x2),
    y2: pt(g.pageH - y2),
    width: pt(width),
    color,
  });
  const centred = (text: string, x: number, y: number, size: number): PdfOp => ({
    op: "text",
    x: pt(x - helveticaWidth(text, size) / 2),
    y: pt(g.pageH - y - (0.72 * size * 25.4) / 72 / 2),
    size,
    text,
    color: black,
  });
  const half = CUT_TEST_HALF;
  const steps = Math.round(CUT_TEST_REACH / CUT_TEST_STEP);
  const far = CUT_TEST_REACH + 1.2;
  const ops: PdfOp[] = [];
  for (const k of scales) {
    const vertical = k.reads === "x";
    const [at, mid] = vertical ? [k.at.x, k.at.y] : [k.at.y, k.at.x];
    for (let i = -steps; i <= steps; i++) {
      const d = i * CUT_TEST_STEP;
      const whole = Math.abs(d - Math.round(d)) < 1e-9;
      const width = i === 0 ? 0.2 : whole ? 0.12 : 0.08;
      const color: [number, number, number] = i === 0 ? CUT_RED : black;
      if (vertical) ops.push(line(at + d, mid - half, at + d, mid + half, width, color));
      else ops.push(line(mid - half, at + d, mid + half, at + d, width, color));
      if (whole && i !== 0) {
        const n = String(Math.abs(Math.round(d)));
        ops.push(vertical ? centred(n, at + d, mid - half - 1.1, 3.5) : centred(n, mid - half - 1, at + d, 3.5));
      }
    }
    if (vertical) ops.push(centred("L", at - far, mid, 5), centred("R", at + far, mid, 5));
    else ops.push(centred("U", mid, at - far, 5), centred("D", mid, at + far, 5));
  }
  return ops;
}

/** How far either side of a card's corner curve its own lines go, mm, as far apart as a scale's. */
const CORNER_REACH = 1;

/**
 * Each card's corners as the cutter should cut them (`radius`, its cut file's): the curve in red,
 * and round it the curves 0.5 and 1 mm inside and outside. The edge scales sit on straight edges,
 * so they can't show a blade dragging through a turn or a curve of the wrong size. The outside
 * curves stop at the card's own square corner, so cards side by side never share one. Nothing for
 * a square corner; a curve that would touch `keepOut` is left out there.
 */
export function cornerCurveOps(g: Grid, trims: Rect[], radius: number, keepOut: Rect[]): PdfOp[] {
  if (radius <= 0) return [];
  const ops: PdfOp[] = [];
  const steps = Math.round(CORNER_REACH / CUT_TEST_STEP);
  for (const t of trims) {
    const r = Math.min(radius, t.w / 2, t.h / 2);
    for (const [sx, sy] of [[-1, -1], [1, -1], [1, 1], [-1, 1]] as const) {
      const c = { x: sx < 0 ? t.x + r : t.x + t.w - r, y: sy < 0 ? t.y + r : t.y + t.h - r };
      for (let i = -steps; i <= steps; i++) {
        const at = r + i * CUT_TEST_STEP;
        if (at <= 0.2) continue;
        // The red one meets the straight edges; the others are short, about the corner's middle.
        const from = i === 0 ? 0 : Math.max(Math.PI / 9, i > 0 ? Math.acos(Math.min(1, r / at)) : 0);
        const span = Math.PI / 2 - 2 * from;
        if (span <= 0) continue;
        const pieces = Math.max(2, Math.ceil(span / (Math.PI / 24)));
        const p = (k: number) => {
          const a = from + (span * k) / pieces;
          return { x: c.x + sx * at * Math.cos(a), y: c.y + sy * at * Math.sin(a) };
        };
        for (let k = 0; k < pieces; k++) {
          const [a, b] = [p(k), p(k + 1)];
          const box = { x: Math.min(a.x, b.x) - 0.06, y: Math.min(a.y, b.y) - 0.06, w: Math.abs(a.x - b.x) + 0.12, h: Math.abs(a.y - b.y) + 0.12 };
          if (keepOut.some((o) => overlapsRect(box, o))) continue;
          ops.push({ op: "line", x1: pt(a.x), y1: pt(g.pageH - a.y), x2: pt(b.x), y2: pt(g.pageH - b.y), width: pt(i === 0 ? 0.12 : 0.08), color: i === 0 ? CUT_RED : [0, 0, 0] });
        }
      }
    }
  }
  return ops;
}

/** What the corners' curves are, for the sheets' words; empty where the cut's corners are square. */
export const cornerWords = (s: PrintSettings): string =>
  cutRadius(s) > 0 ? "At each corner the cut should follow the red curve; the lines round it are 0.5 mm apart." : "";

/** Where nothing goes on a cut test sheet: the marks' clear zones, and the Cameo 5 Alpha's scan bands on 4-mark sheets. */
export function cutTestKeepOut(g: Grid, s: PrintSettings): { marks: Rect[]; bands: Rect[] } {
  const { clear } = registrationMarks(g, s);
  const found = s.registration === "scm" ? scmFor(s) : null;
  const bands = s.registration === "scm" && s.scmMarks === 4 && found && "layout" in found ? scmAlphaBands(g.pageW, g.pageH, s, found.layout.length) : [];
  return { marks: clear, bands };
}

/**
 * The cut test sheet's scales, card by card, each card's top, bottom, left then right. Its side
 * scales sit 35% (left) and 65% (right) down the card and its top and bottom ones 35% and 65%
 * across, so neighbouring cards in tight grids never share one, or nearer the corner where the
 * turn-over note prints on the calibration sheet, whose front has these same scales; a scale that
 * would run into a mark's clear zone or an Alpha scan band is left off.
 */
export function cutTestScales(s: PrintSettings, slots?: number[]): CutTestScale[] {
  const g = grid(s);
  if (g.problem || !g.perPage) return [];
  const skip = new Set(s.skip);
  const active = slots ?? Array.from({ length: g.perPage }, (_, i) => i).filter((i) => !skip.has(i));
  const { trims } = sheetTrims(s, active);
  const { marks, bands } = cutTestKeepOut(g, s);
  const keepOut = [...marks, ...bands];
  const note = feedNote(g, s)?.box;
  const seen = new Set<string>();
  const out: CutTestScale[] = [];
  trims.forEach((t, i) => {
    for (const edge of ["top", "bottom", "left", "right"] as const) {
      const reads = edge === "left" || edge === "right" ? "x" : "y";
      const spots = EDGE_SCALE_PLACES.map((f) => {
        const at = edgeScaleAt(t, edge, f);
        return { at, box: edgeScaleBox(at, reads) };
      }).filter(({ box }) => !keepOut.some((c) => overlapsRect(box, c)) && !out.some((k) => overlapsRect(box, k.box)));
      const clear = spots.find(({ box }) => !note || !overlapsRect(box, note));
      const spot = clear ?? spots[0];
      if (!spot) continue;
      const key = `${reads}${spot.at.x.toFixed(2)},${spot.at.y.toFixed(2)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ card: active[i]! + 1, slot: active[i]!, edge, reads, at: spot.at, box: spot.box, ...(clear ? {} : { underNote: true }) });
    }
  });
  return out;
}

/**
 * The cut-test sheet: registration marks, every card trim as a thin grey line with its number in
 * its top left corner and its cut's curve at each corner (cornerCurveOps), across each card edge a
 * ±2.5 mm scale (0.5 mm lines, red at 0, numbered every 1 mm, lettered L/R or U/D: cutTestScales),
 * and lettered paper-edge gauges in the margins.
 * Photographed before it is cut, the gauges show where the printer put the page on the paper and
 * whether it printed at 100%; cut with this project's cut file (.studio3, .dxf or .svg) and
 * photographed on the mat, where the cut crosses each scale gives the Cut offset (Landed right /
 * Landed down), and readCutTest tells a shift it can cancel from a turn or stretch it can't.
 */
export function cutTestPages(s: PrintSettings, slots?: number[], made?: string, about?: SheetAbout, cutFromBack = false): PdfPage[] {
  const g = grid(s);
  if (g.problem || !g.perPage) return [];
  const { trims } = sheetTrims(s, slots);
  if (!trims.length) return [];
  const unskipped = Array.from({ length: g.perPage }, (_, i) => i).filter((i) => !s.skip.includes(i));
  const ops: PdfOp[] = [];
  const black: [number, number, number] = [0, 0, 0];
  const grey: [number, number, number] = [0.55, 0.55, 0.55];
  const red = CUT_RED;
  const line = (x1: number, y1: number, x2: number, y2: number, width: number, color = black): PdfOp => ({
    op: "line",
    x1: pt(x1),
    y1: pt(g.pageH - y1),
    x2: pt(x2),
    y2: pt(g.pageH - y2),
    width: pt(width),
    color,
  });
  const capH = (size: number) => (0.72 * size * 25.4) / 72;
  const centred = (text: string, x: number, y: number, size: number, color = black): PdfOp => ({
    op: "text",
    x: pt(x - helveticaWidth(text, size) / 2),
    y: pt(g.pageH - y - capH(size) / 2),
    size,
    text,
    color,
  });

  const { marks: markClear, bands: alphaBands } = cutTestKeepOut(g, s);
  const scaleKeepOut = [...markClear, ...alphaBands];
  const scales = cutTestScales(s, slots);
  const gauges = cutTestGauges(s);
  // Where each scale and gauge is drawn, numbers and letters included, so the labels keep off them.
  const scaleBoxes: Rect[] = [...scales.map((k) => k.box), ...gauges.map((x) => paperGaugeBox(g, x))];
  ops.push(...edgeScaleOps(g, scales));

  const radius = cutRadius(s);
  const trimLines = trims.flatMap((t) => {
    const r = Math.min(radius, t.w / 2, t.h / 2);
    return [
      { x1: t.x + r, y1: t.y, x2: t.x + t.w - r, y2: t.y },
      { x1: t.x + r, y1: t.y + t.h, x2: t.x + t.w - r, y2: t.y + t.h },
      { x1: t.x, y1: t.y + r, x2: t.x, y2: t.y + t.h - r },
      { x1: t.x + t.w, y1: t.y + r, x2: t.x + t.w, y2: t.y + t.h - r },
    ];
  });
  for (const seg of clipLines(trimLines, scaleKeepOut, 0.1)) {
    ops.push(line(seg.x1, seg.y1, seg.x2, seg.y2, 0.08, grey));
  }
  ops.push(...cornerCurveOps(g, trims, radius, [...scaleKeepOut, ...scales.map((k) => k.box)]));
  // Each card's number in its top left corner, so a photo of one scale says whose it is.
  // By slot, so a sheet of only some slots numbers them as the reader does.
  trims.forEach((t, i) => {
    const number = String((slots ?? unskipped)[i]! + 1);
    const size = Math.min(11, t.w / 6, t.h / 6);
    const [x, y] = [t.x + Math.min(5, t.w / 8) + helveticaWidth(number, size) / 2, t.y + Math.min(4.2, t.h / 10)];
    const box = { x: x - 3, y: y - 2, w: 6 + helveticaWidth(number, size), h: 4 };
    if (!scaleKeepOut.some((c) => overlapsRect(box, c))) ops.push(centred(number, x, y, size, grey));
  });

  // Word-wrapped words inside a card, clear of all four edge scales and Alpha scan bands; null when they don't fit.
  type Para = { text: string; color: [number, number, number] };
  const wrapInto = (box: Rect | undefined, paras: Para[]): PdfOp[] | null => {
    if (!box) return null;
    const topFloor = Math.max(box.y + 6.5, ...alphaBands.filter((b) => b.y < g.pageH / 2).map((b) => b.y + b.h + 1));
    const botCeil = Math.min(box.y + box.h - 6.5, ...alphaBands.filter((b) => b.y >= g.pageH / 2).map((b) => b.y - 1));
    if (box.w < 30 || botCeil - topFloor < 22) return null;
    const pad = 6.5;
    const innerW = box.w - 2 * pad;
    const innerH = botCeil - topFloor;
    // Down to 3.5 pt, for small custom cards (the words grew on 19 Dec 2026).
    for (let size = 6; size >= 3.5 - 1e-9; size -= 0.25) {
      const lead = (size * 25.4 * 1.35) / 72;
      const lines: { text: string; color: [number, number, number]; gap: number }[] = [];
      let ok = true;
      for (const p of paras) {
        // Settings run "a; b; c": break after the semicolons too, never inside a long run.
        const words = p.text.split(/\s+/);
        let cur = "";
        for (const w of words) {
          const next = cur ? `${cur} ${w}` : w;
          if (helveticaWidth(next, size) <= innerW) {
            cur = next;
          } else {
            // A word wider than the card at this size: try a smaller one.
            if (!cur || helveticaWidth(w, size) > innerW) {
              ok = false;
              break;
            }
            lines.push({ text: cur, color: p.color, gap: 0 });
            cur = w;
          }
        }
        if (!ok) break;
        if (cur) lines.push({ text: cur, color: p.color, gap: lead * 0.4 });
      }
      const totalH = lines.reduce((sum, l, i) => sum + lead + (i < lines.length - 1 ? l.gap : 0), 0);
      if (ok && totalH <= innerH) {
        const out: PdfOp[] = [];
        let y = topFloor + (innerH - totalH) / 2 + capH(size) / 2;
        for (const l of lines) {
          out.push(centred(l.text, box.x + box.w / 2, y, size, l.color));
          y += lead + l.gap;
        }
        return out;
      }
    }
    return null;
  };
  const instructions: Para[] = [
    { text: cutFromBack ? "BACK CUT TEST SHEET" : "CUT TEST SHEET", color: red },
    { text: "Print at 100% (Scale to Fit off) on plain paper. Before cutting, photograph it or read the lettered edge gauges: the gap from the paper's edge to each blue line, 4 mm if the print sits right.", color: black },
    { text: "Cut it with this project's cut file (.studio3 or .dxf) and, before unloading the mat, photograph or read every scale by its card's number: where the cut crosses it (red is 0, lines 0.5 mm apart; R and D plus, L and U minus).", color: black },
    {
      text: cutFromBack
        ? "Use the matching back cut file. Skip the front reader. Facing the marks, add only a consistent remaining shift by hand under Cutter, Cut offset (Landed right and Landed down). Download the back cut file again."
        : "Type them under Cutter -> Read the cut test sheet, which adds them to the saved Cut offset and tells a shift it fixes from a turn or stretch it can't. Setting Cut offset by hand? ADD this remaining reading to it, then download the cut file again.",
      color: black,
    },
  ];
  // The settings this sheet was made with go inside the second card, where no scale is; with one
  // card, under the instructions if they fit, else in a margin clear of the scales.
  const settingsText = sheetSettingsWords(s, "front", about);
  const settingsParas: Para[] = [
    { text: "SETTINGS", color: red },
    { text: settingsText, color: black },
  ];
  ops.push(...markOps(g, s));
  const gridOffset = sheetOffsetsWords({ ...s, cutShiftX: 0, cutShiftY: 0 }, "front");
  const cutSummary = s.cutShiftX || s.cutShiftY ? `saved cut offset: landed right ${signed2(s.cutShiftX)} mm, down ${signed2(s.cutShiftY)} mm (add remaining shift)` : null;
  const mustParts = [cutFromBack ? "Back cut test sheet" : "Cut test sheet", cutSummary, gridOffset].filter(Boolean).join(", ");
  const compactGrid = gridOffset ? sheetOffsetsCompact({ ...s, cutShiftX: 0, cutShiftY: 0 }, "front") : "";
  const compactCut = s.cutShiftX || s.cutShiftY ? `Cut landed R${signed2(s.cutShiftX)} D${signed2(s.cutShiftY)} mm` : null;
  const compactMust = [cutFromBack ? "Back cut test" : "Cut test", compactCut, compactGrid].filter(Boolean).join(", ");
  const labelText = [mustParts, made].filter(Boolean).join(", ");
  const compactLabelText = [compactMust, made].filter(Boolean).join(", ");
  const labelled = { ...s, pageLabels: true };
  const labelFit = cutSummary || gridOffset ? { mustFit: mustParts, compactText: compactLabelText, compactMustFit: compactMust } : undefined;
  // The label in a margin clear of the scales; where none is (4 marks' bands and side scales), in a
  // card with the settings; only where no card has room either, in a margin as before.
  const clearOfScales = labelOps(g, labelled, labelText, "front", undefined, undefined, labelFit, { exclude: scaleBoxes });
  const inCard: Para[] = [...(clearOfScales.length ? [] : [{ text: labelText, color: black }]), ...settingsParas];
  const inSecond = wrapInto(trims[1], inCard);
  const inFirst = inSecond ? null : wrapInto(trims[0], [...instructions, ...inCard]);
  const corners = cornerWords(s);
  const withCorners = corners && !inFirst ? wrapInto(trims[0], [...instructions, { text: corners, color: black }]) : null;
  ops.push(...(inSecond ?? []), ...(inFirst ?? withCorners ?? wrapInto(trims[0], instructions) ?? []));
  const cardHolds = !!(inSecond || inFirst);
  const first = clearOfScales.length ? clearOfScales : cardHolds ? [] : labelOps(g, labelled, labelText, "front", undefined, undefined, labelFit);
  ops.push(...first);
  if (!cardHolds) {
    const taken = first.filter((o): o is Extract<PdfOp, { op: "text" }> => o.op === "text").map((o) => labelTextBox(g, o));
    ops.push(...labelOps(g, labelled, settingsText, "front", undefined, undefined, settingsFit(s, "front", about), { exclude: [...scaleBoxes, ...taken], horizontalFirst: true }));
  }
  ops.push(...paperGaugeOps(g, gauges));

  return [{ width: pt(g.pageW), height: pt(g.pageH), ...(turnedToPortrait(g, s) ? { portrait: true } : {}), ops }];
}

/**
 * The cut test sheet's paper-edge gauges, lettered A, B, C ... round the sheet (so they're never
 * taken for a card's number), where the margins have room clear of the cards, the scales, the
 * marks and the Alpha's scan bands. They keep clear of every slot, cut or not, and are placed
 * before the labels, which keep off them: they depend on nothing but the layout, so a sheet of
 * only some slots letters them as the reader does.
 */
export function cutTestGauges(s: PrintSettings): PaperGauge[] {
  const g = grid(s);
  if (g.problem || !g.perPage) return [];
  const every = Array.from({ length: g.perPage }, (_, i) => i);
  const { trims } = sheetTrims(s, every);
  const { marks, bands } = cutTestKeepOut(g, s);
  const grow = (r: Rect) => ({ x: r.x - 1, y: r.y - 1, w: r.w + 2, h: r.h + 2 });
  return paperGauges(g, "back", [...trims.map(grow), ...marks, ...bands, ...cutTestScales(s, every).map((k) => k.box)]);
}
