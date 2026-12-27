// Silhouette Card Maker's layouts, so a sheet lines up with its ready-made Silhouette Studio
// cutting templates (Bryan, 7 Dec 2026: "a silhouette card profile cutter thingy with something
// like Silhouette Card Maker").
//
// Silhouette Card Maker (SCM) is Alan Cha's open-source tool for cutting cards with a Silhouette
// machine (github.com/Alan-Cha/silhouette-card-maker, MIT License, Copyright (c) Alan Cha). Its
// SPECIFICATION.md is written for tools like this one: cards centred on the page 1.25 mm apart,
// at most 0.625 mm of bleed, its registration marks, and per paper and card size the page's
// turn, the grid and the marks' length (assets/layouts.json, copied here on 7 December 2026 for
// Yama's papers and card sizes). Its templates (cutting_templates/) open in every edition of
// Silhouette Studio, which Yama's own SVG template doesn't (the free edition reads no SVG).
import type { Rect } from "./layout";
import type { PrintSettings } from "./types";

/** Space between cards' cuts, mm; each card's bleed is at most half of it. */
export const SCM_GAP = 1.25;
export const SCM_BLEED = SCM_GAP / 2;
/** The marks: their corner's distance from the paper's edges (3.5 mm for a borderless printer), line thickness, the square's side (mm). */
export const SCM_INSET = 10;
export const SCM_BORDERLESS_INSET = 3.5;
export const SCM_THICKNESS = 1;
export const SCM_SQUARE = 5;
/** SCM draws the marks' arms between these lengths, whatever its layout says (page_manager.py `MIN_REG_LENGTH_MM`, `MAX_REG_LENGTH_MM`). */
export const SCM_MIN_LENGTH = 5;
export const SCM_MAX_LENGTH = 20;
/** The cutting templates' corner radius, mm (Japanese cards: 1). */
export const SCM_RADIUS = 3;
/** A card's corner radius as Silhouette Card Maker's template cuts it, mm. */
export const scmRadius = (card: string) => (card === "japanese" ? 1 : SCM_RADIUS);

/**
 * The fronts' corners cleared for the marks: in a square this big at each corner of the page,
 * everything printed further than SCM_CLEAR_KEEP past a card's rounded cut is left white. Bryan's
 * Cameo 5 Alpha (8 Dec 2026) kept taking the cards' black borders for the marks while they sat
 * about 1 mm apart; with the square corners of the bleed cleared this way (his patch to Silhouette
 * Card Maker, the "v6" sheet) the nearest black was 2.6 mm away and every mark read.
 */
export const SCM_CLEAR_ZONE = 35;
export const SCM_CLEAR_KEEP = 0.5;

/** The marks' arms as Silhouette draws them: clamped between 5 and 20 mm (SCM `MIN_REG_LENGTH_MM`, `MAX_REG_LENGTH_MM`). */
export const clampedRegLength = (lengthMm: number) => Math.max(SCM_MIN_LENGTH, Math.min(lengthMm, SCM_MAX_LENGTH));
const armOf = clampedRegLength;

/** A 2D point in mm from the page's top left. */
export interface Point2D {
  x: number;
  y: number;
}

/**
 * The corner radius a cutting machine cuts, mm: Silhouette Card Maker's own (3 mm, 1 for Japanese
 * cards) whatever `roundCorners` says, else `cornerRadius` when preserved from an SCM conversion,
 * else about a real card's when `roundCorners` is on, or 0 for square corners.
 */
export function cutRadius(
  s: Pick<PrintSettings, "registration" | "card" | "cardW" | "cardH" | "roundCorners"> & { cornerRadius?: number | null },
): number {
  if (s.registration === "scm") return scmRadius(s.card);
  if (!s.roundCorners) return 0;
  if (typeof s.cornerRadius === "number" && s.cornerRadius > 0) {
    return Math.min(s.cornerRadius, s.cardW / 2, s.cardH / 2);
  }
  return Math.min(3.2, s.cardW / 10, s.cardH / 2);
}

