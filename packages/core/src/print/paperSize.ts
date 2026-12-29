// A paper's size and a layout for it (29 Dec 2026): the size belongs to the paper, the layout to the
// profile or project. A profile made for another paper is laid out for that paper's size, and one
// whose page isn't its paper's says so.
import { grid, layoutWarnings, pageSize, slotsInAlphaBands } from "./layout";
import { SCM_INSET, scmFor, scmProblem, scmSettings } from "./silhouette";
import { PAGE_SIZES, type PageSize, type PrintSettings } from "./types";

export type SheetSize = Pick<PrintSettings, "page" | "pageW" | "pageH">;

/** How far two sizes' sides may differ and still be one paper, mm: a size typed to the millimetre (216 × 279) is still Letter. */
export const SIZE_TOLERANCE_MM = 1;

/** One size, either way up. */
export function sameSize(a: Pick<SheetSize, "pageW" | "pageH">, b: Pick<SheetSize, "pageW" | "pageH">): boolean {
  const [x, y] = [pageSize({ ...a, landscape: false }), pageSize({ ...b, landscape: false })];
  return Math.abs(x.w - y.w) <= SIZE_TOLERANCE_MM + 1e-9 && Math.abs(x.h - y.h) <= SIZE_TOLERANCE_MM + 1e-9;
}

/** A named page's size, or one in mm as it was given: sizes are compared as they are, so two near one page aren't taken for each other. */
export const sheetSize = (page: PageSize, w = 0, h = 0): SheetSize => (page === "custom" ? { page, pageW: w, pageH: h } : { page, pageW: PAGE_SIZES[page].w, pageH: PAGE_SIZES[page].h });

/** The page to lay out for a size: Yama's own when it is one, so its layouts and templates apply. */
export function pageFor(size: SheetSize): SheetSize {
  const known = (Object.keys(PAGE_SIZES) as (keyof typeof PAGE_SIZES)[]).find((k) => sameSize(sheetSize(k), size));
  return size.page === "custom" && known ? sheetSize(known) : size;
}

/** The size saved on a paper (server gear.rs), or null when it has none. */
export function paperSize(p: { page: PageSize | null; page_w: number | null; page_h: number | null } | undefined): SheetSize | null {
  if (!p?.page || (p.page === "custom" && !(p.page_w && p.page_h))) return null;
  return sheetSize(p.page, p.page_w ?? 0, p.page_h ?? 0);
}

/** "A4", or "100 × 150 mm". */
export function sizeWords(s: SheetSize): string {
  const mm = (v: number) => Math.round(v * 10) / 10;
  return s.page === "custom" ? `${mm(s.pageW)} × ${mm(s.pageH)} mm` : PAGE_SIZES[s.page].label.replace(/ \(.*/, "");
}

/** Settings on another page, as Layout's Page does it: Silhouette Card Maker's are laid out again for it, any others keep their grid. */
export function onPage(s: PrintSettings, size: SheetSize): PrintSettings {
  const next = { ...s, ...size };
  return next.registration === "scm" ? scmSettings(next) : next;
}

/** What Silhouette Card Maker's layout sets the same on every paper: a profile lined up with it keeps its own. */
const ANY_PAPER = ["bleed", "gapX", "gapY", "guides", "marginMarks", "guidesOnBacks", "backMarginGuides"] as const satisfies readonly (keyof PrintSettings)[];

export interface PaperLayout {
  settings: PrintSettings;
  /** Laid out for another size than it was. */
  changed: boolean;
  /** Why this size has no layout like it. */
  problem: string | null;
  /** The choices it couldn't keep. */
  dropped: string[];
}

/**
 * A profile's settings for a paper of this size: as they are when it's the same size or not known,
 * else laid out for it. Silhouette Card Maker's marks get its standard layout, not its borderless
 * one, and 3 marks where a Cameo 5 Alpha's 4 would scan over the cards.
 */
export function layoutForPaper(s: PrintSettings, size: SheetSize | null): PaperLayout {
  if (!size || sameSize(s, size)) return { settings: s, changed: false, problem: null, dropped: [] };
  const scm = s.registration === "scm";
  const linedUp = scm && scmProblem(s) === null;
  let next = onPage(scm ? { ...s, scmBorderless: false } : s, pageFor(size));
  if (linedUp) next = { ...next, ...Object.fromEntries(ANY_PAPER.map((k) => [k, s[k]])) };
  const dropped = scm && s.scmBorderless ? ["Borderless is off: this is the standard layout."] : [];
  const noTemplate = scm ? scmFor(next) : null;
  if (noTemplate && "problem" in noTemplate) return { settings: next, changed: true, problem: noTemplate.problem, dropped };
  const all = (x: PrintSettings) => Array.from({ length: grid(x).perPage }, (_, i) => i);
  if (slotsInAlphaBands(grid(next), next, all(next)).length) {
    next = { ...next, scmMarks: 3 };
    dropped.push(`It has 3 marks, not 4: on ${sizeWords(next)} the cards sit where a Cameo 5 Alpha scans for 4.`);
  }
  const g = grid(next);
  return { settings: next, changed: true, problem: g.problem ?? layoutWarnings(g, next)[0] ?? null, dropped };
}

/** A layout in one line: "A4, landscape, 4 × 2 (8 cards a sheet), Silhouette Card Maker's 3 marks 10 mm from the edges". */
export function layoutWords(s: PrintSettings): string {
  const g = grid(s);
  const marks =
    s.registration === "scm"
      ? s.scmBorderless
        ? `Silhouette Card Maker's borderless layout with ${s.scmMarks} marks`
        : `Silhouette Card Maker's ${s.scmMarks} marks ${SCM_INSET} mm from the edges`
      : s.registration === "silhouette"
        ? `Silhouette marks ${Math.round(s.registrationInset * 10) / 10} mm from the edges`
        : null;
  return [sizeWords(s), g.pageW > g.pageH ? "landscape" : "portrait", `${g.cols} × ${g.rows} (${g.perPage} ${g.perPage === 1 ? "card" : "cards"} a sheet)`, marks].filter(Boolean).join(", ");
}

/** The paper's size and the page these settings are laid out for, when they aren't the same; null when they are, or no size is saved. */
export function sizeClash(paper: Parameters<typeof paperSize>[0], s: SheetSize): { paper: string; page: string } | null {
  const size = paperSize(paper);
  return size && !sameSize(size, s) ? { paper: sizeWords(size), page: sizeWords(s) } : null;
}
