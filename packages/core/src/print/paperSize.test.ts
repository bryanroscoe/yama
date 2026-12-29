import { describe, expect, it } from "vitest";
import { grid, layoutForPaper, layoutWarnings, layoutWords, onPage, paperSize, sameSize, scmProblem, scmSettings, pageFor, sheetSize, sheetSizes, sizeClash, studio3MarkLength, studio3Problem, studio3SquarePage, studioPaper } from "./index";
import { cleanSettings, DEFAULT_SETTINGS, PAGE_SIZES, type PageSize, type PrintSettings } from "./types";

const LETTER = scmSettings({ ...DEFAULT_SETTINGS, registration: "scm", flip: "hand-same", cutMat: "electrostatic" });
const paper = (page: PageSize | null, page_w: number | null = null, page_h: number | null = null) => ({ page, page_w, page_h });
const A4 = paperSize(paper("a4"))!;

describe("a paper's size", () => {
  it("is as it was saved, and laid out as Yama's own page when it's one to the millimetre, either way up", () => {
    expect(paperSize(paper(null))).toBeNull();
    expect(paperSize(undefined)).toBeNull();
    expect(paperSize(paper("custom"))).toBeNull();
    expect(paperSize(paper("custom", 216, 279))).toEqual({ page: "custom", pageW: 216, pageH: 279 });
    expect(pageFor(paperSize(paper("custom", 216, 279))!)).toMatchObject({ page: "letter", pageW: 215.9 });
    expect(pageFor(paperSize(paper("custom", 297, 210))!)).toMatchObject({ page: "a4", pageW: 210 });
    expect(pageFor(paperSize(paper("custom", 210, 299))!)).toEqual({ page: "custom", pageW: 210, pageH: 299 });
    // No two of Yama's own are close enough to be taken for each other.
    for (const a of Object.values(PAGE_SIZES)) expect(Object.values(PAGE_SIZES).filter((b) => sameSize({ pageW: a.w, pageH: a.h }, { pageW: b.w, pageH: b.h }))).toHaveLength(1);
  });

  it("clashes with a page only past the tolerance, and never when none is saved", () => {
    expect(sizeClash(paper("a4"), LETTER)).toEqual({ paper: "A4", page: "Letter" });
    expect(sizeClash(paper("custom", 100, 150), LETTER)).toEqual({ paper: "100 × 150 mm", page: "Letter" });
    for (const p of [undefined, paper(null), paper("letter"), paper("custom", 215, 279), paper("custom", 279.4, 215.9)]) expect(sizeClash(p, LETTER)).toBeNull();
    expect(sizeClash(paper("a4"), { page: "custom", pageW: 297, pageH: 210 })).toBeNull();
    // Each within 1 mm of A4, and 2 mm from each other.
    const narrow = { page: "custom", pageW: 209, pageH: 297 } as const;
    expect(sizeClash(paper("custom", 211, 297), narrow)).toEqual({ paper: "211 × 297 mm", page: "209 × 297 mm" });
    const next = layoutForPaper({ ...DEFAULT_SETTINGS, ...narrow }, paperSize(paper("custom", 211, 297)));
    expect(next).toMatchObject({ changed: true, settings: { page: "a4", pageW: 210 } });
    expect(sizeClash(paper("custom", 211, 297), next.settings)).toBeNull();
  });
});