/** Registration mark arm length in mm for the active Silhouette mode (clamped 5 to 20 mm). */
export function activeRegistrationLength(s: Pick<PrintSettings, "registration" | "page" | "card" | "scmBorderless" | "registrationLength">): number {
  if (s.registration === "scm") {
    const found = scmFor(s);
    return "layout" in found ? armOf(found.layout.length) : armOf(SCM_MIN_LENGTH);
  }
  return armOf(s.registrationLength);
}

/** Closed clockwise contour points (mm from page top left) for one card's trim cut (square or rounded). */
export function cardContourPoints(trim: Rect, radius: number): Point2D[] {
  const { x, y, w, h } = trim;
  const r = Math.min(radius, w / 2, h / 2);
  if (r <= 0.05) {
    return [
      { x, y },
      { x: x + w, y },
      { x: x + w, y: y + h },
      { x, y: y + h },
    ];
  }
  const pts: Point2D[] = [];
  const steps = 10;
  const arc = (cx: number, cy: number, startAngle: number, endAngle: number) => {
    for (let i = 0; i <= steps; i++) {
      const a = startAngle + ((endAngle - startAngle) * i) / steps;
      pts.push({ x: cx + r * Math.cos(a), y: cy + r * Math.sin(a) });
    }
  };
  arc(x + w - r, y + r, -Math.PI / 2, 0);
  arc(x + w - r, y + h - r, 0, Math.PI / 2);
  arc(x + r, y + h - r, Math.PI / 2, Math.PI);
  arc(x + r, y + r, Math.PI, (3 * Math.PI) / 2);
  return pts;
}

/** Shifts nominal card trim rectangles by (−cutShiftX, −cutShiftY) to cancel measured cutter offset. */
export function cutTrims(trims: Rect[], s: Pick<PrintSettings, "cutShiftX" | "cutShiftY">): Rect[] {
  if (!s.cutShiftX && !s.cutShiftY) return trims;
  return trims.map((t) => ({ ...t, x: t.x - s.cutShiftX, y: t.y - s.cutShiftY }));
}

/**
 * Silhouette Studio only cuts inside its cut border (the marks' inset from each page edge).
 * Borderless SCM templates use a page 13 mm larger, so there the border falls at the borderless
 * marks' own inset from the paper's edge (3.5 mm): a cut offset can still push a cut past it
 * (issue #325, item 2). Returns a warning if any cut line crosses it.
 */
export function cutBorderProblem(
  pageW: number,
  pageH: number,
  trims: Rect[],
  s: Pick<PrintSettings, "registration" | "registrationInset" | "scmBorderless">,
): string | null {
  if (s.registration === "none") return null;
  const inset = s.registration === "scm" ? (s.scmBorderless ? SCM_BORDERLESS_INSET : SCM_INSET) : s.registrationInset;
  const i = inset + 0.01;
  const out = trims.some((t) => t.x < i || t.y < i || t.x + t.w > pageW - i || t.y + t.h > pageH - i);
  return out
    ? `A cut line crosses Silhouette Studio's cut border (${inset} mm in from the page edges), and Studio won't cut past it. Use a smaller cut offset or more margin.`
    : null;
}

/** The bounding box around every cut line (mm from page top left) and whether it sits centred on the page. */
export function cutPlacement(
  pageW: number,
  pageH: number,
  trims: Rect[],
): { x: number; y: number; w: number; h: number; centered: boolean } | null {
  if (!trims.length) return null;
  const x0 = Math.min(...trims.map((t) => t.x));
  const x1 = Math.max(...trims.map((t) => t.x + t.w));
  const y0 = Math.min(...trims.map((t) => t.y));
  const y1 = Math.max(...trims.map((t) => t.y + t.h));
  const centered = Math.abs(x0 + x1 - pageW) < 0.05 && Math.abs(y0 + y1 - pageH) < 0.05;
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0, centered };
}

/** SCM's names for Yama's papers and cards. */
export const SCM_PAPERS = { letter: "letter", legal: "legal", tabloid: "tabloid", a4: "a4", a3: "a3", archb: "arch_b" } as const;
export const SCM_CARDS = { standard: "standard", poker: "poker", japanese: "japanese" } as const;
export type ScmPaper = keyof typeof SCM_PAPERS;
export type ScmCard = keyof typeof SCM_CARDS;

