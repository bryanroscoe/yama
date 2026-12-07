import { describe, expect, it } from "vitest";
import {
  CARD_SIZES,
  DEFAULT_SETTINGS,
  frontCell,
  grid,
  layoutWarnings,
  PAGE_SIZES,
  paginate,
  registrationMarks,
  SCM_LAYOUTS,
  scmFor,
  scmProblem,
  scmReach,
  scmSettings,
  slotsUnderMarks,
  trimOf,
  type PrintSettings,
  type ScmCard,
  type ScmPaper,
} from "./index";

const on = (page: ScmPaper, card: ScmCard, over: Partial<PrintSettings> = {}): PrintSettings =>
  scmSettings({ ...DEFAULT_SETTINGS, page, pageW: PAGE_SIZES[page].w, pageH: PAGE_SIZES[page].h, card, cardW: CARD_SIZES[card].w, cardH: CARD_SIZES[card].h, ...over });

describe("Silhouette Card Maker", () => {
  it("names the template that cuts the sheet, and where to get it", () => {
    const letter = scmFor(on("letter", "standard"));
    expect(letter).toMatchObject({ template: "letter-standard-v6.studio3", url: "https://github.com/Alan-Cha/silhouette-card-maker/raw/main/cutting_templates/letter-standard-v6.studio3" });
    expect(scmFor(on("a4", "japanese", { scmBorderless: true }))).toMatchObject({ template: "a4-japanese-borderless-v2.studio3", url: expect.stringContaining("/cutting_templates/borderless/a4-japanese-borderless-v2.studio3") });
    expect(scmFor(on("archb", "poker"))).toMatchObject({ template: "arch_b-poker-v2.studio3" });
    expect(scmFor({ page: "a3", card: "standard", scmBorderless: true })).toEqual({ problem: "Silhouette Card Maker has no borderless template for A3 paper." });
    expect(scmFor({ ...on("letter", "standard"), page: "superb" })).toMatchObject({ problem: expect.stringMatching(/Letter, Legal/) });
  });

  it("lays Letter out as its template: landscape, 4 × 2, cards 1.25 mm apart and centred", () => {
    const s = on("letter", "standard");
    expect([s.landscape, s.columns, s.rows, s.bleed, s.gapX, s.guides, s.pageLabels, s.flip]).toEqual([true, 4, 2, 0.625, 0, "none", false, "long"]);
    const g = grid(s);
    expect(g.problem).toBeNull();
    const first = trimOf(frontCell(g, s, 0), s);
    const second = trimOf(frontCell(g, s, 1), s);
    // SCM centres the cards: (279.4 - 4 × 63 - 3 × 1.25) / 2 across, (215.9 - 2 × 88 - 1.25) / 2 down.
    expect(first.x).toBeCloseTo(11.825, 3);
    expect(first.y).toBeCloseTo(19.325, 3);
    expect(second.x - (first.x + first.w)).toBeCloseTo(1.25, 6);
    expect(scmProblem(s)).toBeNull();
    expect(scmProblem({ ...s, columns: 3 })).toMatch(/4 × 2 cards/);
    expect(scmProblem({ ...s, bleed: 1 })).toMatch(/1.25 mm apart/);
  });

  it("draws its marks: a square and two Ls on three corners, or Ls on all four", () => {
    const s = on("letter", "standard");
    const g = grid(s);
    const three = registrationMarks(g, s).marks;
    expect(three).toHaveLength(5);
    // The square: 5 mm with its 1 mm border, its corner 10 mm in.
    expect(three[0]).toEqual({ x: 9.5, y: 9.5, w: 6, h: 6 });
    // The bottom-left L's arm along the bottom: from half its thickness outside the corner to 8.04 mm in.
    expect(three[1]!.x).toBeCloseTo(9.5, 6);
    expect(three[1]!.w).toBeCloseTo(8.54, 6);
    expect(three[1]!.y).toBeCloseTo(215.9 - 10 - 0.5, 6);
    const four = registrationMarks(g, { ...s, scmMarks: 4 }).marks;
    expect(four).toHaveLength(8);
    const borderless = registrationMarks(grid({ ...s, scmBorderless: true }), { ...s, scmBorderless: true }).marks;
    expect(borderless[0]).toMatchObject({ x: 3, y: 3 });
  });

  it("draws no marks where it has no template, and lays out the ordinary sheet where it has no borderless one", () => {
    const a3 = on("a3", "standard", { scmBorderless: true });
    expect(a3.scmBorderless).toBe(false);
    expect([a3.landscape, a3.columns, a3.rows]).toEqual([true, 6, 3]);
    const superB = { ...on("letter", "standard"), page: "superb" as const, pageW: 330.2, pageH: 482.6 };
    expect(registrationMarks(grid(superB), superB).marks).toEqual([]);
  });

  it("keeps a sheet's label clear of the marks", () => {
    const s = { ...on("archb", "standard"), pageLabels: true };
    expect(scmReach(s)).toBe(30);
  });

  it("draws no arm longer than 20 mm, as SCM clamps its larger papers' marks", () => {
    // Tabloid's Magic layout asks for 26.84 mm; SCM draws 20.
    const s = on("tabloid", "standard");
    const marks = registrationMarks(grid(s), s).marks;
    expect(Math.max(...marks.map((m) => Math.max(m.w, m.h)))).toBeCloseTo(20.5, 6);
  });

  it("keeps every card clear of the marks on every layout it has", () => {
    for (const [page, cards] of Object.entries(SCM_LAYOUTS) as [ScmPaper, (typeof SCM_LAYOUTS)[ScmPaper]][]) {
      for (const [card, layouts] of Object.entries(cards) as [ScmCard, (typeof cards)[ScmCard]][]) {
        for (const borderless of [false, true]) {
          if (borderless && !layouts.borderless) continue;
          for (const marks of [3, 4] as const) {
            const s = on(page, card, { scmBorderless: borderless, scmMarks: marks });
            const g = grid(s);
            expect(g.problem, `${page} ${card} ${borderless}`).toBeNull();
            const slots = paginate([{ id: "x", name: "X", count: g.perPage, front: null }], s, g)[0]!.map((p) => p.slot);
            expect(slots).toHaveLength(layouts[borderless ? "borderless" : "normal"]!.rows * layouts[borderless ? "borderless" : "normal"]!.cols);
            expect(slotsUnderMarks(g, s, slots), `${page} ${card} borderless ${borderless} marks ${marks}`).toEqual([]);
            expect(layoutWarnings(g, s), `${page} ${card} borderless ${borderless} marks ${marks}`).toEqual([]);
          }
        }
      }
    }
  });
});
