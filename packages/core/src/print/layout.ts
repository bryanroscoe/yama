// Where every card goes on a sheet, and the cut guides and registration marks around them. All
// lengths are millimetres, measured from the page's top left corner.
import {
  activeRegistrationLength,
  clampedRegLength,
  cutBorderProblem,
  cutRadius,
  cutTrims,
  SCM_BLEED,
  SCM_BORDERLESS_INSET,
  SCM_CLEAR_KEEP,
  SCM_CLEAR_ZONE,
  SCM_INSET,
  scmAlphaBands,
  scmFor,
  scmMarks,
  scmProblem,
  scmRadius,
} from "./silhouette";
import { sorted, type PrintCard, type PrintProject, type PrintSettings } from "./types";

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** The margin a page is assumed to need when the grid fits itself, mm: most printers can't ink the last 3 mm or so. */
export const MARGIN = 3;

/** The sheet's grid: one cell per card, each the card with its bleed around it. */
export interface Grid {
  /** The page as printed (landscape swaps the sides). */
  pageW: number;
  pageH: number;
  cols: number;
  rows: number;
  perPage: number;
  cellW: number;
  cellH: number;
  /** Whether a duplex back mirrors the columns (else the rows). */
  mirrorColumns: boolean;
  /** Why the fronts can't print as set, if they can't. */
  problem: string | null;
  /** Why the backs can't (the back offset runs them off the page), if they can't; fronts alone still print. */
  backProblem: string | null;
}

export function pageSize(s: Pick<PrintSettings, "pageW" | "pageH" | "landscape">): { w: number; h: number } {
  const [a, b] = [Math.min(s.pageW, s.pageH), Math.max(s.pageW, s.pageH)];
  return s.landscape ? { w: b, h: a } : { w: a, h: b };
}

const fmt = (mm: number) => `${Math.round(mm * 10) / 10} mm`;

export function grid(s: PrintSettings): Grid {
  const { w: pageW, h: pageH } = pageSize(s);
  const cellW = s.cardW + 2 * s.bleed;
  const cellH = s.cardH + 2 * s.bleed;
  const fit = (room: number, cell: number, gap: number) => Math.max(0, Math.floor((room - 2 * MARGIN + gap) / (cell + gap)));
  const cols = s.columns ?? fit(pageW, cellW, s.gapX);
  const rows = s.rows ?? fit(pageH, cellH, s.gapY);
  const gridW = cols * cellW + Math.max(0, cols - 1) * s.gapX;
  const gridH = rows * cellH + Math.max(0, rows - 1) * s.gapY;
  const usable = cols * rows - s.skip.filter((i) => i < cols * rows).length;
  // Turned on its long edge (the same short end first again), a portrait page mirrors side to side.
  const portrait = pageW <= pageH;
  const mirrorColumns = sameEndFirst(s) === portrait;
  // Where the cards' cuts fall once the grid is moved, on the front and (mirrored, then moved by
  // the back offset) on the back: a card's face must stay on the paper; its bleed may run off.
  const x0 = (pageW - gridW) / 2 + s.offsetX;
  const y0 = (pageH - gridH) / 2 + s.offsetY;
  const bx0 = (mirrorColumns ? pageW - (x0 + gridW) : x0) + s.backOffsetX;
  const by0 = (mirrorColumns ? y0 : pageH - (y0 + gridH)) + s.backOffsetY;
  const onPage = (x: number, y: number, turn = 0) => {
    // The cards' cut corners, turned about the page's centre as the backs are (degrees clockwise).
    const t = (turn * Math.PI) / 180;
    const [cx, cy] = [pageW / 2, pageH / 2];
    const corners = [
      [x + s.bleed, y + s.bleed],
      [x + gridW - s.bleed, y + s.bleed],
      [x + s.bleed, y + gridH - s.bleed],
      [x + gridW - s.bleed, y + gridH - s.bleed],
    ].map(([px, py]) => [cx + (px! - cx) * Math.cos(t) - (py! - cy) * Math.sin(t), cy + (px! - cx) * Math.sin(t) + (py! - cy) * Math.cos(t)]);
    return corners.every(([px, py]) => px! >= -0.01 && py! >= -0.01 && px! <= pageW + 0.01 && py! <= pageH + 0.01);
  };
  const problem =
    cols < 1 || rows < 1
      ? "A card doesn't fit on the page."
      : gridW > pageW + 0.01 || gridH > pageH + 0.01
        ? `${cols} × ${rows} cards need ${fmt(gridW)} × ${fmt(gridH)}, more than the page's ${fmt(pageW)} × ${fmt(pageH)}.`
        : usable < 1
          ? "Every slot on the page is left empty."
          : !onPage(x0, y0)
            ? "Moved that far, cards run off the page: bring the grid back (Move right, Move down)."
            : null;
  const backProblem = problem ?? (!onPage(bx0, by0, s.backRotate) ? "Moved or turned that far, the backs run off the page: bring them back (Backs right, Backs down, Turn the backs)." : null);
  return { pageW, pageH, cols: Math.max(cols, 0), rows: Math.max(rows, 0), perPage: Math.max(0, cols * rows), cellW, cellH, mirrorColumns, problem, backProblem };
}

/** What stops a print in `mode` (fronts, duplex or backs), if anything. */
export function printProblem(g: Grid, mode: "fronts" | "duplex" | "backs"): string | null {
  return mode === "fronts" ? g.problem : g.backProblem;
}

/** A slot's cell on a front page. */
export function frontCell(g: Grid, s: PrintSettings, slot: number): Rect {
  const gridW = g.cols * g.cellW + Math.max(0, g.cols - 1) * s.gapX;
  const gridH = g.rows * g.cellH + Math.max(0, g.rows - 1) * s.gapY;
  const r = Math.floor(slot / g.cols);
  const c = slot % g.cols;
  return {
    x: (g.pageW - gridW) / 2 + s.offsetX + c * (g.cellW + s.gapX),
    y: (g.pageH - gridH) / 2 + s.offsetY + r * (g.cellH + s.gapY),
    w: g.cellW,
    h: g.cellH,
  };
}

/**
 * The same slot's cell on the back of the sheet: the front's place mirrored the way the printer
 * turns the sheet (so it lands behind its front, offsets included), then moved by the back
 * offset, which corrects the printer's own drift.
 */
export function backCell(g: Grid, s: PrintSettings, slot: number): Rect {
  const f = frontCell(g, s, slot);
  const x = g.mirrorColumns ? g.pageW - f.x - f.w : f.x;
  const y = g.mirrorColumns ? f.y : g.pageH - f.y - f.h;
  return { x: x + s.backOffsetX, y: y + s.backOffsetY, w: f.w, h: f.h };
}

export const cellOf = (g: Grid, s: PrintSettings, slot: number, side: "front" | "back") => (side === "front" ? frontCell(g, s, slot) : backCell(g, s, slot));

/** A cell's card, without its bleed. */
export const trimOf = (cell: Rect, s: PrintSettings): Rect => ({ x: cell.x + s.bleed, y: cell.y + s.bleed, w: s.cardW, h: s.cardH });

/**
 * Studio's view looking at the back. Reflect the positions, never the marks or the
 * cutter's measured error. The marks travel with the print alignment, so neither
 * printer translation nor rotation belongs in Studio coordinates.
 */
export function backCutLayout(s: PrintSettings, slots: number[]) {
  const g = grid(s);
  const mirror = (i: number) => g.mirrorColumns
    ? i + g.cols - 1 - 2 * (i % g.cols)
    : i + (g.rows - 1 - 2 * Math.floor(i / g.cols)) * g.cols;
  const settings = {
    ...s,
    offsetX: g.mirrorColumns ? -s.offsetX : s.offsetX,
    offsetY: g.mirrorColumns ? s.offsetY : -s.offsetY,
    skip: s.skip.map(mirror),
    scmClearCorners: true,
  };
  return { settings, slots: slots.map(mirror) };
}

/** Keep the entire corrected mark inside a 3 mm printer margin. */
export function backMarkProblem(s: PrintSettings): string | null {
  const g = grid(s);
  const centre = { x: g.pageW / 2, y: g.pageH / 2 };
  for (const m of registrationMarks(g, s).marks) {
    const r = turnedBox({ ...m, x: m.x + s.backOffsetX, y: m.y + s.backOffsetY }, centre, s.backRotate);
    if (r.x < MARGIN || r.y < MARGIN || r.x + r.w > g.pageW - MARGIN || r.y + r.h > g.pageH - MARGIN)
      return "Back alignment moves a registration mark too close to the paper edge. Check alignment or cut from the front.";
  }
  return null;
}

/** Nominal card trim boxes (mm from page top left) for one sheet's active slots. */
export function sheetTrims(s: PrintSettings, slots?: number[]): { pageW: number; pageH: number; trims: Rect[] } {
  const g = grid(s);
  const skip = new Set(s.skip);
  const active = slots ?? Array.from({ length: g.perPage }, (_, i) => i).filter((i) => !skip.has(i));
  return { pageW: g.pageW, pageH: g.pageH, trims: active.map((slot) => trimOf(frontCell(g, s, slot), s)) };
}

/**
 * The sorted unique slot indices a cutting file (.studio3, .dxf, .svg) or Cut Test Sheet covers
 * for `project` (across the selected `pages`, or all sheets when omitted). Falls back to every
 * unskipped slot when the project has no cards yet. Shared by cut-file generation, border checks
 * and DXF placement instructions so all three always describe the exact same shapes.
 */
export function cutSlotsFor(s: PrintSettings, project?: Pick<PrintProject, "cards">, pages?: number[]): number[] {
  const g = grid(s);
  if (g.problem || !g.perPage) return [];
  const skip = new Set(s.skip);
  const allSlots = Array.from({ length: g.perPage }, (_, i) => i).filter((i) => !skip.has(i));
  if (!project) return allSlots;
  const sheets = paginate(project.cards, s, g);
  const chosen = pages ? pages.filter((i) => i >= 0 && i < sheets.length).map((i) => sheets[i]!) : sheets;
  const occupied = [...new Set(chosen.flatMap((sheet) => sheet.map((pl) => pl.slot)))].sort((a, b) => a - b);
  return occupied.length ? occupied : allSlots;
}