export interface ScmLayout {
  landscape: boolean;
  rows: number;
  cols: number;
  /** The marks' arms as layouts.json gives them, mm (drawn no shorter than 5 mm or longer than 20). */
  length: number;
  /** The template's version, in its file name. */
  version: number;
}

const L = (landscape: boolean, rows: number, cols: number, length: number, version: number): ScmLayout => ({ landscape, rows, cols, length, version });
const LAND = true;
const PORT = false;

/** SCM's layouts.json, for Yama's papers and cards: the default layout and, where SCM has a template for it, the borderless one. */
export const SCM_LAYOUTS: Record<ScmPaper, Record<ScmCard, { normal: ScmLayout; borderless: ScmLayout | null }>> = {
  letter: {
    standard: { normal: L(LAND, 2, 4, 8.04, 6), borderless: L(PORT, 3, 3, 7.45, 2) },
    poker: { normal: L(LAND, 2, 4, 7.2, 4), borderless: L(PORT, 3, 3, 6.69, 2) },
    japanese: { normal: L(LAND, 2, 4, 10.08, 3), borderless: L(PORT, 3, 3, 13.38, 2) },
  },
  legal: {
    standard: { normal: L(LAND, 2, 5, 8.04, 1), borderless: L(LAND, 2, 5, 14.56, 1) },
    poker: { normal: L(LAND, 2, 5, 7.2, 1), borderless: L(LAND, 2, 5, 13.72, 1) },
    japanese: { normal: L(LAND, 2, 5, 16.51, 1), borderless: L(PORT, 4, 3, 13.38, 1) },
  },
  tabloid: {
    standard: { normal: L(PORT, 4, 4, 26.84, 5), borderless: L(LAND, 3, 6, 18.97, 2) },
    poker: { normal: L(PORT, 4, 4, 24.98, 3), borderless: L(LAND, 3, 6, 17.44, 2) },
    japanese: { normal: L(PORT, 4, 4, 30.73, 2), borderless: L(LAND, 3, 6, 30.99, 2) },
  },
  a4: {
    standard: { normal: L(LAND, 2, 4, 9.4, 5), borderless: L(PORT, 3, 3, 10.5, 2) },
    poker: { normal: L(LAND, 2, 4, 8.38, 3), borderless: L(PORT, 3, 3, 9.14, 2) },
    japanese: { normal: L(PORT, 3, 3, 6.94, 4), borderless: L(PORT, 3, 3, 13.46, 2) },
  },
  a3: {
    standard: { normal: L(LAND, 3, 6, 6.6, 5), borderless: null },
    poker: { normal: L(PORT, 4, 4, 19.05, 2), borderless: null },
    japanese: { normal: L(LAND, 3, 6, 18.54, 2), borderless: null },
  },
  archb: {
    standard: { normal: L(LAND, 3, 6, 25.15, 4), borderless: null },
    poker: { normal: L(LAND, 3, 6, 23.62, 2), borderless: null },
    japanese: { normal: L(LAND, 3, 7, 10.84, 2), borderless: null },
  },
};

export const SCM_SITE = "https://alan-cha.github.io/silhouette-card-maker/";
export const SCM_REPO = "https://github.com/Alan-Cha/silhouette-card-maker";
export const SCM_DISCORD = "https://discord.gg/jhsKmAgbXc";
export const SCM_BORDERLESS_GUIDE = "https://alan-cha.github.io/silhouette-card-maker/miscellaneous/borderless/";
/** A borderless sheet goes this far in from the mat's grid, top and left (its template's page is 13 mm larger each way). */
export const SCM_BORDERLESS_MAT = 6.5;

const PAPER_NAMES: Record<ScmPaper, string> = { letter: "Letter", legal: "Legal", tabloid: "Tabloid", a4: "A4", a3: "A3", archb: "Arch B" };

const isPaper = (p: string): p is ScmPaper => p in SCM_PAPERS;
const isCard = (c: string): c is ScmCard => c in SCM_CARDS;