describe("a profile's layout for another paper", () => {
  it("lays Letter's Silhouette sheet out for A4: 8 landscape, 3 marks, its own Studio page", () => {
    const { settings: s, changed, problem, dropped } = layoutForPaper(LETTER, A4);
    expect({ changed, problem, dropped }).toEqual({ changed: true, problem: null, dropped: [] });
    expect(s).toEqual({ ...LETTER, page: "a4", pageW: 210, pageH: 297 });
    expect(s).toMatchObject({ landscape: true, columns: 4, rows: 2, scmMarks: 3, scmBorderless: false, cutMat: "electrostatic", flip: "hand-same" });
    expect(scmProblem(s)).toBeNull();
    const g = grid(s);
    expect([g.pageW, g.pageH, g.perPage]).toEqual([297, 210, 8]);
    expect(sheetSizes(g, s).marks).toEqual({ w: 277, h: 190 });
    expect(studio3MarkLength(s)).toBe(9.4);
    expect(studioPaper(g.pageW, g.pageH)).toBe("a4");
    expect(studio3Problem(s)).toBeNull();
    expect(studio3SquarePage(s)).toEqual({ page: "a 297 × 297 mm", bottomInset: "97 mm" });
    expect(layoutWords(s)).toBe("A4, landscape, 4 × 2 (8 cards a sheet), Silhouette Card Maker's 3 marks 10 mm from the edges");
    // Typed in millimetres, it's the same.
    expect(layoutForPaper(LETTER, paperSize(paper("custom", 297, 210))).settings).toEqual(s);
    // What's saved is what was shown.
    expect(cleanSettings(s)).toEqual(s);
  });

  it("keeps the choices that still apply", () => {
    const own: PrintSettings = { ...LETTER, bleed: 0.5, gapX: 0.25, gapY: 0.25, dpi: 600, flip: "long", cutMat: "sticky", backOuterBleed: 1, card: "japanese", cardW: 59, cardH: 86 };
    expect(scmProblem(own)).toBeNull();
    const { settings: s, problem } = layoutForPaper(own, A4);
    expect(problem).toBeNull();
    // Japanese cards on A4 are 3 × 3, portrait.
    expect(s).toEqual({ ...own, page: "a4", pageW: 210, pageH: 297, landscape: false, columns: 3, rows: 3 });
  });

  it("drops borderless, and 4 marks only where they'd scan over the cards, and says so", () => {
    const borderless = layoutForPaper(scmSettings({ ...LETTER, scmBorderless: true }), A4);
    expect(borderless.settings).toMatchObject({ scmBorderless: false, landscape: true, columns: 4, rows: 2 });
    expect(borderless.dropped).toEqual([expect.stringContaining("Borderless is off")]);
    const four = layoutForPaper({ ...LETTER, scmMarks: 4 }, A4);
    expect(four.settings.scmMarks).toBe(3);
    expect(four.dropped).toEqual([expect.stringContaining("3 marks, not 4")]);
    const legal = layoutForPaper({ ...LETTER, scmMarks: 4 }, paperSize(paper("legal")));
    expect(legal.settings.scmMarks).toBe(4);
    expect(legal.dropped).toEqual([]);
  });

  it("leaves the settings alone for the same size, or none saved", () => {
    for (const size of [null, paperSize(paper("letter")), paperSize(paper("custom", 216, 279))]) expect(layoutForPaper(LETTER, size)).toEqual({ settings: LETTER, changed: false, problem: null, dropped: [] });
  });

  it("puts a custom layout on the new page as Layout's Page does, and says when it doesn't fit", () => {
    const custom: PrintSettings = { ...DEFAULT_SETTINGS, landscape: true, columns: 4, rows: 2, registration: "silhouette", registrationInset: 10, registrationLength: 8, bleed: 0.5 };
    expect(layoutWarnings(grid(custom), custom)).toEqual([]);
    const { settings: s, problem } = layoutForPaper(custom, A4);
    expect(s).toEqual(onPage(custom, A4));
    expect(s).toMatchObject({ landscape: true, columns: 4, rows: 2, registrationInset: 10 });
    expect(problem).toBeNull();
    expect(studio3Problem(s)).toBeNull();
    // As many as fit is counted again.
    const auto = layoutForPaper(DEFAULT_SETTINGS, paperSize(paper("a3")));
    expect(auto.problem).toBeNull();
    expect(grid(auto.settings).perPage).toBeGreaterThan(grid(DEFAULT_SETTINGS).perPage);
    expect(layoutForPaper(custom, sheetSize("custom", 150, 200)).problem).toContain("more than the page's");
    // Fits the page, but not inside the marks.
    expect(layoutForPaper({ ...custom, columns: 4, rows: 2 }, sheetSize("custom", 180, 260)).problem).toContain("The cards in");
  });

  it("has no Silhouette Card Maker layout for a size with no template", () => {
    expect(layoutForPaper(LETTER, sheetSize("superb")).problem).toContain("templates are for");
    expect(layoutForPaper(LETTER, sheetSize("custom", 210, 250)).problem).toContain("templates are for");
  });
});