/** Axis-aligned bounding box of `r` after rotating `deg` clockwise (y down) about `c`. */
export function turnedBox(r: Rect, c: { x: number; y: number }, deg: number): Rect {
  if (!deg) return r;
  const t = (deg * Math.PI) / 180;
  const [cos, sin] = [Math.cos(t), Math.sin(t)];
  const ps = [
    [r.x, r.y],
    [r.x + r.w, r.y],
    [r.x, r.y + r.h],
    [r.x + r.w, r.y + r.h],
  ].map(([x, y]) => [c.x + (x! - c.x) * cos - (y! - c.y) * sin, c.y + (x! - c.x) * sin + (y! - c.y) * cos]);
  const xs = ps.map((p) => p[0]!);
  const ys = ps.map((p) => p[1]!);
  return { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
}

/** Printed areas of all cells on `side` in physical (unrotated) page coordinates, accounting for `backRotate`. */
export function printedAreasOnPaper(g: Grid, s: PrintSettings, side: "front" | "back"): Rect[] {
  const c = { x: g.pageW / 2, y: g.pageH / 2 };
  const turn = side === "back" ? s.backRotate : 0;
  return Array.from({ length: g.perPage }, (_, i) => turnedBox(printedArea(g, s, i, side, s.bleed), c, turn));
}

/**
 * What of a slot's picture prints: its card and `bleed` around it, and on the backs, on each side
 * with no card beside it (the sheet's outside, or a slot left empty: `filled` lists the sheet's
 * cards, all slots when not given), `backOuterBleed` more past that edge. The cut follows the
 * fronts, so a back that shifts when the sheet goes through the printer again would show white
 * there; between cards the next card's back covers it.
 */
export function printedArea(g: Grid, s: PrintSettings, slot: number, side: "front" | "back", bleed: number, filled?: ReadonlySet<number>): Rect {
  const trim = trimOf(cellOf(g, s, slot, side), s);
  const e = { l: bleed, t: bleed, r: bleed, b: bleed };
  if (side === "back" && s.backOuterBleed > 0) {
    const row = Math.floor(slot / g.cols);
    const col = slot % g.cols;
    // Where the slot lands on the back: its column mirrored, or its row; and back from there.
    const c = g.mirrorColumns ? g.cols - 1 - col : col;
    const r = g.mirrorColumns ? row : g.rows - 1 - row;
    const frontSlot = (bc: number, br: number) => (g.mirrorColumns ? br * g.cols + (g.cols - 1 - bc) : (g.rows - 1 - br) * g.cols + bc);
    const open = (bc: number, br: number) => bc < 0 || br < 0 || bc >= g.cols || br >= g.rows || (!!filled && !filled.has(frontSlot(bc, br)));
    if (open(c - 1, r)) e.l += s.backOuterBleed;
    if (open(c + 1, r)) e.r += s.backOuterBleed;
    if (open(c, r - 1)) e.t += s.backOuterBleed;
    if (open(c, r + 1)) e.b += s.backOuterBleed;
  }
  return { x: trim.x - e.l, y: trim.y - e.t, w: trim.w + e.l + e.r, h: trim.h + e.t + e.b };
}

/**
 * A full sheet's sizes to measure once printed, mm: a sheet of fronts with every slot filled,
 * its printed cards from outside edge to outside edge (the sheet's bleed included) and, when
 * Silhouette marks are on, the distance between the middles of the marks' corner lines. A sheet
 * printed scaled ("Fit to page", a borderless "expansion") measures a few millimetres off, and its
 * cuts drift further the further they are from the marks.
 */
export function sheetSizes(g: Grid, s: PrintSettings): { cards: { w: number; h: number }; marks: { w: number; h: number } | null } {
  const cards = { w: g.cols * g.cellW + Math.max(0, g.cols - 1) * s.gapX, h: g.rows * g.cellH + Math.max(0, g.rows - 1) * s.gapY };
  if (s.registration === "none") return { cards, marks: null };
  if (s.registration === "scm") {
    if (!("layout" in scmFor(s))) return { cards, marks: null };
    const i = s.scmBorderless ? SCM_BORDERLESS_INSET : SCM_INSET;
    return { cards, marks: { w: g.pageW - 2 * i, h: g.pageH - 2 * i } };
  }
  const i = s.registrationInset;
  return { cards, marks: { w: g.pageW - 2 * i, h: g.pageH - 2 * i } };
}

/** One printed copy and where it goes. */
export interface Placed {
  card: PrintCard;
  /** Which copy of its line (0-based). */
  copy: number;
  slot: number;
  /** Which face fills the slot's front: a double-faced card's back face gets a slot of its own when it prints beside its front. */
  face: "front" | "back";
  /** True for the normal-backed sleeve copy emitted alongside the two-sided copy when `dfcBacks === "both"`. */
  sleeveCopy?: boolean;
  /** True for the deck box's copy, printed after the deck's identical one when `dfcBacks === "pair"`. */
  boxCopy?: boolean;
}

/** Whether a card's back face prints beside its front, in a slot of its own. */
export const backFaceBeside = (card: PrintCard, s: Pick<PrintSettings, "dfcBacks">) => !!card.backName && s.dfcBacks === "beside";

/** Whether a placed slot prints a double-faced card's own back face behind its front. */
export const isTwoSidedDfc = (pl: Pick<Placed, "card" | "face" | "sleeveCopy">, s: Pick<PrintSettings, "dfcBacks">) =>
  !!pl.card.backName && pl.face === "front" && !pl.sleeveCopy && s.dfcBacks !== "beside";

/** Format 0-based sheet indices as a compact 1-based range string (e.g. [0, 1, 2, 4] -> "1-3, 5"). */
export function formatPageRange(pages: number[]): string {
  const unique = [...new Set(pages)].sort((a, b) => a - b);
  const parts: string[] = [];
  for (let i = 0; i < unique.length; ) {
    const start = unique[i]!;
    let end = start;
    while (i + 1 < unique.length && unique[i + 1] === end + 1) {
      end = unique[++i]!;
    }
    parts.push(start === end ? String(start + 1) : `${start + 1}-${end + 1}`);
    i++;
  }
  return parts.join(", ");
}

/** The project's copies, page by page, in print order, past the slots left empty. */
export function paginate(cards: PrintCard[], s: PrintSettings, g: Grid = grid(s)): Placed[][] {
  const skip = new Set(s.skip);
  const slots = Array.from({ length: g.perPage }, (_, i) => i).filter((i) => !skip.has(i));
  if (!slots.length) return [];
  const pages: Placed[][] = [];
  let at = 0;
  const place = (card: PrintCard, copy: number, face: Placed["face"], which?: "sleeveCopy" | "boxCopy") => {
    if (at % slots.length === 0) pages.push([]);
    const entry: Placed = { card, copy, slot: slots[at % slots.length]!, face };
    if (which) entry[which] = true;
    pages[pages.length - 1]!.push(entry);
    at++;
  };
  const startNewSheet = () => {
    if (at % slots.length !== 0) at += slots.length - (at % slots.length);
  };
  /** A copy with its own back behind it, twice for "pair", or its two faces side by side for "beside". */
  const placeFaces = (card: PrintCard, copy: number) => {
    const beside = backFaceBeside(card, s);
    if (!beside || card.besideFace !== "back") place(card, copy, "front");
    if (beside && card.besideFace !== "front") place(card, copy, "back");
    if (card.backName && s.dfcBacks === "pair") place(card, copy, "front", "boxCopy");
  };
  const ordered = sorted(cards, s.sort);
  if (!s.dfcOwnSheet) {
    for (const card of ordered) {
      for (let copy = 0; copy < card.count; copy++) {
        if (card.backName && s.dfcBacks === "both") place(card, copy, "front", "sleeveCopy");
        placeFaces(card, copy);
      }
    }
    return pages;
  }
  // `dfcOwnSheet`: regular-backed cards first, then a fresh sheet for double-faced cards.
  // In "both" mode, each double-faced card's normal-backed sleeve copy stays on the regular
  // sheets (keeping every card there uniformly backed), and the true two-sided copies move to
  // their own dedicated sheet(s) at the end.
  const dfcCards = ordered.filter((c) => !!c.backName);
  for (const card of ordered) {
    if (card.backName && s.dfcBacks !== "both") continue;
    for (let copy = 0; copy < card.count; copy++) {
      place(card, copy, "front", card.backName ? "sleeveCopy" : undefined);
    }
  }
  if (dfcCards.length) {
    if (at > 0) startNewSheet();
    for (const card of dfcCards) {
      for (let copy = 0; copy < card.count; copy++) placeFaces(card, copy);
    }
  }
  return pages;
}

export interface Line {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

const PT = 25.4 / 72;

/**
 * The cut guides for one side of a page with cards in `slots`. Every line sits just outside the
 * cut, so a cut on the line leaves none of it on the card, and runs only over bleed, gaps and
 * margin, never over another card.
 */
/** `lines` with every stretch that would ink inside one of `keepOut` taken out (each line is across or down; `half` is half its width). */
export function clipLines(lines: Line[], keepOut: Rect[], half: number): Line[] {
  const out: Line[] = [];
  const e = 0.001;
  for (const l of lines) {
    const down = Math.abs(l.x1 - l.x2) < e;
    const at = down ? l.x1 : l.y1;
    const from = down ? Math.min(l.y1, l.y2) : Math.min(l.x1, l.x2);
    const to = down ? Math.max(l.y1, l.y2) : Math.max(l.x1, l.x2);
    const blocked = keepOut
      .filter((r) => (down ? at + half > r.x + e && at - half < r.x + r.w - e : at + half > r.y + e && at - half < r.y + r.h - e))
      .map((r) => (down ? [r.y, r.y + r.h] : [r.x, r.x + r.w]) as [number, number])
      .sort((a, b) => a[0] - b[0]);
    let start = from;
    const pieces: [number, number][] = [];
    for (const [a, b] of blocked) {
      if (b <= start || a >= to) continue;
      if (a > start) pieces.push([start, Math.min(a, to)]);
      start = Math.max(start, b);
    }
    if (start < to) pieces.push([start, to]);
    for (const [a, b] of pieces) {
      if (b - a < 0.2) continue;
      out.push(down ? { x1: at, y1: a, x2: at, y2: b } : { x1: a, y1: at, x2: b, y2: at });
    }
  }
  return out;
}

/** The cut guides on a side, clear of the cards, the registration marks and any avoid boxes (feed note, margin label). */
export function guideLines(g: Grid, s: PrintSettings, slots: number[], side: "front" | "back", avoid?: Rect | Rect[]): Line[] {
  if (side === "back" && !s.guidesOnBacks && !s.backMarginGuides) return [];
  // Silhouette Card Maker's fronts carry nothing but the cards and its marks: the machine could
  // take a guide for a mark, and a Cameo 5 Alpha's scan bands run the sheet's whole width.
  if (side === "front" && s.registration === "scm") return [];
  const avoidBoxes = !avoid ? [] : Array.isArray(avoid) ? avoid : [avoid];
  const frontKeepOut =
    side === "front"
      ? [...registrationMarks(g, s).clear, ...(s.registration === "silhouette" ? (cornerClearing(g, s)?.zones ?? []) : [])]
      : [];
  return clipLines(
    rawGuides(g, s, slots, side),
    [...slots.map((i) => trimOf(cellOf(g, s, i, side), s)), ...frontKeepOut, ...avoidBoxes],
    (s.guideWidth * PT) / 2,
  );
}

/** Whether the sheet is turned over by hand, not by a duplex printer. */
export const turnedByHand = (s: Pick<PrintSettings, "flip">) => s.flip === "hand" || s.flip === "hand-same";

/** The edge a duplex printer turns the sheet on, for the PDF's print dialog; none when it is turned by hand. */
export const duplexEdge = (s: Pick<PrintSettings, "flip">) => (s.flip === "long" || s.flip === "short" ? s.flip : undefined);

/** Whether the short end that went in first for the fronts goes in first again for the backs. */
export const sameEndFirst = (s: Pick<PrintSettings, "flip">) => s.flip === "long" || s.flip === "hand-same";

/** Whether a sheet turned over by hand prints its pages turned to portrait: a landscape layout, as the paper goes in short edge first. */
export const turnedToPortrait = (g: Pick<Grid, "pageW" | "pageH">, s: Pick<PrintSettings, "flip">) => turnedByHand(s) && g.pageW > g.pageH;

/** The note on a front turned over by hand, after which page its backs are ("PAGE 2: ..."). */
export const HAND_NOTE = "TURN THE SHEET OVER, PUT THIS END INTO THE PRINTER FIRST";

/** How a front whose backs follow says to turn it, after which page its backs are. */
export const feedWords = (s: Pick<PrintSettings, "flip">) => (turnedByHand(s) ? HAND_NOTE : `TURN THE SHEET OVER ITS ${s.flip.toUpperCase()} EDGE`);

const signedBack = (v: number, places: number) => (v < 0 ? "-" : "") + Math.abs(v).toFixed(places);

/** The back alignment settings a sheet was printed with, as the Backs tab names them (ASCII `-` for PDF Helvetica). */
export const backSettingsWords = (s: Pick<PrintSettings, "backRotate" | "backOffsetX" | "backOffsetY">) =>
  `Turn the backs ${signedBack(s.backRotate, 2)}°, Backs right ${signedBack(s.backOffsetX, 2)} mm, Backs down ${signedBack(s.backOffsetY, 2)} mm`;

/** Active offsets printed in a sheet's margin label (ASCII `-` for PDF Helvetica), or "" when all are 0. */
export function sheetOffsetsWords(
  s: Pick<PrintSettings, "offsetX" | "offsetY" | "backRotate" | "backOffsetX" | "backOffsetY" | "cutShiftX" | "cutShiftY">,
  side: "front" | "back",
): string {
  const parts: string[] = [];
  if (side === "back" && (s.backRotate !== 0 || s.backOffsetX !== 0 || s.backOffsetY !== 0)) {
    parts.push(backSettingsWords(s));
  }
  if (s.offsetX !== 0 || s.offsetY !== 0) {
    parts.push(`Grid right ${signedBack(s.offsetX, 2)} mm, down ${signedBack(s.offsetY, 2)} mm`);
  }
  if (s.cutShiftX !== 0 || s.cutShiftY !== 0) {
    parts.push(`Cut landed right ${signedBack(s.cutShiftX, 2)} mm, down ${signedBack(s.cutShiftY, 2)} mm`);
  }
  return parts.join(", ");
}

/** Compact form of active offsets used when narrow margins cannot hold the full wording untruncated. */
export function sheetOffsetsCompact(
  s: Pick<PrintSettings, "offsetX" | "offsetY" | "backRotate" | "backOffsetX" | "backOffsetY" | "cutShiftX" | "cutShiftY">,
  side: "front" | "back",
): string {
  const parts: string[] = [];
  if (side === "back" && (s.backRotate !== 0 || s.backOffsetX !== 0 || s.backOffsetY !== 0)) {
    parts.push(`Back ${signedBack(s.backRotate, 2)}° R${signedBack(s.backOffsetX, 2)} D${signedBack(s.backOffsetY, 2)}`);
  }
  if (s.offsetX !== 0 || s.offsetY !== 0) {
    parts.push(`Grid R${signedBack(s.offsetX, 2)} D${signedBack(s.offsetY, 2)}`);
  }
  if (s.cutShiftX !== 0 || s.cutShiftY !== 0) {
    parts.push(`Cut landed R${signedBack(s.cutShiftX, 2)} D${signedBack(s.cutShiftY, 2)}`);
  }
  return parts.length ? `${parts.join(", ")} mm` : "";
}

/** Standard PDF Type 1 Helvetica AFM glyph widths (1/1000 em) for printable ASCII (32..126). */
const HELVETICA_ASCII = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, // 32..47
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, // 48..57
  278, 278, 584, 584, 584, 556, 1015, // 58..64
  667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, // 65..90
  278, 278, 278, 469, 556, 333, // 91..96
  556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, // 97..122
  334, 260, 334, 584, // 123..126
];

/** Standard PDF Type 1 Helvetica AFM glyph widths (1/1000 em) for Latin-1 (160..255), matching pdfString(). */
const HELVETICA_LATIN1 = [
  278, 333, 556, 556, 556, 556, 260, 556, 333, 737, 370, 556, 584, 333, 737, 333, // 160..175
  400, 584, 333, 333, 333, 556, 537, 278, 333, 333, 365, 556, 834, 834, 834, 611, // 176..191
  667, 667, 667, 667, 667, 667, 1000, 722, 667, 667, 667, 667, 278, 278, 278, 278, // 192..207
  722, 722, 778, 778, 778, 778, 778, 584, 778, 722, 722, 722, 722, 667, 667, 611, // 208..223
  556, 556, 556, 556, 556, 556, 889, 500, 556, 556, 556, 556, 278, 278, 278, 278, // 224..239
  556, 556, 556, 556, 556, 556, 556, 584, 611, 556, 556, 556, 556, 500, 556, 500, // 240..255
];

function helveticaCharWidth(ch: string): number {
  const c = ch.codePointAt(0)!;
  if (c >= 32 && c <= 126) return HELVETICA_ASCII[c - 32]!;
  if (c >= 160 && c <= 255) return HELVETICA_LATIN1[c - 160]!;
  // pdfString() replaces anything outside printable ASCII/Latin-1 with '?' (556).
  return 556;
}

/** How wide `text` runs in PDF Helvetica at `size` points, in millimetres. */
export const helveticaWidth = (text: string, size: number) => ([...text].reduce((w, c) => w + helveticaCharWidth(c), 0) * size * 25.4) / 72 / 1000;

/** Minimum font size (pt) used for the printed turn-over note. */
const MIN_NOTE_PT = 5;

/** Which margin the front's turn-over note sits in (on the layout, before any turn to portrait). */
export type FeedEdge = "left" | "right" | "bottom" | "top";

/**
 * The margins the turn-over note may sit in, best first. By hand it is always the end that goes in
 * first on the other side: other end first, the end that went in last (the bottom, or the left of
 * a layout turned to portrait); same end first, the one that led (the top, or the right).
 */
function feedNoteEdges(g: Grid, s: PrintSettings): FeedEdge[] {
  if (!turnedByHand(s)) return ["bottom", "left", "top"];
  if (turnedToPortrait(g, s)) return [s.flip === "hand-same" ? "right" : "left"];
  return [s.flip === "hand-same" ? "top" : "bottom"];
}

type EdgeMargins = Record<FeedEdge, number>;

/** How far the paper's edges are from everything in `boxes`, mm. */
const marginsAround = (g: Grid, boxes: Rect[]): EdgeMargins => ({
  left: Math.min(...boxes.map((b) => b.x)),
  right: g.pageW - Math.max(...boxes.map((b) => b.x + b.w)),
  top: Math.min(...boxes.map((b) => b.y)),
  bottom: g.pageH - Math.max(...boxes.map((b) => b.y + b.h)),
});

const upASide = (edge: FeedEdge) => edge === "left" || edge === "right";

/** How a margin grows as the cards move 1 mm right and 1 mm down. */
const MARGIN_GROWS: Record<FeedEdge, { x: number; y: number }> = { left: { x: 1, y: 0 }, right: { x: -1, y: 0 }, top: { x: 0, y: 1 }, bottom: { x: 0, y: -1 } };

/** Placement of the front's turn-over note, mm. */
export interface FeedNoteBox {
  edge: FeedEdge;
  centre: number;
  half: number;
  arrow: number;
  room: number;
  box: Rect;
}

/** Try placing the turn-over note along one edge of the layout; null when it doesn't fit or hits a Cameo 5 Alpha scan band. */
function tryFeedEdge(g: Grid, s: PrintSettings, edge: FeedEdge, printed: Rect[], text: string, side: "front" | "back"): FeedNoteBox | null {
  const margin = marginsAround(g, printed)[edge];
  if (margin < MARGIN + 1.6) return null;
  const centre = Math.min(6, (MARGIN + margin) / 2);
  const half = Math.min(centre - MARGIN, margin - centre);
  const arrow = turnedByHand(s) ? Math.min(2.2, half) : 0;
  // Along the end, clear of the marks at its corners.
  const along = upASide(edge) ? g.pageH : g.pageW;
  const span = Math.min(140, along - 80);
  if (span < 40) return null;
  const room = span - 4 * arrow - 12;
  if (helveticaWidth(text, MIN_NOTE_PT) > room) return null;
  const depth = centre + Math.max(arrow, Math.min(half, 1.5)) + 0.5;
  const from = (along - span) / 2;
  const box = upASide(edge)
    ? { x: edge === "left" ? 0 : g.pageW - depth, y: from, w: depth, h: span }
    : { x: from, y: edge === "top" ? 0 : g.pageH - depth, w: span, h: depth };
  if (side === "front" && inAlphaBands(g, s, box)) return null;
  return { edge, centre, half, arrow, room, box };
}

/**
 * Where a page's turn-over note sits (feedWords): on fronts it says how to feed the backs, and on
 * backs how to feed the fronts, so whichever side prints first carries the arrow end (Card Maker,
 * 13 Dec 2026). Turned by hand, that's the end feedNoteEdges gives, with arrows pointing at it on
 * either side. For a duplex turn (no arrows), falls back to the left or top
 * margin when the bottom is too tight, too narrow for `text` at 5 pt, or inside a Cameo 5 Alpha's
 * 4-mark scan band. Null when turned off, when no candidate margin can hold `text` at 5 pt, or
 * when every candidate hits an Alpha band.
 */
export function feedNote(g: Grid, s: PrintSettings, text = `PAGE 2: ${feedWords(s)}`, side: "front" | "back" = "front"): FeedNoteBox | null {
  if (!s.feedNotes || g.problem || !g.perPage) return null;
  const printed = printedAreasOnPaper(g, s, side);
  for (const edge of feedNoteEdges(g, s)) {
    const fit = tryFeedEdge(g, s, edge, printed, text, side);
    if (fit) return fit;
  }
  return null;
}

/** Why the turn-over note won't print on this layout while `feedNotes` is on, or null when it will (or is turned off). */
export function feedNoteProblem(g: Grid, s: PrintSettings, text = `PAGE 2: ${feedWords(s)}`): string | null {
  if (!s.feedNotes || g.problem || !g.perPage || feedNote(g, s, text)) return null;
  const printed = Array.from({ length: g.perPage }, (_, i) => printedArea(g, s, i, "front", s.bleed));
  const edges = feedNoteEdges(g, s);
  const margins = marginsAround(g, printed);
  const fitsSize = edges.some((edge) => {
    const margin = margins[edge];
    if (margin < MARGIN + 1.6) return false;
    const centre = Math.min(6, (MARGIN + margin) / 2);
    const half = Math.min(centre - MARGIN, margin - centre);
    const arrow = turnedByHand(s) ? Math.min(2.2, half) : 0;
    const along = upASide(edge) ? g.pageH : g.pageW;
    const span = Math.min(140, along - 80);
    return span >= 40 && helveticaWidth(text, MIN_NOTE_PT) <= span - 4 * arrow - 12;
  });
  if (fitsSize) {
    return "Cameo 5 Alpha's 4-mark scan bands cover the margin here, so the turn-over note won't print. Use 3 marks.";
  }
  const bestMargin = Math.max(...edges.map((edge) => margins[edge]));
  if (bestMargin < MARGIN + 1.6) {
    const where = edges.length === 1 ? (upASide(edges[0]!) ? "leading-end margin" : `${edges[0]} margin`) : "margin";
    return `The ${where} is ${fmt(Math.max(0, bestMargin))} (needs ${fmt(MARGIN + 1.6)} for the turn-over note): lower the bleed or spacing to print it.`;
  }
  return "This page is too narrow for the turn-over note to print clear of the corners.";
}

/** Physical instructions for turning a printed front sheet over to print its backs. */
export interface FeedGuide {
  flip: PrintSettings["flip"];
  /** Duplex binding edge on the physical paper: "short" (other end goes in first) or "long" (same end goes in first). */
  flipAxis: "short" | "long";
  /** True when a landscape layout prints turned 90° CCW onto portrait pages. */
  portraitPdf: boolean;
  /** True when the PDF itself stays landscape (long/short duplex on a landscape layout). */
  landscapePdf: boolean;
  /** True when the fronts carry a solid black corner square (3-mark SCM or custom Silhouette marks). */
  hasDot: boolean;
  /** Which corner of the printed PDF front page holds the square mark. */
  dotCorner: "top-left" | "bottom-left" | null;
  /** When feeding backs by hand: true = square-mark end goes in first, false = square-mark end goes in last, null = no square or depends on landscape driver rotation. */
  dotFirst: boolean | null;
  headline: string;
  detail: string;
}

/** Exact physical flip and feed instructions matching the PDF this layout produces. */
export function feedGuide(g: Grid, s: PrintSettings, noteText?: string, cutFromBack = false): FeedGuide {
  const portraitPdf = turnedToPortrait(g, s);
  const portraitLayout = g.pageW <= g.pageH;
  const landscapePdf = !portraitPdf && !portraitLayout;
  const hasDot = !cutFromBack && (s.registration === "silhouette" || (s.registration === "scm" && s.scmMarks === 3 && "layout" in scmFor(s)));
  const dotCorner: FeedGuide["dotCorner"] = !hasDot ? null : portraitPdf ? "bottom-left" : "top-left";
  const flipAxis: FeedGuide["flipAxis"] = sameEndFirst(s) ? "long" : "short";
  if (turnedByHand(s)) {
    const same = s.flip === "hand-same";
    // The square is at page 1's top left, or its bottom left on a layout turned to portrait.
    const dotFirst = !hasDot ? null : portraitPdf !== same;
    const edge = same ? "top" : "bottom";
    const hasNote = !!feedNote(g, s, noteText);
    const headline =
      dotFirst === true
        ? "Square (■) end goes in first"
        : dotFirst === false
          ? hasNote
            ? "Square (■) end goes in last (arrow end first)"
            : `Square (■) end goes in last (${edge} edge first)`
          : hasNote
            ? "Arrow end goes in first"
            : `${same ? "Top" : "Bottom"} edge goes in first`;
    return {
      flip: s.flip,
      flipAxis,
      portraitPdf,
      landscapePdf,
      hasDot,
      dotCorner,
      dotFirst,
      headline,
      detail: `Hold Page 1 right-side up, ${same ? "flip it top-to-bottom" : "turn it left-to-right"} so the blank side faces you, and drop the ${edge} edge straight down into the rear feed (duplex off).`,
    };
  }
  if (s.flip === "long") {
    const dotFirst = hasDot && portraitLayout ? true : null;
    const headline =
      dotFirst === true
        ? "Long-edge duplex (rear feed: square (■) end first)"
        : portraitLayout
          ? "Long-edge duplex (rear feed: top edge first)"
          : "Long-edge duplex (rear feed: same leading short end first)";
    return {
      flip: s.flip,
      flipAxis,
      portraitPdf,
      landscapePdf,
      hasDot,
      dotCorner,
      dotFirst,
      headline,
      detail: portraitLayout
        ? "Auto duplex: Long-Edge Binding. Rear feed by hand: hold Page 1 right-side up, flip top-to-bottom (blank side facing you), and drop the top edge in first."
        : "Auto duplex: Long-Edge Binding. Rear feed by hand: hold Page 1 portrait with its leading short edge (the edge that exited first) at the top, flip top-to-bottom so the blank side faces you, and drop that leading edge in first.",
    };
  }
  const dotFirst = hasDot && portraitLayout ? false : null;
  const headline =
    dotFirst === false
      ? "Short-edge duplex (rear feed: square (■) end last)"
      : portraitLayout
        ? "Short-edge duplex (rear feed: bottom edge first)"
        : "Short-edge duplex (rear feed: opposite leading short end first)";
  return {
    flip: s.flip,
    flipAxis,
    portraitPdf,
    landscapePdf,
    hasDot,
    dotCorner,
    dotFirst,
    headline,
    detail: portraitLayout
      ? "Auto duplex: Short-Edge Binding. Rear feed by hand: hold Page 1 right-side up, turn left-to-right (blank side facing you), and drop the bottom edge in first."
      : "Auto duplex: Short-Edge Binding. Rear feed by hand: hold Page 1 portrait with its leading short edge (the edge that exited first) at the top, turn left-to-right so the blank side faces you, and drop the bottom edge in first.",
  };
}

/** Whether `r` reaches into the bands a Cameo 5 Alpha scans for Silhouette Card Maker's 4 marks. */
function inAlphaBands(g: Grid, s: PrintSettings, r: Rect): boolean {
  if (s.registration !== "scm" || s.scmMarks !== 4) return false;
  const found = scmFor(s);
  return "layout" in found && scmAlphaBands(g.pageW, g.pageH, s, found.layout.length).some((b) => overlaps(r, b));
}

function rawGuides(g: Grid, s: PrintSettings, slots: number[], side: "front" | "back"): Line[] {
  const half = (s.guideWidth * PT) / 2;
  const trims = slots.map((i) => trimOf(cellOf(g, s, i, side), s));
  if (!trims.length) return [];
  const cells = Array.from({ length: g.perPage }, (_, i) => cellOf(g, s, i, side));
  const out: Line[] = [];
  // The columns' and rows' cut lines on this side.
  const xs = [...new Set(trims.flatMap((t) => [t.x, t.x + t.w]).map((v) => Math.round(v * 1000) / 1000))].sort((a, b) => a - b);
  const ys = [...new Set(trims.flatMap((t) => [t.y, t.y + t.h]).map((v) => Math.round(v * 1000) / 1000))].sort((a, b) => a - b);
  // The margin ticks stay clear of all the printing on this sheet, the backs' outer bleed included.
  const filled = new Set(slots);
  const printed = slots.map((i) => printedArea(g, s, i, side, s.bleed, filled));
  const left = Math.min(...printed.map((c) => c.x));
  const right = Math.max(...printed.map((c) => c.x + c.w));
  const top = Math.min(...printed.map((c) => c.y));
  const bottom = Math.max(...printed.map((c) => c.y + c.h));
  const faces = cells.map((c) => trimOf(c, s));
  // How far a line may run from a cut outward before it would reach another card's face.
  const room = (t: Rect, dir: "l" | "r" | "u" | "d") => {
    let free = dir === "l" ? t.x : dir === "r" ? g.pageW - (t.x + t.w) : dir === "u" ? t.y : g.pageH - (t.y + t.h);
    for (const f of faces) {
      if (f === t) continue;
      const overlapY = f.y < t.y + t.h && f.y + f.h > t.y;
      const overlapX = f.x < t.x + t.w && f.x + f.w > t.x;
      if (dir === "l" && f.x + f.w <= t.x + 0.001 && overlapY) free = Math.min(free, t.x - (f.x + f.w));
      if (dir === "r" && f.x >= t.x + t.w - 0.001 && overlapY) free = Math.min(free, f.x - (t.x + t.w));
      if (dir === "u" && f.y + f.h <= t.y + 0.001 && overlapX) free = Math.min(free, t.y - (f.y + f.h));
      if (dir === "d" && f.y >= t.y + t.h - 0.001 && overlapX) free = Math.min(free, f.y - (t.y + t.h));
    }
    return Math.max(0, free);
  };
  const drawInterior = side === "front" || s.guidesOnBacks;
  if (drawInterior && s.guides === "corners") {
    for (const t of trims) {
      const [l, r, u, d] = (["l", "r", "u", "d"] as const).map((dir) => Math.min(s.guideLength, room(t, dir)));
      const x0 = t.x - half;
      const x1 = t.x + t.w + half;
      const y0 = t.y - half;
      const y1 = t.y + t.h + half;
      // Each corner: a mark along the top or bottom edge's line, and one along the side's.
      if (l! > 0) out.push({ x1: t.x - l!, y1: y0, x2: t.x, y2: y0 }, { x1: t.x - l!, y1: y1, x2: t.x, y2: y1 });
      if (r! > 0) out.push({ x1: t.x + t.w, y1: y0, x2: t.x + t.w + r!, y2: y0 }, { x1: t.x + t.w, y1: y1, x2: t.x + t.w + r!, y2: y1 });
      if (u! > 0) out.push({ x1: x0, y1: t.y - u!, x2: x0, y2: t.y }, { x1: x1, y1: t.y - u!, x2: x1, y2: t.y });
      if (d! > 0) out.push({ x1: x0, y1: t.y + t.h, x2: x0, y2: t.y + t.h + d! }, { x1: x1, y1: t.y + t.h, x2: x1, y2: t.y + t.h + d! });
    }
  } else if (drawInterior && s.guides === "lines") {
    // A line along every cut, across the page: in a grid it crosses only bleed and gaps.
    // Each sits half its width outside the cut where there's room; where two cards touch (no
    // bleed, no gap) it sits on the cut.
    const before = (v: number, ends: number[]) => v - Math.max(0, ...ends.filter((e) => e <= v + 0.001));
    const after = (v: number, starts: number[], end: number) => Math.min(end, ...starts.filter((st) => st >= v - 0.001)) - v;
    for (const x of xs) {
      const isLeft = trims.some((t) => Math.abs(t.x - x) < 0.001);
      const free = isLeft ? before(x, faces.map((f) => f.x + f.w)) : after(x, faces.map((f) => f.x), g.pageW);
      const at = isLeft ? x - Math.min(half, free / 2) : x + Math.min(half, free / 2);
      out.push({ x1: at, y1: 0, x2: at, y2: g.pageH });
    }
    for (const y of ys) {
      const isTop = trims.some((t) => Math.abs(t.y - y) < 0.001);
      const free = isTop ? before(y, faces.map((f) => f.y + f.h)) : after(y, faces.map((f) => f.y), g.pageH);
      const at = isTop ? y - Math.min(half, free / 2) : y + Math.min(half, free / 2);
      out.push({ x1: 0, y1: at, x2: g.pageW, y2: at });
    }
  }
  const drawMarginTicks =
    side === "front"
      ? s.marginMarks && s.guides !== "lines"
      : (s.backMarginGuides && (!s.guidesOnBacks || s.guides !== "lines")) || (s.guidesOnBacks && s.marginMarks && s.guides !== "lines");
  if (drawMarginTicks) {
    // Ticks in the margin, in line with each cut, for a paper trimmer.
    const gap = 1;
    for (const x of xs) {
      if (top - gap > 1) out.push({ x1: x, y1: 0, x2: x, y2: top - gap });
      if (g.pageH - bottom - gap > 1) out.push({ x1: x, y1: bottom + gap, x2: x, y2: g.pageH });
    }
    for (const y of ys) {
      if (left - gap > 1) out.push({ x1: 0, y1: y, x2: left - gap, y2: y });
      if (g.pageW - right - gap > 1) out.push({ x1: right + gap, y1: y, x2: g.pageW, y2: y });
    }
  }
  return out;
}

/** Silhouette Studio's registration marks (type 1): a square top left, corner brackets top right and bottom left. */
export const SILHOUETTE = { square: 5, length: 8.89, thickness: 1 } as const;

/** The registration marks as filled rectangles, and the areas cards must keep clear of. */
export function registrationMarks(g: Grid, s: PrintSettings): { marks: Rect[]; clear: Rect[] } {
  if (s.registration === "none") return { marks: [], clear: [] };
  if (s.registration === "scm") {
    // Silhouette Card Maker's, at its length for this paper and card; none where it has no
    // template (marks no template matches would only mislead the machine). Its layouts leave
    // about 0.6 mm between a mark and the nearest card's bleed: cards keep 0.5 mm clear.
    const found = scmFor(s);
    if (!("layout" in found)) return { marks: [], clear: [] };
    const marks = scmMarks(g.pageW, g.pageH, s, found.layout.length);
    const pad = 0.5;
    return { marks, clear: marks.map((m) => ({ x: m.x - pad, y: m.y - pad, w: m.w + 2 * pad, h: m.h + 2 * pad })) };
  }
  const i = s.registrationInset;
  const length = clampedRegLength(s.registrationLength);
  const { square, thickness: t } = SILHOUETTE;
  const h = t / 2;
  const W = g.pageW;
  const H = g.pageH;
  // Centred on the `i` mm corner lines, matching Silhouette Studio and SCM's mark geometry.
  const marks: Rect[] = [
    { x: i - h, y: i - h, w: square + t, h: square + t },
    { x: W - i - length, y: i - h, w: length + h, h: t },
    { x: W - i - h, y: i - h, w: t, h: length + h },
    { x: i - h, y: H - i - h, w: length + h, h: t },
    { x: i - h, y: H - i - length, w: t, h: length + h },
  ];
  const pad = 1.5;
  const clear: Rect[] = marks.map((m) => ({ x: m.x - pad, y: m.y - pad, w: m.w + 2 * pad, h: m.h + 2 * pad }));
  return { marks, clear };
}

/** A rectangle with rounded corners of radius `r`. */
export interface RoundRect extends Rect {
  r: number;
}

/**
 * Where a front is left white around Silhouette registration marks (SCM_CLEAR_ZONE): in each
 * square `zone` at the page's corners, all but the `keep` shapes. For SCM layouts each card keeps
 * `SCM_CLEAR_KEEP` (0.5 mm) past its rounded cut (so corner clearance stays > 2.5 mm); for custom
 * Silhouette layouts each card keeps as much of its bleed as stays outside the marks' clear boxes
 * (stepping down by 0.25 mm to a minimum of `SCM_CLEAR_KEEP`).
 */
export function cornerClearing(g: Grid, s: PrintSettings): { zones: Rect[]; keep: RoundRect[] } | null {
  if (s.registration === "none" || !s.scmClearCorners) return null;
  if (s.registration === "scm" && !("layout" in scmFor(s))) return null;
  // For custom Silhouette layouts, extend corner clearing zones to cover the full mark reach
  // (up to inset 30 + arm 20 + pad 2 = 52 mm) so marks never sit outside the cleared corners.
  const wantedZ = s.registration === "silhouette" ? Math.max(SCM_CLEAR_ZONE, s.registrationInset + clampedRegLength(s.registrationLength) + 2) : SCM_CLEAR_ZONE;
  const z = Math.min(wantedZ, g.pageW / 2, g.pageH / 2);
  const zones = [
    { x: 0, y: 0, w: z, h: z },
    { x: g.pageW - z, y: 0, w: z, h: z },
    { x: 0, y: g.pageH - z, w: z, h: z },
    { x: g.pageW - z, y: g.pageH - z, w: z, h: z },
  ];
  // Keep shapes must stay strictly non-overlapping (fillAround uses even-odd fill, where overlapping keep shapes invert to white).
  const maxGapX = g.cols > 1 ? s.bleed + s.gapX / 2 : Infinity;
  const maxGapY = g.rows > 1 ? s.bleed + s.gapY / 2 : Infinity;
  const maxNoOverlap = Math.min(maxGapX, maxGapY);
  const safeMax = Number.isFinite(maxNoOverlap) ? Math.max(0, maxNoOverlap - 0.01) : Infinity;
  const minK = Math.min(SCM_CLEAR_KEEP, safeMax);
  if (s.registration === "scm") {
    const k = minK;
    const r = scmRadius(s.card) + k;
    const keep = Array.from({ length: g.perPage }, (_, i) => trimOf(frontCell(g, s, i), s))
      .map((t) => ({ x: t.x - k, y: t.y - k, w: t.w + 2 * k, h: t.h + 2 * k, r }))
      .filter((c) => zones.some((zn) => overlaps(c, zn)));
    return { zones, keep };
  }
  const { clear } = registrationMarks(g, s);
  const baseRadius = cutRadius(s);
  const keep = Array.from({ length: g.perPage }, (_, i) => trimOf(frontCell(g, s, i), s))
    .map((t) => {
      const grow = (k: number): RoundRect => ({ x: t.x - k, y: t.y - k, w: t.w + 2 * k, h: t.h + 2 * k, r: baseRadius + k });
      let k = Math.min(Math.max(minK, s.bleed), safeMax);
      while (k > minK && clear.some((c) => overlapsRoundRect(grow(k), c))) k = Math.max(minK, k - 0.25);
      return grow(k);
    })
    .filter((c) => zones.some((zn) => overlaps(c, zn)));
  return { zones, keep };
}

const overlaps = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/** Exact intersection test between a rounded rectangle `rr` and an axis-aligned rectangle `r`. */
function overlapsRoundRect(rr: RoundRect, r: Rect): boolean {
  if (!overlaps(rr, r)) return false;
  const rad = Math.max(0, Math.min(rr.r, rr.w / 2, rr.h / 2));
  if (rad <= 0) return true;
  // A rounded rectangle is the Minkowski sum of its inset core rectangle with a disk of radius `rad`.
  const cx0 = rr.x + rad;
  const cy0 = rr.y + rad;
  const cx1 = rr.x + rr.w - rad;
  const cy1 = rr.y + rr.h - rad;
  const dx = Math.max(cx0 - (r.x + r.w), 0, r.x - cx1);
  const dy = Math.max(cy0 - (r.y + r.h), 0, r.y - cy1);
  return dx * dx + dy * dy < rad * rad - 1e-9;
}

const intersectRect = (a: Rect, b: Rect): Rect | null => {
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.w, b.x + b.w);
  const y1 = Math.min(a.y + a.h, b.y + b.h);
  return x1 > x0 + 1e-6 && y1 > y0 + 1e-6 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
};