/** The SCM layout and template a project's settings call for, or why there's none. */
export function scmFor(s: Pick<PrintSettings, "page" | "card" | "scmBorderless">): { layout: ScmLayout; template: string; url: string } | { problem: string } {
  if (!isPaper(s.page)) return { problem: "Silhouette Card Maker's templates are for Letter, Legal, Tabloid, A4, A3 and Arch B paper." };
  if (!isCard(s.card)) return { problem: "Silhouette Card Maker's templates are for Magic (63 × 88 mm), poker and Japanese cards." };
  const sizes = SCM_LAYOUTS[s.page][s.card];
  const layout = s.scmBorderless ? sizes.borderless : sizes.normal;
  if (!layout) return { problem: `Silhouette Card Maker has no borderless template for ${PAPER_NAMES[s.page]} paper.` };
  const paper = SCM_PAPERS[s.page];
  const card = SCM_CARDS[s.card];
  const template = s.scmBorderless ? `${paper}-${card}-borderless-v${layout.version}.studio3` : `${paper}-${card}-v${layout.version}.studio3`;
  const url = `${SCM_REPO}/raw/main/cutting_templates/${s.scmBorderless ? "borderless/" : ""}${template}`;
  return { layout, template, url };
}

/** Whether SCM has a borderless template for the settings' paper and card. */
export function scmHasBorderless(s: Pick<PrintSettings, "page" | "card">): boolean {
  return isPaper(s.page) && isCard(s.card) && !!SCM_LAYOUTS[s.page][s.card].borderless;
}

/** How far the marks reach in from the page's sides: their inset and arms, as SCM draws them. */
export function scmReach(s: Pick<PrintSettings, "page" | "card" | "scmBorderless">): number {
  const found = scmFor(s);
  const length = "layout" in found ? found.layout.length : SCM_MIN_LENGTH;
  return (s.scmBorderless ? SCM_BORDERLESS_INSET : SCM_INSET) + armOf(length);
}

/**
 * The settings laid out as SCM lays its sheets: its turn of the page and grid, cards 1.25 mm apart
 * with 0.625 mm of bleed, centred, its marks, no interior guides (nothing on fronts for the machine
 * to misread; margin cut guides stay on for backs outside the black outer bleed, and the sheet's
 * label keeps between the marks, scmLabelOps). The page and card stay the project's. Coming to it
 * from another kind of marks, the sheet is turned over by hand for the backs (Bryan's way, 8 Dec
 * 2026: print the fronts, turn the sheet over, other end first), unless same end first was chosen;
 * laid out again, the turn chosen stays.
 */
export function scmSettings(given: PrintSettings): PrintSettings {
  // Borderless asked for on paper SCM has no borderless template for: its ordinary layout.
  const s = given.scmBorderless && !scmHasBorderless(given) && isPaper(given.page) && isCard(given.card) ? { ...given, scmBorderless: false } : given;
  const found = scmFor(s);
  if ("problem" in found) return { ...s, registration: "scm", cornerRadius: null };
  const { layout } = found;
  return {
    ...s,
    landscape: layout.landscape,
    columns: layout.cols,
    rows: layout.rows,
    bleed: SCM_BLEED,
    gapX: 0,
    gapY: 0,
    offsetX: 0,
    offsetY: 0,
    skip: [],
    guides: "none",
    marginMarks: false,
    guidesOnBacks: false,
    backMarginGuides: true,
    registration: "scm",
    cornerRadius: null,
    flip: given.registration === "scm" || s.flip === "hand-same" ? s.flip : "hand",
  };
}

/** How the settings differ from SCM's layout, or null when a sheet will line up with its template. */
export function scmProblem(s: PrintSettings): string | null {
  const found = scmFor(s);
  if ("problem" in found) return found.problem;
  const { layout } = found;
  const near = (a: number, b: number) => Math.abs(a - b) < 0.01;
  const differs = [
    s.landscape !== layout.landscape && (layout.landscape ? "a landscape page" : "a portrait page"),
    (s.columns !== layout.cols || s.rows !== layout.rows) && `${layout.cols} × ${layout.rows} cards`,
    (s.bleed > SCM_BLEED + 0.001 || !near(2 * s.bleed + s.gapX, SCM_GAP) || !near(2 * s.bleed + s.gapY, SCM_GAP)) && "cards 1.25 mm apart with at most 0.625 mm of bleed",
    (s.offsetX !== 0 || s.offsetY !== 0) && "the grid centred (no Move right or down)",
  ].filter(Boolean);
  return differs.length ? `Its template has ${differs.join(", ")}: lay the sheet out for it again (Cutting machine).` : null;
}

