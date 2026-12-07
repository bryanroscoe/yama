import { describe, expect, it } from "vitest";
import {
  alphaBandWords,
  backsTurned,
  CARD_SIZES,
  cleanSettings,
  DEFAULT_SETTINGS,
  frontCell,
  grid,
  guideLines,
  layoutWarnings,
  PAGE_SIZES,
  paginate,
  registrationMarks,
  SCM_LAYOUTS,
  scmFor,
  scmProblem,
  scmReach,
  scmAlphaBands,
  scmSettings,
  sheetPages,
  sheetSizes,
  slotsInAlphaBands,
  slotsUnderMarks,
  printedArea,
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
            // With 4 marks, a layout whose cards reach a Cameo 5 Alpha's scan bands says so, and nothing else.
            const banded = slotsInAlphaBands(g, s, slots);
            expect(layoutWarnings(g, s), `${page} ${card} borderless ${borderless} marks ${marks}`).toEqual(banded.length ? [alphaBandWords(banded)] : []);
            if (marks === 3) expect(banded).toEqual([]);
          }
        }
      }
    }
  });

  it("keeps a Cameo 5 Alpha's 4-mark sheet clear of the bands it scans", () => {
    // Bryan's cut on 7 Dec 2026: the borderless Letter sheet with 4 marks printed its top and
    // bottom rows about 5 mm into the bands; the scan passed and the cuts drifted.
    const nine = on("letter", "standard", { scmBorderless: true, scmMarks: 4 });
    const g9 = grid(nine);
    const all = Array.from({ length: g9.perPage }, (_, i) => i);
    expect(slotsInAlphaBands(g9, nine, all)).toEqual([0, 1, 2, 6, 7, 8]);
    // The bands reach the marks' ends: 3.5 mm in, arms 7.45 mm.
    const bands = scmAlphaBands(g9.pageW, g9.pageH, nine, 7.45);
    expect(bands[0]).toMatchObject({ x: 0, y: 0, w: g9.pageW });
    expect(bands[0]!.h).toBeCloseTo(10.95, 6);
    expect(layoutWarnings(g9, nine)[0]).toMatch(/slots 1, 2, 3, 7, 8 and 9 print in the bands a Cameo 5 Alpha scans/);
    // The same sheet with 3 marks, and the ordinary 8-card Letter sheet with 4, are clear.
    expect(slotsInAlphaBands(g9, { ...nine, scmMarks: 3 }, all)).toEqual([]);
    const eight = on("letter", "standard", { scmMarks: 4 });
    const g8 = grid(eight);
    expect(slotsInAlphaBands(g8, eight, Array.from({ length: 8 }, (_, i) => i))).toEqual([]);
    // Its cards' bleed stops 0.66 mm short of the bands (19.325 - 0.625 against 10 + 8.04).
    expect(frontCell(g8, eight, 0).y - (10 + 8.04)).toBeCloseTo(0.66, 2);
    // A slot left empty isn't a problem.
    expect(layoutWarnings(g9, { ...nine, skip: [0, 1, 2, 6, 7, 8] })).toEqual([]);
  });

  it("knows which of its sheets suit a Cameo 5 Alpha's 4 marks", () => {
    const clash: string[] = [];
    for (const [page, cards] of Object.entries(SCM_LAYOUTS) as [ScmPaper, (typeof SCM_LAYOUTS)[ScmPaper]][]) {
      for (const [card, layouts] of Object.entries(cards) as [ScmCard, (typeof cards)[ScmCard]][]) {
        for (const borderless of [false, true]) {
          if (borderless && !layouts.borderless) continue;
          const s = on(page, card, { scmBorderless: borderless, scmMarks: 4 });
          const g = grid(s);
          if (slotsInAlphaBands(g, s, Array.from({ length: g.perPage }, (_, i) => i)).length) clash.push(`${page} ${card}${borderless ? " borderless" : ""}`);
        }
      }
    }
    expect(clash).toEqual([
      "letter standard borderless",
      "letter poker borderless",
      "letter japanese borderless",
      "legal japanese",
      "legal japanese borderless",
      "tabloid standard borderless",
      "tabloid poker borderless",
      "tabloid japanese borderless",
      "a4 standard",
      "a4 poker",
      "a3 standard",
      "a3 japanese",
      "archb standard",
      "archb poker",
    ]);
  });

  it("prints no guides or labels on its fronts, where the machine could take them for marks", () => {
    // Turned back on after laying the sheet out (scmSettings turns them off).
    const s: PrintSettings = { ...on("letter", "standard", { scmMarks: 4 }), guides: "lines", marginMarks: true, pageLabels: true, guidesOnBacks: true };
    const project = { v: 1 as const, name: "Test", cards: [{ id: "a", name: "A", count: 8, front: null }], back: null, settings: s };
    const [front, back] = sheetPages(project, "duplex", () => null);
    expect(front!.ops.filter((o) => o.op === "line" || o.op === "text")).toEqual([]);
    // Only the marks: 4 Ls, 2 rectangles each.
    expect(front!.ops.filter((o) => o.op === "rect")).toHaveLength(8);
    // The backs, which the machine never reads, can have them.
    expect(back!.ops.some((o) => o.op === "line")).toBe(true);
    expect(back!.ops.some((o) => o.op === "text")).toBe(true);
  });

  it("gives the sizes to measure a printed sheet by", () => {
    const s = on("letter", "standard");
    const { cards, marks } = sheetSizes(grid(s), s);
    // 4 cards of 63 mm, 1.25 mm apart, and 0.625 mm of bleed outside: 257 × 177.25 + 1.25.
    expect(cards.w).toBeCloseTo(4 * 63 + 3 * 1.25 + 1.25, 6);
    expect(cards.h).toBeCloseTo(2 * 88 + 1.25 + 1.25, 6);
    expect(marks!.w).toBeCloseTo(279.4 - 20, 6);
    expect(marks!.h).toBeCloseTo(215.9 - 20, 6);
    expect(sheetSizes(grid(DEFAULT_SETTINGS), DEFAULT_SETTINGS).marks).toBeNull();
  });
});