/** Whether `r` has any area that lies outside all rectangles in `cover`. */
function hasAreaOutside(r: Rect, cover: Rect[]): boolean {
  let pieces: Rect[] = [r];
  for (const c of cover) {
    const next: Rect[] = [];
    for (const p of pieces) {
      const hit = intersectRect(p, c);
      if (!hit) {
        next.push(p);
        continue;
      }
      if (hit.y > p.y + 1e-6) next.push({ x: p.x, y: p.y, w: p.w, h: hit.y - p.y });
      if (hit.y + hit.h < p.y + p.h - 1e-6) next.push({ x: p.x, y: hit.y + hit.h, w: p.w, h: p.y + p.h - (hit.y + hit.h) });
      if (hit.x > p.x + 1e-6) next.push({ x: p.x, y: hit.y, w: hit.x - p.x, h: hit.h });
      if (hit.x + hit.w < p.x + p.w - 1e-6) next.push({ x: hit.x + hit.w, y: hit.y, w: p.x + p.w - (hit.x + hit.w), h: hit.h });
    }
    pieces = next;
    if (!pieces.length) return false;
  }
  return pieces.length > 0;
}

/** Whether slot `i`'s actual remaining front ink (accounting for custom corner clearing) overlaps any rect in `targets`. */
function customFrontInkHits(g: Grid, s: PrintSettings, slot: number, targets: Rect[], clearing: { zones: Rect[]; keep: RoundRect[] } | null): boolean {
  const cell = frontCell(g, s, slot);
  if (!clearing) return targets.some((t) => overlaps(cell, t));
  const trim = trimOf(cell, s);
  // Find this slot's kept shape inside the corner zones, if any.
  const kept = clearing.keep.find((k) => overlaps(k, trim) && Math.abs(k.x + k.w / 2 - (trim.x + trim.w / 2)) < 0.01 && Math.abs(k.y + k.h / 2 - (trim.y + trim.h / 2)) < 0.01);
  for (const target of targets) {
    const hit = intersectRect(cell, target);
    if (!hit) continue;
    // Any remaining ink inside the clearing zones (from rounded `kept` intersecting `hit`) or un-cleared bleed outside the zones counts as a hit.
    if (kept && overlapsRoundRect(kept, hit)) return true;
    if (hasAreaOutside(hit, clearing.zones)) return true;
  }
  return false;
}