/**
 * Whether Silhouette Card Maker's own template cuts this sheet just as Yama's cut file would: its
 * layout, every slot, no cut offset (the template has none) and the standard sticky mat it is set
 * for. Yama offered it, "Lined up", with the Electrostatic mat and a cut offset saved, which would
 * have cut without the offset (the calibration council, 19 Dec 2026).
 */
export function scmTemplateCuts(s: PrintSettings, slots?: number[]): boolean {
  if (s.registration !== "scm") return false;
  const found = scmFor(s);
  if (!("layout" in found) || scmProblem(s) !== null) return false;
  if (s.cutMat === "electrostatic" || s.cutShiftX !== 0 || s.cutShiftY !== 0 || s.skip.length > 0) return false;
  const perPage = found.layout.cols * found.layout.rows;
  return !slots || (slots.length === perPage && slots.every((v, i) => v === i));
}

/**
 * Where a Cameo 5 Alpha reading 4 marks needs nothing printed: Silhouette Studio hatches the
 * page's whole width from the top edge down to the end of the top marks' arms, and the same at the
 * bottom (its screenshot shows no such band down the sides). Silhouette's print-and-cut
 * troubleshooting says artwork there can give a scan that looks right and a cut that lands wrong.
 * Bryan's test on 7 Dec 2026 did exactly that: SCM's borderless Letter sheet with 4 marks printed
 * its cards about 5 mm into the top and bottom bands, the Alpha read the marks, and the cuts
 * drifted up to 5.5 mm across the sheet. The 3-mark pattern hatches only around its marks.
 */
export function scmAlphaBands(pageW: number, pageH: number, s: Pick<PrintSettings, "scmBorderless">, layoutLength: number): Rect[] {
  const i = s.scmBorderless ? SCM_BORDERLESS_INSET : SCM_INSET;
  const depth = i + armOf(layoutLength);
  return [
    { x: 0, y: 0, w: pageW, h: depth },
    { x: 0, y: pageH - depth, w: pageW, h: depth },
  ];
}

/**
 * SCM's registration marks (page_manager.py `generate_reg_mark`), as filled rectangles in mm from
 * the page's top left. Each mark's corner is `inset` from both edges; an L's arms reach the
 * layout's length from it (5 to 20 mm, as SCM clamps it), 1 mm thick, centred on the corner's lines. Three marks (most machines): a filled 5 mm
 * square top left, Ls bottom left and top right. Four (the Cameo 5 Alpha's): Ls at every corner.
 */
export function scmMarks(pageW: number, pageH: number, s: Pick<PrintSettings, "scmMarks" | "scmBorderless">, layoutLength: number): Rect[] {
  const i = s.scmBorderless ? SCM_BORDERLESS_INSET : SCM_INSET;
  // Clamped as SCM clamps it: its larger papers' layouts ask for more than it draws.
  const length = armOf(layoutLength);
  const t = SCM_THICKNESS;
  const h = t / 2;
  /** An L with its corner `inset` in from the page's corner at (cornerX, cornerY), arms reaching inward. */
  const ell = (right: boolean, bottom: boolean): Rect[] => {
    const x = right ? pageW - i : i;
    const y = bottom ? pageH - i : i;
    // Arms run from just outside the corner (half the thickness) to `length` inward.
    const across: Rect = right ? { x: x - length, y: y - h, w: length + h, h: t } : { x: x - h, y: y - h, w: length + h, h: t };
    const down: Rect = bottom ? { x: x - h, y: y - length, w: t, h: length + h } : { x: x - h, y: y - h, w: t, h: length + h };
    return [across, down];
  };
  const square: Rect = { x: i - h, y: i - h, w: SCM_SQUARE + t, h: SCM_SQUARE + t };
  return [...(s.scmMarks === 4 ? ell(false, false) : [square]), ...ell(false, true), ...ell(true, false), ...(s.scmMarks === 4 ? ell(true, true) : [])];
}