describe("the backs' outer bleed", () => {
  it("reaches further only past the sheet's outside edges, where the backs land", () => {
    const s = on("letter", "standard", { backOuterBleed: 2 });
    const g = grid(s);
    // Landscape on the long edge: the rows mirror, so the front's top row prints along the back's bottom.
    expect(g.mirrorColumns).toBe(false);
    expect(backsTurned(g)).toBe(true);
    const corner = printedArea(g, s, 0, "back", s.bleed);
    const trim = trimOf(frontCell(g, s, 0), s);
    // Slot 1 (front top left) is the back's bottom left: 2 mm more at the left and bottom.
    expect(corner.x).toBeCloseTo(trim.x - s.bleed - 2, 6);
    expect(corner.w).toBeCloseTo(trim.w + 2 * s.bleed + 2, 6);
    expect(corner.h).toBeCloseTo(trim.h + 2 * s.bleed + 2, 6);
    // An inner card's back keeps the sheet's bleed toward its neighbours.
    const inner = printedArea(g, s, 1, "back", s.bleed);
    expect(inner.w).toBeCloseTo(trim.w + 2 * s.bleed, 6);
    // The fronts never change.
    const front = printedArea(g, s, 0, "front", s.bleed);
    expect(front.w).toBeCloseTo(trim.w + 2 * s.bleed, 6);
    expect(printedArea(g, { ...s, backOuterBleed: 0 }, 0, "back", s.bleed).w).toBeCloseTo(trim.w + 2 * s.bleed, 6);
  });

  it("clips each back in the PDF to it", () => {
    const s = on("letter", "standard", { backOuterBleed: 2 });
    const project = { v: 1 as const, name: "Test", cards: [{ id: "a", name: "A", count: 8, front: null }], back: { src: "mpc" as const, id: "x".repeat(33), dpi: 1200 }, settings: s };
    const extent = { l: 3, t: 3, r: 3, b: 3 };
    const [, back] = sheetPages(project, "duplex", () => ({ key: "k", extent }));
    const clips = back!.ops.filter((o) => o.op === "image").map((o) => (o as { clip: { w: number; h: number } }).clip);
    // Four corner cards reach 2 mm further on two sides, the four between them on one.
    const extra = clips.map((c) => Math.round(((c.w + c.h) / 72) * 25.4 - (63 + 88 + 4 * s.bleed)));
    expect(extra.sort()).toEqual([2, 2, 2, 2, 4, 4, 4, 4]);
  });

  it("reaches past an empty slot's side too, on a sheet the cards don't fill", () => {
    const s = on("letter", "standard", { backOuterBleed: 2 });
    // 4 cards: the front's top row, the back's bottom row, with nothing above them.
    const project = { v: 1 as const, name: "Test", cards: [{ id: "a", name: "A", count: 4, front: null }], back: { src: "mpc" as const, id: "x".repeat(33), dpi: 1200 }, settings: s };
    const [, back] = sheetPages(project, "duplex", () => ({ key: "k", extent: { l: 4, t: 4, r: 4, b: 4 } }));
    const clips = back!.ops.filter((o) => o.op === "image").map((o) => (o as { clip: { w: number; h: number } }).clip);
    const extra = clips.map((c) => Math.round(((c.w + c.h) / 72) * 25.4 - (63 + 88 + 4 * s.bleed)));
    // The two ends: their outer side, top and bottom; the two between: top and bottom.
    expect(extra.sort()).toEqual([4, 4, 6, 6]);
  });

  it("keeps the backs' margin ticks clear of their outer bleed", () => {
    const s = { ...DEFAULT_SETTINGS, guidesOnBacks: true, marginMarks: true, backOuterBleed: 2 };
    const g = grid(s);
    const slots = Array.from({ length: g.perPage }, (_, i) => i);
    const areas = slots.map((i) => printedArea(g, s, i, "back", s.bleed));
    const top = Math.min(...areas.map((a) => a.y));
    const left = Math.min(...areas.map((a) => a.x));
    const ticks = guideLines(g, s, slots, "back").filter((l) => l.y1 === 0 || l.x1 === 0);
    expect(ticks.length).toBeGreaterThan(0);
    for (const t of ticks) {
      if (t.y1 === 0 && t.x1 === t.x2) expect(t.y2).toBeLessThan(top);
      if (t.x1 === 0 && t.y1 === t.y2) expect(t.x2).toBeLessThan(left);
    }
  });

  it("keeps the noted cut settings, in Silhouette Studio's ranges", () => {
    const s = cleanSettings({ cutMaterial: "Koala 66 lb matte card stock, the heavy one", cutDepth: 6.4, cutForce: 50, cutSpeed: 0, cutPasses: "two", backOuterBleed: 9, pictureQuality: "huge" });
    expect([s.cutMaterial, s.cutDepth, s.cutForce, s.cutSpeed, s.cutPasses]).toEqual(["Koala 66 lb matte card stock, th", 6, 33, 1, null]);
    // A space typed at the end of a word survives (the field trims when it loses focus).
    expect(cleanSettings({ cutMaterial: "Cardstock " }).cutMaterial).toBe("Cardstock ");
    expect(s.backOuterBleed).toBe(5);
    expect(s.pictureQuality).toBe("best");
    expect(cleanSettings({}).cutDepth).toBeNull();
  });
});