/** Slots among `slots` whose remaining front ink a registration mark would print on. */
export function slotsUnderMarks(g: Grid, s: PrintSettings, slots: number[]): number[] {
  const { marks } = registrationMarks(g, s);
  const clearing = s.registration === "silhouette" ? cornerClearing(g, s) : null;
  return slots.filter((i) => (s.registration === "silhouette" ? customFrontInkHits(g, s, i, marks, clearing) : marks.some((m) => overlaps(frontCell(g, s, i), m))));
}

/**
 * Slots whose card trim runs outside Silhouette Studio's cut border (the marks' inset in from
 * every page edge; on borderless SCM templates' enlarged page, the borderless marks' 3.5 mm).
 * Studio leaves edges outside the cut border uncut.
 */
const cutBorderInset = (s: Pick<PrintSettings, "registration" | "registrationInset" | "scmBorderless">) =>
  s.registration === "scm" ? (s.scmBorderless ? SCM_BORDERLESS_INSET : SCM_INSET) : s.registrationInset;

export function slotsOutsideCutBorder(g: Grid, s: PrintSettings, slots: number[]): number[] {
  if (s.registration === "none") return [];
  const i = cutBorderInset(s);
  const e = 0.001;
  return slots.filter((slot) => {
    const t = trimOf(frontCell(g, s, slot), s);
    return t.x < i - e || t.y < i - e || t.x + t.w > g.pageW - i + e || t.y + t.h > g.pageH - i + e;
  });
}

/**
 * Slots among `slots` whose card (with its bleed) prints in the bands a Cameo 5 Alpha scans for
 * Silhouette Card Maker's 4 marks (scmAlphaBands): none with 3 marks or another kind.
 */
export function slotsInAlphaBands(g: Grid, s: PrintSettings, slots: number[]): number[] {
  if (s.registration !== "scm" || s.scmMarks !== 4) return [];
  const found = scmFor(s);
  if (!("layout" in found)) return [];
  const bands = scmAlphaBands(g.pageW, g.pageH, s, found.layout.length);
  return slots.filter((i) => bands.some((b) => overlaps(frontCell(g, s, i), b)));
}

const slotList = (slots: number[]) => (slots.length === 1 ? `slot ${slots[0]! + 1}` : `slots ${slots.slice(0, -1).map((i) => i + 1).join(", ")} and ${slots[slots.length - 1]! + 1}`);

/** What the Cameo 5 Alpha's bands mean for these slots, and the way out. */
export const alphaBandWords = (slots: number[]) =>
  `The cards in ${slotList(slots)} sit where a Cameo 5 Alpha scans for 4 marks, so the cut may land off. Use 3 marks (CAMEO 5 in Studio).`;

/** Problems a layout has beyond fitting: cards over or too near the registration marks, outside Studio's cut border, or in a Cameo 5 Alpha's scan bands. */
export function layoutWarnings(g: Grid, s: PrintSettings): string[] {
  const out: string[] = [];
  if (g.problem) return out;
  const { clear } = registrationMarks(g, s);
  const skip = new Set(s.skip);
  const used = Array.from({ length: g.perPage }, (_, i) => i).filter((i) => !skip.has(i));
  const banded = slotsInAlphaBands(g, s, used);
  if (banded.length) out.push(alphaBandWords(banded));
  const clearing = s.registration === "silhouette" ? cornerClearing(g, s) : null;
  const hit = used.filter((i) => {
    if (banded.includes(i)) return false;
    return s.registration === "silhouette" ? customFrontInkHits(g, s, i, clear, clearing) : clear.some((c) => overlaps(frontCell(g, s, i), c));
  });
  if (hit.length)
    out.push(
      s.registration === "scm"
        ? `The cards in ${slotList(hit)} come too near a registration mark: lay the sheet out for Silhouette Card Maker again (Cutting machine).`
        : `The cards in ${slotList(hit)} cover a registration mark: leave those slots empty, use fewer columns or rows, shorter mark arms, or a smaller inset.`,
    );
  const outside = slotsOutsideCutBorder(g, s, used);
  if (outside.length) {
    const inset = cutBorderInset(s);
    out.push(
      `The cards in ${slotList(outside)} run past Silhouette Studio's cut border (${inset} mm in from the page edges once marks are on), so that edge won't be cut. Use less bleed, a smaller gap, or fewer columns or rows.`,
    );
  }
  return out;
}

function rawSheetMargins(
  g: Grid,
  s: PrintSettings,
  slots?: number[],
  side: "front" | "back" = "front",
): { left: number; right: number; top: number; bottom: number } | null {
  if ((side === "front" ? g.problem : g.backProblem) || !g.perPage) return null;
  const skip = new Set(s.skip);
  const used = slots?.length ? slots : Array.from({ length: g.perPage }, (_, i) => i).filter((i) => !skip.has(i));
  const active = used.length ? used : Array.from({ length: g.perPage }, (_, i) => i);
  const filled = side === "back" ? new Set(active) : undefined;
  const c = { x: g.pageW / 2, y: g.pageH / 2 };
  const turn = side === "back" ? s.backRotate : 0;
  const areas = active.map((i) => turnedBox(printedArea(g, s, i, side, s.bleed, filled), c, turn));
  return {
    left: Math.min(...areas.map((a) => a.x)),
    right: g.pageW - Math.max(...areas.map((a) => a.x + a.w)),
    top: Math.min(...areas.map((a) => a.y)),
    bottom: g.pageH - Math.max(...areas.map((a) => a.y + a.h)),
  };
}

/** Printed sheet margins (mm from each paper edge to the nearest printed ink, including rotated outer back bleed on backs). */
export function sheetMargins(
  g: Grid,
  s: PrintSettings,
  slots?: number[],
  side: "front" | "back" = "front",
): { left: number; right: number; top: number; bottom: number } | null {
  const m = rawSheetMargins(g, s, slots, side);
  if (!m) return null;
  const round = (v: number) => Math.round(v * 10) / 10;
  return { left: round(m.left), right: round(m.right), top: round(m.top), bottom: round(m.bottom) };
}

/**
 * The final 1.5 inches (38.1 mm) of a sheet exiting an inkjet printer, where stiff card stock
 * releases from the main rear feed pinch roller and can kick or micro-slip on fine card text.
 */
export const TRAILING_EDGE_ZONE_MM = 38.1;

export interface FrontFeedEdges {
  /** Which edge of the layout enters the printer first on Page 1 (fronts). */
  leading: "top" | "left" | "right";
  /** Which edge of the layout exits the printer last on Page 1 (the trailing 1.5-inch zone). */
  trailing: "bottom" | "left" | "right";
  /** True when Yama emits a portrait PDF page so physical leading/trailing edges are fixed. */
  known: boolean;
}

/** Which edges of the layout enter first (leading) and exit last (trailing) when printing fronts. */
export function frontFeedEdges(g: Pick<Grid, "pageW" | "pageH">, s: Pick<PrintSettings, "flip">): FrontFeedEdges {
  if (g.pageW <= g.pageH) return { leading: "top", trailing: "bottom", known: true };
  // Turned over by hand, a landscape layout rotates 90° CCW onto portrait PDF pages: its right
  // edge sits at the top of Page 1 (feeds first) and its left edge (with the ■ mark and ▼ arrows)
  // sits at the bottom of Page 1 (the trailing tail end).
  if (turnedToPortrait(g, s)) return { leading: "right", trailing: "left", known: true };
  return { leading: "right", trailing: "left", known: false };
}

/**
 * Convert a Silhouette Card Maker layout (bordered or borderless) to an equivalent custom
 * Silhouette layout at 10 mm inset while preserving the user's `scmClearCorners` and
 * `backMarginGuides` preferences, so shifting `offsetX` / `offsetY` keeps `.studio3` / `.dxf` cut
 * files aligned without SCM template-mismatch warnings. Non-SCM layouts return a shallow copy.
 */
export function customSilhouetteFromScm(s: PrintSettings): PrintSettings {
  if (s.registration !== "scm") return { ...s };
  return {
    ...s,
    registration: "silhouette",
    scmBorderless: false,
    registrationInset: SCM_INSET,
    registrationLength: activeRegistrationLength(s),
    roundCorners: true,
    cornerRadius: scmRadius(s.card),
    scmClearCorners: s.scmClearCorners,
    guides: "none",
    marginMarks: false,
    guidesOnBacks: false,
    backMarginGuides: s.backMarginGuides,
  };
}

/**
 * Validated conversion from a 3-mark Silhouette Card Maker layout to custom Silhouette at 10 mm
 * inset: returns the converted settings only when every card fits on fronts and backs with zero
 * mark-collision or cut-border warnings (rejecting e.g. borderless 3 × 3 Letter sheets that do not
 * fit inside a 10 mm Studio cut border).
 */
export function validCustomSilhouetteFromScm(s: PrintSettings): PrintSettings | null {
  if (s.registration !== "scm" || s.scmMarks !== 3) return null;
  const cand = customSilhouetteFromScm(s);
  const cg = grid(cand);
  if (cg.problem || cg.backProblem || !cg.perPage) return null;
  if (layoutWarnings(cg, cand).length > 0) return null;
  const skip = new Set(cand.skip);
  const used = Array.from({ length: cg.perPage }, (_, i) => i).filter((i) => !skip.has(i));
  if (!used.length) return null;
  const { pageW, pageH, trims } = sheetTrims(cand, used);
  if (cutBorderProblem(pageW, pageH, cutTrims(trims, cand), cand)) return null;
  return cand;
}

type Pt2 = [number, number];

function clipPolyHalfPlane(poly: Pt2[], ax: number, ay: number, rhs: number): Pt2[] {
  const n = poly.length;
  if (!n) return [];
  const out: Pt2[] = [];
  let prev = poly[n - 1]!;
  let prevVal = ax * prev[0] + ay * prev[1] - rhs;
  for (let i = 0; i < n; i++) {
    const curr = poly[i]!;
    const currVal = ax * curr[0] + ay * curr[1] - rhs;
    const prevIn = prevVal >= -1e-9;
    const currIn = currVal >= -1e-9;
    if (prevIn !== currIn) {
      const denom = prevVal - currVal;
      const t = Math.abs(denom) > 1e-15 ? prevVal / denom : 0.5;
      out.push([prev[0] + t * (curr[0] - prev[0]), prev[1] + t * (curr[1] - prev[1])]);
    }
    if (currIn) out.push(curr);
    prev = curr;
    prevVal = currVal;
  }
  return out;
}

export interface ShiftNoteContext {
  /** Sheet count on this grid (>= 1), so multi-sheet duplex `PAGE 2N` / `PAGE 2N-1` notes are preserved. */
  sheets?: number;
  /** Project cards; when given, sheet count is computed for each grid via `paginate`. */
  cards?: readonly PrintCard[];
  /** Explicit note text to preserve on fronts and backs in addition to sheet page notes. */
  noteText?: string;
  /** Original layout before a preset re-grids or changes orientation, so existing note guarantees carry into candidate grids. */
  origin?: PrintSettings;
  /** Minimum movement magnitude (mm) toward the leading edge required by a clearance preset before enumeration. */
  minAdvanceMm?: number;
}

function countFittingFeedNotes(
  g: Grid,
  s: PrintSettings,
  sheets: number,
  side: "front" | "back",
): { fitting: number; missing: number } {
  if (!s.feedNotes || g.problem || !g.perPage || sheets < 1) return { fitting: 0, missing: Math.max(0, sheets) };
  const maxPage = side === "front" ? 2 * sheets : 2 * sheets - 1;
  const wantEven = side === "front";
  const words = feedWords(s);
  let fitting = 0;
  for (let d = 1; ; d++) {
    const lo = d === 1 ? 1 : 10 ** (d - 1);
    if (lo > maxPage) break;
    const hi = Math.min(maxPage, 10 ** d - 1);
    const first = (lo % 2 === 0) === wantEven ? lo : lo + 1;
    const last = (hi % 2 === 0) === wantEven ? hi : hi - 1;
    if (first > last) continue;
    const count = (last - first) / 2 + 1;
    if (feedNote(g, s, `PAGE ${first}: ${words}`, side)) fitting += count;
  }
  return { fitting, missing: sheets - fitting };
}

const roundTenth = (v: number) => Math.round(v * 10) / 10;

function makeShiftEvaluator(base: PrintSettings, g0: Grid, used: number[], noteCtx?: ShiftNoteContext) {
  const minEdge = 3.5;
  const baseF = rawSheetMargins(g0, base, used, "front");
  const baseB = rawSheetMargins(g0, base, used, "back");
  const originS = noteCtx?.origin ?? base;
  const originG = originS === base ? g0 : grid(originS);
  const originSheets = Math.max(
    1,
    noteCtx?.cards?.length
      ? paginate(noteCtx.cards as PrintCard[], originS, originG).length
      : (noteCtx?.sheets ?? 1),
  );
  const candSheets = Math.max(
    1,
    noteCtx?.cards?.length
      ? paginate(noteCtx.cards as PrintCard[], base, g0).length
      : (noteCtx?.sheets ?? 1),
  );
  const originFront = countFittingFeedNotes(originG, originS, originSheets, "front");
  const originBack = countFittingFeedNotes(originG, originS, originSheets, "back");
  const minRequiredFront = Math.min(candSheets, originFront.fitting);
  const minRequiredBack = Math.min(candSheets, originBack.fitting);
  const hadExplicitFront = !!(originS.feedNotes && noteCtx?.noteText && feedNote(originG, originS, noteCtx.noteText, "front"));
  const hadExplicitBack = !!(originS.feedNotes && noteCtx?.noteText && feedNote(originG, originS, noteCtx.noteText, "back"));

  const requiredNoteWidth = (
    sheets: number,
    minFitting: number,
    maxMissing: number,
    explicit: boolean,
    side: "front" | "back",
  ): number => {
    const req = explicit && noteCtx?.noteText ? helveticaWidth(noteCtx.noteText, MIN_NOTE_PT) : 0;
    if (minFitting <= 0) return req;
    const maxPage = side === "front" ? 2 * sheets : 2 * sheets - 1;
    const wantEven = side === "front";
    const words = feedWords(base);
    let cum = 0;
    let bucketReq = 0;
    for (let d = 1; ; d++) {
      const lo = d === 1 ? 1 : 10 ** (d - 1);
      if (lo > maxPage) break;
      const hi = Math.min(maxPage, 10 ** d - 1);
      const first = (lo % 2 === 0) === wantEven ? lo : lo + 1;
      const last = (hi % 2 === 0) === wantEven ? hi : hi - 1;
      if (first > last) continue;
      cum += (last - first) / 2 + 1;
      const w = helveticaWidth(`PAGE ${first}: ${words}`, MIN_NOTE_PT);
      if (cum >= minFitting && sheets - cum <= maxMissing) {
        bucketReq = w;
        break;
      }
    }
    return Math.max(req, bucketReq);
  };

  const frontReqW = base.feedNotes ? requiredNoteWidth(candSheets, minRequiredFront, originFront.missing, hadExplicitFront, "front") : 0;
  const backReqW = base.feedNotes ? requiredNoteWidth(candSheets, minRequiredBack, originBack.missing, hadExplicitBack, "back") : 0;
  const noteEdges = feedNoteEdges(g0, base);
  const buildEdgeBounds = (reqW: number): { edge: FeedEdge; min: number; max: number }[] | null => {
    if (reqW <= 0) return null;
    const eps = 1e-4;
    const minM = MARGIN + 1.6 - eps;
    const out: { edge: FeedEdge; min: number; max: number }[] = [];
    for (const edge of noteEdges) {
      const along = upASide(edge) ? g0.pageH : g0.pageW;
      const span = Math.min(140, along - 80);
      if (span < 40) continue;
      if (!turnedByHand(base)) {
        if (reqW <= span - 12 + eps) out.push({ edge, min: minM, max: Infinity });
      } else {
        const avail4Arrow = span - 12 - reqW;
        if (avail4Arrow < 3.2 - eps) continue;
        if (avail4Arrow >= 8.8 - eps) out.push({ edge, min: minM, max: Infinity });
        else out.push({ edge, min: minM, max: MARGIN + avail4Arrow / 2 + eps });
      }
    }
    return out;
  };
  const frontNoteBounds = buildEdgeBounds(frontReqW);
  const backNoteBounds = buildEdgeBounds(backReqW);

  // Unshifted (offsetX = 0, offsetY = 0) ink and trim bounds for O(1) exact linear pruning across
  // 0.1 mm grids before running full mark/guide/feed-note checks.
  const zBase: PrintSettings = { ...base, offsetX: 0, offsetY: 0 };
  const filled = new Set(used);
  const c = { x: g0.pageW / 2, y: g0.pageH / 2 };
  const fAreas0 = used.map((i) => printedArea(g0, zBase, i, "front", zBase.bleed));
  const bAreas0 = used.map((i) => turnedBox(printedArea(g0, zBase, i, "back", zBase.bleed, filled), c, zBase.backRotate));
  const fNoteAreas0 = frontNoteBounds ? printedAreasOnPaper(g0, zBase, "front") : [];
  const bNoteAreas0 = backNoteBounds ? printedAreasOnPaper(g0, zBase, "back") : [];
  const fnm0 = marginsAround(g0, fNoteAreas0);
  const bnm0 = marginsAround(g0, bNoteAreas0);
  const fm0 = {
    left: Math.min(...fAreas0.map((a) => a.x)),
    right: g0.pageW - Math.max(...fAreas0.map((a) => a.x + a.w)),
    top: Math.min(...fAreas0.map((a) => a.y)),
    bottom: g0.pageH - Math.max(...fAreas0.map((a) => a.y + a.h)),
  };
  const bm0 = {
    left: Math.min(...bAreas0.map((a) => a.x)),
    right: g0.pageW - Math.max(...bAreas0.map((a) => a.x + a.w)),
    top: Math.min(...bAreas0.map((a) => a.y)),
    bottom: g0.pageH - Math.max(...bAreas0.map((a) => a.y + a.h)),
  };
  const trims0 = used.map((i) => trimOf(frontCell(g0, zBase, i), zBase));
  const trimBox0 = {
    x0: Math.min(...trims0.map((t) => t.x)),
    x1: Math.max(...trims0.map((t) => t.x + t.w)),
    y0: Math.min(...trims0.map((t) => t.y)),
    y1: Math.max(...trims0.map((t) => t.y + t.h)),
  };
  const cutInset = base.registration === "none" ? 0 : cutBorderInset(base);
  const rad = (base.backRotate * Math.PI) / 180;
  const cosB = Math.cos(rad);
  const sinB = Math.sin(rad);

  const fFloorMoved = minEdge - 0.01;
  const fFloorKept = {
    left: (baseF ? Math.min(minEdge, baseF.left) : minEdge) - 0.01,
    right: (baseF ? Math.min(minEdge, baseF.right) : minEdge) - 0.01,
    top: (baseF ? Math.min(minEdge, baseF.top) : minEdge) - 0.01,
    bottom: (baseF ? Math.min(minEdge, baseF.bottom) : minEdge) - 0.01,
  };
  const bFloorKept = {
    left: (baseB ? Math.min(minEdge, baseB.left) : minEdge) - 0.01,
    right: (baseB ? Math.min(minEdge, baseB.right) : minEdge) - 0.01,
    top: (baseB ? Math.min(minEdge, baseB.top) : minEdge) - 0.01,
    bottom: (baseB ? Math.min(minEdge, baseB.bottom) : minEdge) - 0.01,
  };

  // Conservative floating-point slack on O(1) linear pruning so IEEE-754 rounding never rejects a
  // boundary point that full `rawSheetMargins` / `cutBorderProblem` accepts.
  const pruneEps = 1e-5;
  const quickPass = (ox: number, oy: number, movedX: boolean, movedY: boolean): boolean => {
    if (cutInset > 0) {
      const lim = cutInset - 0.02 - pruneEps;
      if (trimBox0.x0 + ox < lim || trimBox0.x1 + ox > g0.pageW - lim) return false;
      if (trimBox0.y0 + oy < lim || trimBox0.y1 + oy > g0.pageH - lim) return false;
      if (trimBox0.x0 + ox - base.cutShiftX < lim || trimBox0.x1 + ox - base.cutShiftX > g0.pageW - lim) return false;
      if (trimBox0.y0 + oy - base.cutShiftY < lim || trimBox0.y1 + oy - base.cutShiftY > g0.pageH - lim) return false;
    }
    const flx = (movedX ? fFloorMoved : fFloorKept.left) - pruneEps;
    const frx = (movedX ? fFloorMoved : fFloorKept.right) - pruneEps;
    const fty = (movedY ? fFloorMoved : fFloorKept.top) - pruneEps;
    const fby = (movedY ? fFloorMoved : fFloorKept.bottom) - pruneEps;
    if (fm0.left + ox < flx || fm0.right - ox < frx || fm0.top + oy < fty || fm0.bottom - oy < fby) return false;

    const dbx = g0.mirrorColumns ? -ox : ox;
    const dby = g0.mirrorColumns ? oy : -oy;
    const rdx = dbx * cosB - dby * sinB;
    const rdy = dbx * sinB + dby * cosB;
    const blx = (movedX ? fFloorMoved : bFloorKept.left) - pruneEps;
    const brx = (movedX ? fFloorMoved : bFloorKept.right) - pruneEps;
    const bty = (movedY ? fFloorMoved : bFloorKept.top) - pruneEps;
    const bby = (movedY ? fFloorMoved : bFloorKept.bottom) - pruneEps;
    if (bm0.left + rdx < blx || bm0.right - rdx < brx || bm0.top + rdy < bty || bm0.bottom - rdy < bby) return false;

    if (movedX || movedY || originS !== base) {
      if (frontNoteBounds) {
        if (!frontNoteBounds.length) return false;
        let ok = false;
        for (const b of frontNoteBounds) {
          const m = fnm0[b.edge] + MARGIN_GROWS[b.edge].x * ox + MARGIN_GROWS[b.edge].y * oy;
          if (m >= b.min && m <= b.max) {
            ok = true;
            break;
          }
        }
        if (!ok) return false;
      }
      if (backNoteBounds) {
        if (!backNoteBounds.length) return false;
        let ok = false;
        for (const b of backNoteBounds) {
          const m = bnm0[b.edge] + MARGIN_GROWS[b.edge].x * rdx + MARGIN_GROWS[b.edge].y * rdy;
          if (m >= b.min && m <= b.max) {
            ok = true;
            break;
          }
        }
        if (!ok) return false;
      }
    }
    return true;
  };

  const safe = (cand: PrintSettings, movedX: boolean, movedY: boolean): boolean => {
    if (!quickPass(cand.offsetX, cand.offsetY, movedX, movedY)) return false;
    const cg = grid(cand);
    if (cg.problem || cg.backProblem) return false;
    if (cand.registration === "scm" && scmProblem(cand)) return false;
    const fm = rawSheetMargins(cg, cand, used, "front");
    const bm = rawSheetMargins(cg, cand, used, "back");
    if (!fm || !bm) return false;
    for (const k of ["left", "right", "top", "bottom"] as const) {
      if (fm[k] < -0.01 || bm[k] < -0.01) return false;
    }
    const checkEdge = (k: "left" | "right" | "top" | "bottom", moved: boolean) => {
      const fFloor = moved ? minEdge : baseF ? Math.min(minEdge, baseF[k]) : minEdge;
      const bFloor = moved ? minEdge : baseB ? Math.min(minEdge, baseB[k]) : minEdge;
      return fm[k] >= fFloor - 0.01 && bm[k] >= bFloor - 0.01;
    };
    if (!checkEdge("left", movedX) || !checkEdge("right", movedX)) return false;
    if (!checkEdge("top", movedY) || !checkEdge("bottom", movedY)) return false;
    if (layoutWarnings(cg, cand).length > 0) return false;
    const { pageW, pageH, trims } = sheetTrims(cand, used);
    if (cutBorderProblem(pageW, pageH, cutTrims(trims, cand), cand)) return false;
    if (movedX || movedY || originS !== base) {
      if (minRequiredFront > 0) {
        const cf = countFittingFeedNotes(cg, cand, candSheets, "front");
        if (cf.missing > originFront.missing || cf.fitting < minRequiredFront) return false;
      }
      if (minRequiredBack > 0) {
        const cb = countFittingFeedNotes(cg, cand, candSheets, "back");
        if (cb.missing > originBack.missing || cb.fitting < minRequiredBack) return false;
      }
      if (hadExplicitFront && noteCtx?.noteText && !feedNote(cg, cand, noteCtx.noteText, "front")) return false;
      if (hadExplicitBack && noteCtx?.noteText && !feedNote(cg, cand, noteCtx.noteText, "back")) return false;
    }
    return true;
  };

  const clampMovedBox = (
    oxLo0: number,
    oxHi0: number,
    oyLo0: number,
    oyHi0: number,
  ): { oxLo: number; oxHi: number; oyLo: number; oyHi: number } | null => {
    let oxLo = oxLo0;
    let oxHi = oxHi0;
    let oyLo = oyLo0;
    let oyHi = oyHi0;
    if (cutInset > 0) {
      const lim = cutInset - 0.02 - pruneEps;
      oxLo = Math.max(oxLo, lim - trimBox0.x0, lim + base.cutShiftX - trimBox0.x0);
      oxHi = Math.min(oxHi, g0.pageW - lim - trimBox0.x1, g0.pageW - lim + base.cutShiftX - trimBox0.x1);
      oyLo = Math.max(oyLo, lim - trimBox0.y0, lim + base.cutShiftY - trimBox0.y0);
      oyHi = Math.min(oyHi, g0.pageH - lim - trimBox0.y1, g0.pageH - lim + base.cutShiftY - trimBox0.y1);
    }
    oxLo = Math.max(oxLo, Math.min(fFloorMoved, fFloorKept.left) - pruneEps - fm0.left);
    oxHi = Math.min(oxHi, fm0.right - (Math.min(fFloorMoved, fFloorKept.right) - pruneEps));
    oyLo = Math.max(oyLo, Math.min(fFloorMoved, fFloorKept.top) - pruneEps - fm0.top);
    oyHi = Math.min(oyHi, fm0.bottom - (Math.min(fFloorMoved, fFloorKept.bottom) - pruneEps));
    if (oxLo > oxHi + pruneEps || oyLo > oyHi + pruneEps) return null;

    // Intersect exact 2D half-planes for rotated (or unrotated) back printable margins and feed-note bounds.
    const sx = g0.mirrorColumns ? -1 : 1;
    const sy = g0.mirrorColumns ? 1 : -1;
    const rxx = sx * cosB;
    const rxy = -sy * sinB;
    const ryx = sx * sinB;
    const ryy = sy * cosB;
    const blFloor = Math.min(fFloorMoved, bFloorKept.left) - pruneEps;
    const brFloor = Math.min(fFloorMoved, bFloorKept.right) - pruneEps;
    const btFloor = Math.min(fFloorMoved, bFloorKept.top) - pruneEps;
    const bbFloor = Math.min(fFloorMoved, bFloorKept.bottom) - pruneEps;

    let basePoly: Pt2[] = [
      [oxLo, oyLo],
      [oxHi, oyLo],
      [oxHi, oyHi],
      [oxLo, oyHi],
    ];
    basePoly = clipPolyHalfPlane(basePoly, rxx, rxy, blFloor - bm0.left);
    basePoly = clipPolyHalfPlane(basePoly, -rxx, -rxy, brFloor - bm0.right);
    basePoly = clipPolyHalfPlane(basePoly, ryx, ryy, btFloor - bm0.top);
    basePoly = clipPolyHalfPlane(basePoly, -ryx, -ryy, bbFloor - bm0.bottom);
    if (!basePoly.length) return null;

    let polys: Pt2[][] = [basePoly];

    if (frontNoteBounds !== null) {
      if (!frontNoteBounds.length) return null;
      const next: Pt2[][] = [];
      for (const p of polys) {
        for (const b of frontNoteBounds) {
          const { x: ax, y: ay } = MARGIN_GROWS[b.edge];
          const c0 = fnm0[b.edge];
          let q = clipPolyHalfPlane(p, ax, ay, b.min - c0 - pruneEps);
          if (q.length && Number.isFinite(b.max)) {
            q = clipPolyHalfPlane(q, -ax, -ay, c0 - b.max - pruneEps);
          }
          if (q.length) next.push(q);
        }
      }
      if (!next.length) return null;
      polys = next;
    }

    if (backNoteBounds !== null) {
      if (!backNoteBounds.length) return null;
      const next: Pt2[][] = [];
      for (const p of polys) {
        for (const b of backNoteBounds) {
          const grows = MARGIN_GROWS[b.edge];
          const ax = grows.x * rxx + grows.y * ryx;
          const ay = grows.x * rxy + grows.y * ryy;
          const c0 = bnm0[b.edge];
          let q = clipPolyHalfPlane(p, ax, ay, b.min - c0 - pruneEps);
          if (q.length && Number.isFinite(b.max)) {
            q = clipPolyHalfPlane(q, -ax, -ay, c0 - b.max - pruneEps);
          }
          if (q.length) next.push(q);
        }
      }
      if (!next.length) return null;
      polys = next;
    }

    let cOxLo = Infinity;
    let cOxHi = -Infinity;
    let cOyLo = Infinity;
    let cOyHi = -Infinity;
    for (const p of polys) {
      for (const [px, py] of p) {
        if (px < cOxLo) cOxLo = px;
        if (px > cOxHi) cOxHi = px;
        if (py < cOyLo) cOyLo = py;
        if (py > cOyHi) cOyHi = py;
      }
    }
    if (cOxLo > cOxHi + pruneEps || cOyLo > cOyHi + pruneEps) return null;
    return {
      oxLo: Math.max(oxLo0, cOxLo),
      oxHi: Math.min(oxHi0, cOxHi),
      oyLo: Math.max(oyLo0, cOyLo),
      oyHi: Math.min(oyHi0, cOyHi),
    };
  };

  return { quickPass, safe, clampMovedBox };
}

/**
 * Shift the card grid as close to a leading paper edge (`"top"`, `"left"`, or `"right"`) as safely
 * fits (evaluated at exact 0.1 mm steps across the full range) without crossing Silhouette
 * registration marks, cut borders, existing turn-over feed notes, or the printer's unprintable
 * 3.5 mm margin on either fronts or rotated backs (including outer back bleed). Any SCM layout
 * (bordered or borderless) is converted to validated custom Silhouette marks at 10 mm inset so
 * moving off-centre never invalidates an SCM template. Returns `null` if no safe shift exists.
 */
export function leadingEdgeShift(s: PrintSettings, edge: "top" | "left" | "right", noteCtx?: ShiftNoteContext): PrintSettings | null {
  const fromScm = s.registration === "scm";
  const base = customSilhouetteFromScm(s);
  const g0 = grid(base);
  if (g0.problem || !g0.perPage) return null;
  const skip = new Set(base.skip);
  const used = Array.from({ length: g0.perPage }, (_, i) => i).filter((i) => !skip.has(i));
  if (!used.length) return null;
  const axis: "offsetX" | "offsetY" = edge === "top" ? "offsetY" : "offsetX";
  const dir = edge === "right" ? 1 : -1;
  const origin = noteCtx?.origin ?? s;
  const { quickPass, safe, clampMovedBox } = makeShiftEvaluator(base, g0, used, { ...noteCtx, origin });
  const minAdvanceSteps = noteCtx?.minAdvanceMm !== undefined ? Math.ceil((noteCtx.minAdvanceMm - 1e-6) * 10) : -Infinity;
  const minSteps = Math.max(minAdvanceSteps, Math.min(0, Math.round(roundTenth(dir * base[axis]) * 10)));
  let bestVal: number | null =
    origin === s && !fromScm && dir * base[axis] >= (noteCtx?.minAdvanceMm ?? -Infinity) - 1e-4 && safe(base, false, false) ? base[axis] : null;
  const rawLo = dir === 1 ? minSteps / 10 : -80;
  const rawHi = dir === 1 ? 80 : -minSteps / 10;
  const box =
    axis === "offsetX"
      ? clampMovedBox(rawLo, rawHi, base.offsetY, base.offsetY)
      : clampMovedBox(base.offsetX, base.offsetX, rawLo, rawHi);
  if (box) {
    const cLo = axis === "offsetX" ? box.oxLo : box.oyLo;
    const cHi = axis === "offsetX" ? box.oxHi : box.oyHi;
    const stepLo = Math.max(minSteps, Math.floor(((dir === 1 ? cLo : -cHi) - 1e-4) * 10));
    const stepHi = Math.min(800, Math.ceil(((dir === 1 ? cHi : -cLo) + 1e-4) * 10));
    for (let step = stepLo; step <= stepHi; step++) {
      const mag = step / 10;
      const val = step === 0 ? 0 : roundTenth(dir * mag);
      const ox = axis === "offsetX" ? val : base.offsetX;
      const oy = axis === "offsetY" ? val : base.offsetY;
      const movedX = axis === "offsetX" && Math.abs(val - base.offsetX) > 1e-6;
      const movedY = axis === "offsetY" && Math.abs(val - base.offsetY) > 1e-6;
      if (!quickPass(ox, oy, movedX, movedY)) continue;
      if (safe({ ...base, [axis]: val }, movedX, movedY)) {
        if (bestVal === null || dir * val > dir * bestVal + 1e-6) bestVal = val;
      }
    }
  }
  if (bestVal === null) return null;
  // Don't convert an SCM layout to custom Silhouette if no actual shift was possible.
  if (fromScm && Math.abs(bestVal - base[axis]) <= 1e-6) return null;
  return { ...base, [axis]: bestVal };
}

/**
 * Shift the card grid away from the sheet's trailing edge and (on landscape layouts when
 * `opts.down` is true, the default) downward on the page away from the two top registration marks
 * (`■` top-left and `┐` top-right) toward the mark-free bottom-right corner. Evaluates the exact
 * 0.1 mm 2D grid (pruned in O(1) by closed-form front/back/cut bounds) so narrow feasible windows
 * and top-mark clearances are never missed and existing turn-over feed notes are preserved on both axes.
 */
export function trailingEdgeShift(
  s: PrintSettings,
  opts?: { awayFrom?: "left" | "right" | "bottom"; down?: boolean } & ShiftNoteContext,
): PrintSettings | null {
  const fromScm = s.registration === "scm";
  const base = customSilhouetteFromScm(s);
  const g0 = grid(base);
  if (g0.problem || !g0.perPage) return null;
  const awayFrom = opts?.awayFrom ?? frontFeedEdges(g0, base).trailing;
  if (awayFrom === "bottom") return leadingEdgeShift(s, "top", opts);
  const leadEdge = awayFrom === "left" ? "right" : "left";
  if (opts?.down === false) return leadingEdgeShift(s, leadEdge, opts);

  const skip = new Set(base.skip);
  const used = Array.from({ length: g0.perPage }, (_, i) => i).filter((i) => !skip.has(i));
  if (!used.length) return null;
  const dirX = awayFrom === "left" ? 1 : -1;
  const gridW = g0.cols * g0.cellW + Math.max(0, g0.cols - 1) * base.gapX;
  const gridH = g0.rows * g0.cellH + Math.max(0, g0.rows - 1) * base.gapY;
  const minAdvanceSteps = opts?.minAdvanceMm !== undefined ? Math.ceil((opts.minAdvanceMm - 1e-6) * 10) : -Infinity;
  const minMagXSteps = Math.max(minAdvanceSteps, Math.min(0, Math.round(roundTenth(dirX * base.offsetX) * 10)));
  const maxMagXSteps = Math.min(800, Math.max(0, Math.ceil(((g0.pageW - (gridW - 2 * base.bleed)) / 2 + 2) * 10)));
  const minDySteps = base.offsetY < 0 ? Math.round(roundTenth(base.offsetY) * 10) : 0;
  const maxDySteps = Math.min(800, Math.max(0, Math.ceil(((g0.pageH - (gridH - 2 * base.bleed)) / 2 + 2) * 10)));
  const origin = opts?.origin ?? s;
  const { quickPass, safe, clampMovedBox } = makeShiftEvaluator(base, g0, used, { ...opts, origin });

  const validAt = (magX: number, dy: number): PrintSettings | null => {
    const ox = magX === 0 ? 0 : roundTenth(dirX * magX);
    const oy = dy === 0 ? 0 : roundTenth(dy);
    const movedX = Math.abs(ox - base.offsetX) > 1e-6;
    const movedY = Math.abs(oy - base.offsetY) > 1e-6;
    if (!quickPass(ox, oy, movedX, movedY)) return null;
    const cand: PrintSettings = { ...base, offsetX: ox, offsetY: oy };
    return safe(cand, movedX, movedY) ? cand : null;
  };

  let best: { magX: number; dy: number; settings: PrintSettings } | null = null;
  if (origin === s && !fromScm && dirX * base.offsetX >= (opts?.minAdvanceMm ?? -Infinity) - 1e-4 && safe(base, false, false)) {
    best = { magX: base.offsetX === 0 ? 0 : dirX * base.offsetX, dy: base.offsetY, settings: base };
  }
  const rawOxLo = dirX === 1 ? minMagXSteps / 10 : -maxMagXSteps / 10;
  const rawOxHi = dirX === 1 ? maxMagXSteps / 10 : -minMagXSteps / 10;
  const box = clampMovedBox(rawOxLo, rawOxHi, minDySteps / 10, maxDySteps / 10);
  if (box) {
    const xStepLo = Math.max(minMagXSteps, Math.floor(((dirX === 1 ? box.oxLo : -box.oxHi) - 1e-4) * 10));
    const xStepHi = Math.min(maxMagXSteps, Math.ceil(((dirX === 1 ? box.oxHi : -box.oxLo) + 1e-4) * 10));
    const yStepLo = Math.max(minDySteps, Math.floor((box.oyLo - 1e-4) * 10));
    const yStepHi = Math.min(maxDySteps, Math.ceil((box.oyHi + 1e-4) * 10));
    for (let yStep = yStepLo; yStep <= yStepHi; yStep++) {
      const dy = yStep === 0 ? 0 : roundTenth(yStep / 10);
      for (let xStep = xStepHi; xStep >= xStepLo; xStep--) {
        const magX = xStep / 10;
        if (best && magX < best.magX - 1e-6) break;
        const hit = validAt(magX, dy);
        if (!hit) continue;
        if (!best || magX > best.magX + 1e-6 || (Math.abs(magX - best.magX) <= 1e-6 && dy > best.dy + 1e-6)) {
          best = { magX, dy, settings: hit };
        }
        break;
      }
    }
  }

  if (!best) return null;
  if (fromScm && Math.abs(best.settings.offsetX - base.offsetX) <= 1e-6 && Math.abs(best.settings.offsetY - base.offsetY) <= 1e-6) {
    return null;
  }
  return best.settings;
}

/**
 * Validated landscape trailing-clear preset (e.g. Landscape 3 × 2 on US Letter or A4, 4 × 2 on
 * Legal) that keeps the sheet's landscape orientation and flip workflow intact while shifting all
 * cards clear of the trailing 1.5-inch (38.1 mm) roller-dropoff zone and down clear of the top
 * registration marks. Returns `null` on square/portrait pages or when no landscape grid fits with
 * >= 38.1 mm trailing clearance.
 */
export function trailingClearLandscapePreset(
  s: PrintSettings,
  awayFrom?: "left" | "right",
  noteCtx?: ShiftNoteContext,
): PrintSettings | null {
  const fromScm = s.registration === "scm";
  const bleed = fromScm ? SCM_BLEED : Math.min(s.bleed, 1);
  const probe: PrintSettings = {
    ...s,
    landscape: true,
    columns: null,
    rows: null,
    bleed,
    gapX: 0,
    gapY: 0,
    offsetX: 0,
    offsetY: 0,
    skip: [],
  };
  const fit = grid(probe);
  if (fit.problem || fit.pageW <= fit.pageH || fit.cols < 1 || fit.rows < 1) return null;
  const trailing = awayFrom ?? (frontFeedEdges(fit, probe).trailing === "right" ? "right" : "left");
  const leading = trailing === "left" ? "right" : "left";
  const maxCols = Math.min(4, fit.cols);
  const maxRows = Math.min(2, fit.rows);
  const candidates: [number, number][] = [];
  for (let cols = maxCols; cols >= 1; cols--) {
    for (let rows = maxRows; rows >= 1; rows--) {
      candidates.push([cols, rows]);
    }
  }
  candidates.sort((a, b) => b[0] * b[1] - a[0] * a[1] || b[0] - a[0]);
  const origin = noteCtx?.origin ?? s;
  const presetNotes: ShiftNoteContext = noteCtx?.cards ? { cards: noteCtx.cards, noteText: noteCtx.noteText, origin } : { ...noteCtx, origin };
  for (const [columns, rows] of candidates) {
    const totalH = fit.pageW - columns * fit.cellW;
    if (totalH < TRAILING_EDGE_ZONE_MM - 0.05 + 3.49 - 1e-4) continue;
    const minAdvanceMm = Math.max(5.01, TRAILING_EDGE_ZONE_MM - 0.05 - totalH / 2);
    const base: PrintSettings = {
      ...customSilhouetteFromScm(probe),
      columns,
      rows,
      guides: s.registration === "none" ? s.guides : "none",
    };
    const shifted = trailingEdgeShift(base, { awayFrom: trailing, down: true, minAdvanceMm, ...presetNotes });
    if (!shifted) continue;
    const sg = grid(shifted);
    const fm = rawSheetMargins(sg, shifted, undefined, "front");
    const bm = rawSheetMargins(sg, shifted, undefined, "back");
    if (!fm || !bm) continue;
    const allClear = (["left", "right", "top", "bottom"] as const).every((k) => fm[k] >= 3.5 - 0.01 && bm[k] >= 3.5 - 0.01);
    if (allClear && fm[trailing] >= TRAILING_EDGE_ZONE_MM - 0.05 && fm[trailing] > fm[leading] + 10) return shifted;
  }
  return null;
}

/**
 * Validated portrait leading-edge preset (e.g. Portrait 3 × 2 on US Letter, Portrait 2 × 2 on A4)
 * for avoiding trailing-edge roller/smudge zones while keeping Silhouette registration marks,
 * cut borders, and both sides' printable margins valid. Returns `null` when no portrait grid
 * fits with at least 40 mm of trailing clearance.
 */
export function leadingEdgePortraitPreset(s: PrintSettings, noteCtx?: ShiftNoteContext): PrintSettings | null {
  const fromScm = s.registration === "scm";
  const bleed = fromScm ? SCM_BLEED : Math.min(s.bleed, 1);
  const probe: PrintSettings = {
    ...s,
    landscape: false,
    columns: null,
    rows: null,
    bleed,
    gapX: 0,
    gapY: 0,
    offsetX: 0,
    offsetY: 0,
    skip: [],
  };
  const fit = grid(probe);
  if (fit.problem || fit.cols < 1 || fit.rows < 1) return null;
  const maxCols = Math.min(3, fit.cols);
  const maxRows = Math.min(2, fit.rows);
  const candidates: [number, number][] = [];
  for (let cols = maxCols; cols >= 1; cols--) {
    for (let rows = maxRows; rows >= 1; rows--) {
      candidates.push([cols, rows]);
    }
  }
  candidates.sort((a, b) => b[0] * b[1] - a[0] * a[1] || b[0] - a[0]);
  const origin = noteCtx?.origin ?? s;
  const presetNotes: ShiftNoteContext = noteCtx?.cards ? { cards: noteCtx.cards, noteText: noteCtx.noteText, origin } : { ...noteCtx, origin };
  for (const [columns, rows] of candidates) {
    const totalV = fit.pageH - rows * fit.cellH;
    if (totalV < 40 + 3.49 - 1e-4) continue;
    const minAdvanceMm = Math.max(5.01, 40 - totalV / 2);
    const base: PrintSettings = {
      ...customSilhouetteFromScm(probe),
      columns,
      rows,
      guides: s.registration === "none" ? s.guides : "none",
    };
    const shifted = leadingEdgeShift(base, "top", { minAdvanceMm, ...presetNotes });
    if (!shifted) continue;
    const sg = grid(shifted);
    const fm = rawSheetMargins(sg, shifted, undefined, "front");
    const bm = rawSheetMargins(sg, shifted, undefined, "back");
    if (!fm || !bm) continue;
    const allClear = (["left", "right", "top", "bottom"] as const).every((k) => fm[k] >= 3.5 - 0.01 && bm[k] >= 3.5 - 0.01);
    if (allClear && fm.bottom >= 40 && fm.bottom > fm.top + 10) return shifted;
  }
  return null;
}

const n = (v: number) => (Math.round(v * 1000) / 1000).toString();

/**
 * A cutting machine's SVG template for one page: red cut outlines around every card's cut (rounded
 * like a real card's corners if asked, shifted by −cutShiftX/−cutShiftY), at the page's size in mm.
 * Holds NO registration marks: Silhouette Studio treats every shape in an imported SVG as a line
 * to cut, so marks inside the file would be cut out instead of read (Card Maker, 11 Dec 2026).
 */
export function cutTemplateSvg(g: Grid, s: PrintSettings, slots: number[]): string {
  const radius = cutRadius(s);
  const trims = cutTrims(
    slots.map((i) => trimOf(frontCell(g, s, i), s)),
    s,
  );
  const rects = trims
    .map((t) => `  <rect x="${n(t.x)}" y="${n(t.y)}" width="${n(t.w)}" height="${n(t.h)}"${radius ? ` rx="${n(radius)}" ry="${n(radius)}"` : ""} fill="none" stroke="#ff0000" stroke-width="0.2"/>`)
    .join("\n");
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<svg xmlns="http://www.w3.org/2000/svg" width="${n(g.pageW)}mm" height="${n(g.pageH)}mm" viewBox="0 0 ${n(g.pageW)} ${n(g.pageH)}">\n` +
    `${rects}\n</svg>\n`
  );
}
