import { describe, expect, it } from "vitest";
import {
  calibrationPages,
  alphaBandWords,
  backCell,
  backsTurned,
  CARD_SIZES,
  cornerClearing,
  cutRadius,
  customSilhouetteFromScm,
  cutBorderProblem,
  cutSlotsFor,
  cutTemplateStudio3,
  cutTemplateSvg,
  cutTestPages,
  cutTrims,
  cleanSettings,
  DEFAULT_SETTINGS,
  FILL_PAST,
  feedGuide,
  feedNote,
  feedNoteProblem,
  frontCell,
  frontFeedEdges,
  grid,
  HAND_NOTE,
  guideLines,
  helveticaWidth,
  layoutWarnings,
  leadingEdgePortraitPreset,
  leadingEdgeShift,
  MARGIN,
  PAGE_SIZES,
  paginate,
  registrationMarks,
  SCM_LAYOUTS,
  scmFor,
  scmProblem,
  scmReach,
  scmAlphaBands,
  scmSettings,
  sheetChrome,
  sheetMargins,
  sheetOffsetsWords,
  sheetPages,
  sheetSizes,
  sheetTrims,
  slotsInAlphaBands,
  slotsOutsideCutBorder,
  slotsUnderMarks,
  studio3CornerRadius,
  studio3MarkLength,
  studio3Problem,
  TRAILING_EDGE_ZONE_MM,
  trailingClearLandscapePreset,
  trailingEdgeShift,
  validCustomSilhouetteFromScm,
  printedArea,
  trimOf,
  turnedToPortrait,
  writePdf,
  type PdfOp,
  type PdfPage,
  type PrintSettings,
  type RoundRect,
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
    // Turned over by hand for the backs, as Bryan prints them (8 Dec 2026).
    expect([s.landscape, s.columns, s.rows, s.bleed, s.gapX, s.guides, s.pageLabels, s.flip]).toEqual([true, 4, 2, 0.625, 0, "none", true, "hand"]);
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
    expect(layoutWarnings(g9, nine)[0]).toMatch(/slots 1, 2, 3, 7, 8 and 9 sit where a Cameo 5 Alpha scans for 4 marks/);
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

  it("prints no guides on its fronts, where the machine could take them for marks, and keeps its label between them", () => {
    // Turned back on after laying the sheet out (scmSettings turns them off).
    const s: PrintSettings = { ...on("letter", "standard", { scmMarks: 4 }), guides: "lines", marginMarks: true, pageLabels: true, guidesOnBacks: true };
    const project = { v: 1 as const, name: "Test", cards: [{ id: "a", name: "A", count: 8, front: null }], back: null, settings: s };
    const [front, back] = sheetPages(project, "duplex", () => null, undefined, "2026-12-08");
    expect(front!.ops.filter((o) => o.op === "line")).toEqual([]);
    // The hand-turn note at the end going in last, and the label: the project, the day, the sheet
    // and the template (Bryan's v6 sheet), up the right side here, clear of the Alpha's bands.
    const texts = front!.ops.filter((o) => o.op === "text") as Extract<PdfOp, { op: "text" }>[];
    expect(texts.map((t) => t.text).sort()).toEqual([`PAGE 2: ${HAND_NOTE}`, "Test, 2026-12-08, sheet 1 of 1, fronts, template letter-standard-v6, 4 marks"]);
    const label = texts.find((t) => !t.text.endsWith(HAND_NOTE))!;
    expect(label.up).toBe(true);
    const g = grid(s);
    const bands = scmAlphaBands(g.pageW, g.pageH, s, 8.04);
    const fromBottom = (label.y * 25.4) / 72;
    expect(fromBottom).toBeGreaterThan(bands[1]!.h + 0.5);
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
    const s: PrintSettings = { ...on("letter", "standard", { backOuterBleed: 2 }), flip: "long" };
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
    const s: PrintSettings = { ...on("letter", "standard", { backOuterBleed: 2 }), flip: "long" };
    const project = { v: 1 as const, name: "Test", cards: [{ id: "a", name: "A", count: 8, front: null }], back: { src: "mpc" as const, id: "x".repeat(33), dpi: 1200 }, settings: s };
    const extent = { l: 3, t: 3, r: 3, b: 3 };
    const [, back] = sheetPages(project, "duplex", () => ({ key: "k", extent }));
    const clips = back!.ops.filter((o) => o.op === "image").map((o) => (o as { clip: { w: number; h: number } }).clip);
    // Four corner cards reach 2 mm further on two sides, the four between them on one.
    const extra = clips.map((c) => Math.round(((c.w + c.h) / 72) * 25.4 - (63 + 88 + 4 * s.bleed)));
    expect(extra.sort()).toEqual([2, 2, 2, 2, 4, 4, 4, 4]);
  });

  it("reaches past an empty slot's side too, on a sheet the cards don't fill", () => {
    const s: PrintSettings = { ...on("letter", "standard", { backOuterBleed: 2 }), flip: "long" };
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
    const s = cleanSettings({ cutMaterial: "Koala 66 lb matte card stock, the heavy one", cutDepth: 6.4, cutForce: 80, cutSpeed: 0, cutPasses: "two", backOuterBleed: 9, pictureQuality: "huge", cutMat: "electrostatic", cutShiftX: 5, cutShiftY: -5, registrationLength: 30 });
    expect([s.cutMaterial, s.cutDepth, s.cutForce, s.cutSpeed, s.cutPasses]).toEqual(["Koala 66 lb matte card stock, th", 6, 50, 1, null]);
    expect([s.cutMat, s.cutShiftX, s.cutShiftY, s.registrationLength]).toEqual(["electrostatic", 3, -3, 20]);
    // A space typed at the end of a word survives (the field trims when it loses focus).
    expect(cleanSettings({ cutMaterial: "Cardstock " }).cutMaterial).toBe("Cardstock ");
    expect(s.backOuterBleed).toBe(5);
    expect(s.pictureQuality).toBe("best");
    expect(cleanSettings({}).cutDepth).toBeNull();
    expect(cleanSettings({ cutMat: "unknown" }).cutMat).toBe("sticky");
  });
});

/**
 * The shortest distance, mm, from each of the front's marks to anything printed on it: each card
 * with its bleed, less what cornerClearing leaves white, sampled every 0.05 mm over the 40 mm
 * square at each corner of the page.
 */
function markClearance(s: PrintSettings, step = 0.05): number[] {
  const g = grid(s);
  const { marks } = registrationMarks(g, s);
  const clearing = cornerClearing(g, s);
  const areas = Array.from({ length: g.perPage }, (_, i) => printedArea(g, s, i, "front", s.bleed));
  const inside = (r: { x: number; y: number; w: number; h: number }, x: number, y: number) => x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;
  const inRound = (k: RoundRect, x: number, y: number) => {
    if (!inside(k, x, y)) return false;
    const cx = Math.min(Math.max(x, k.x + k.r), k.x + k.w - k.r);
    const cy = Math.min(Math.max(y, k.y + k.r), k.y + k.h - k.r);
    return (x - cx) ** 2 + (y - cy) ** 2 <= k.r ** 2;
  };
  const printed = (x: number, y: number) =>
    areas.some((a) => inside(a, x, y)) && !(clearing && clearing.zones.some((z) => inside(z, x, y)) && !clearing.keep.some((k) => inRound(k, x, y)));
  const toRect = (r: { x: number; y: number; w: number; h: number }, x: number, y: number) => Math.hypot(Math.max(r.x - x, 0, x - r.x - r.w), Math.max(r.y - y, 0, y - r.y - r.h));
  const best = marks.map(() => Infinity);
  for (const [x0, y0] of [
    [0, 0],
    [g.pageW - 40, 0],
    [0, g.pageH - 40],
    [g.pageW - 40, g.pageH - 40],
  ] as const) {
    for (let y = y0; y <= y0 + 40; y += step) {
      for (let x = x0; x <= x0 + 40; x += step) {
        const d = marks.map((m) => toRect(m, x, y));
        if (d.every((v, i) => v >= best[i]!) || !printed(x, y)) continue;
        d.forEach((v, i) => {
          best[i] = Math.min(best[i]!, v);
        });
      }
    }
  }
  return best;
}

describe("the fronts' corners around Silhouette Card Maker's marks", () => {
  it("are left white past half a millimetre outside each rounded cut, so the nearest card is as far from a mark as on Bryan's v6 sheet", () => {
    // Bryan's Cameo 5 Alpha (8 Dec 2026) took the cards' black borders, about 1 mm from the Ls,
    // for marks; his patched v6 sheet measured 2.6 to 2.75 mm, and every mark read.
    for (const marks of [3, 4] as const) {
      const s = on("letter", "standard", { scmMarks: marks });
      expect(s.scmClearCorners).toBe(true);
      const before = markClearance({ ...s, scmClearCorners: false }, 0.1);
      const after = markClearance(s, 0.1);
      expect(Math.min(...before)).toBeLessThan(1.1);
      expect(Math.min(...after)).toBeGreaterThan(2.5);
    }
  }, 30_000);

  it("rounds the SVG template's corners as Silhouette Card Maker's template does, round corners off or on", () => {
    for (const roundCorners of [true, false]) {
      const s: PrintSettings = { ...on("letter", "standard"), roundCorners };
      expect(cutTemplateSvg(grid(s), s, [0])).toContain('rx="3" ry="3"');
      const j: PrintSettings = { ...on("letter", "japanese"), roundCorners };
      expect(cutTemplateSvg(grid(j), j, [0])).toContain('rx="1" ry="1"');
    }
    // Other layouts follow the switch.
    expect(cutTemplateSvg(grid(DEFAULT_SETTINGS), { ...DEFAULT_SETTINGS, roundCorners: false }, [0])).not.toContain("rx=");
  });

  it("keeps the label along the top between the marks with 3, out of the corner squares", () => {
    const s = on("letter", "standard");
    const project = { v: 1 as const, name: "Blue tricks", cards: [{ id: "a", name: "A", count: 8, front: null }], back: null, settings: s };
    const [front] = sheetPages(project, "fronts", () => null, undefined, "2026-12-08");
    const label = front!.ops.find((o) => o.op === "text") as Extract<PdfOp, { op: "text" }>;
    expect(label.text).toBe("Blue tricks, 2026-12-08, sheet 1 of 1, fronts, template letter-standard-v6, 3 marks");
    expect(label.up).toBeUndefined();
    const g = grid(s);
    // Along the top margin, starting past the 35 mm corner square, the marks and the cleared corners in it.
    expect((label.x * 25.4) / 72).toBeGreaterThan(35);
    expect(g.pageH - (label.y * 25.4) / 72).toBeLessThan(18.7);
    // Turned off, none.
    expect(sheetPages({ ...project, settings: { ...s, pageLabels: false } }, "fronts", () => null)[0]!.ops.some((o) => o.op === "text")).toBe(false);
  });

  it("are cleared on every paper and card it has a template for", () => {
    const seen: string[] = [];
    for (const [page, cards] of Object.entries(SCM_LAYOUTS) as [ScmPaper, (typeof SCM_LAYOUTS)[ScmPaper]][]) {
      for (const [card, sizes] of Object.entries(cards) as [ScmCard, { borderless: unknown }][]) {
        for (const borderless of sizes.borderless ? [false, true] : [false]) {
          const s = on(page, card, { scmBorderless: borderless });
          const before = Math.min(...markClearance({ ...s, scmClearCorners: false }, 0.2));
          const after = Math.min(...markClearance(s, 0.2));
          // Never nearer than before, and at least 1.5 mm.
          expect(after, `${page} ${card}${borderless ? " borderless" : ""}`).toBeGreaterThanOrEqual(Math.min(before, 1.5) - 0.2);
          expect(after + 0.2, `${page} ${card}${borderless ? " borderless" : ""}`).toBeGreaterThanOrEqual(before);
          seen.push(`${page} ${card}${borderless ? " borderless" : ""}: ${before.toFixed(2)} -> ${after.toFixed(2)}`);
        }
      }
    }
    if (process.env.SHOW_CLEARANCE) console.log(seen.join("\n"));
  }, 30_000);

  it("draws them white in the PDF, over the cards and under the marks, and only on the fronts", () => {
    const s = on("letter", "standard");
    const project = { v: 1 as const, name: "Test", cards: [{ id: "a", name: "A", count: 8, front: null }], back: { src: "mpc" as const, id: "x".repeat(33), dpi: 1200 }, settings: s };
    const [front, back] = sheetPages(project, "duplex", () => ({ key: "k", extent: { l: 3, t: 3, r: 3, b: 3 } }));
    const ops = front!.ops.map((o) => o.op);
    const cleared = ops.indexOf("fillAround");
    expect(ops.filter((o) => o === "fillAround")).toHaveLength(4);
    expect(cleared).toBeGreaterThan(ops.lastIndexOf("image"));
    expect(cleared).toBeLessThan(ops.indexOf("rect"));
    const zone = front!.ops.find((o) => o.op === "fillAround") as Extract<PdfOp, { op: "fillAround" }>;
    expect(zone.color).toEqual([1, 1, 1]);
    // The corner cards' cuts, grown by 0.5 mm, rounded to 3.5 mm.
    expect(zone.keep.length).toBeGreaterThan(0);
    expect((zone.keep[0]!.r * 25.4) / 72).toBeCloseTo(3.5, 6);
    expect(back!.ops.some((o) => o.op === "fillAround")).toBe(false);
    expect(sheetPages({ ...project, settings: { ...s, scmClearCorners: false } }, "fronts", () => null)[0]!.ops.some((o) => o.op === "fillAround")).toBe(false);
    const pdf = new TextDecoder("latin1").decode(Uint8Array.from(writePdf([front!], new Map([["k", { width: 10, height: 10, components: 3 as const, adobeInverted: false, length: 1, data: new Uint8Array([0]) }]])).flatMap((p) => [...(p as Uint8Array)])));
    expect(pdf).toContain("1 1 1 rg");
    expect(pdf).toContain(" c h f* Q");
    // The fill's outer edge lies outside the clip, never on it: an edge on the clip's own line drew
    // a white hairline across the corner cards in a viewer (Bryan, 9 Dec 2026).
    const n = (v: number) => String(Math.round(v * 1000) / 1000);
    const a = zone.area;
    const clip = `${n(a.x)} ${n(a.y)} ${n(a.w)} ${n(a.h)} re W n`;
    const fill = `rg ${n(a.x - FILL_PAST)} ${n(a.y - FILL_PAST)} ${n(a.w + 2 * FILL_PAST)} ${n(a.h + 2 * FILL_PAST)} re `;
    expect(pdf).toContain(`${clip} 1 1 1 ${fill}`);
    expect(pdf).not.toContain(`1 1 1 rg ${n(a.x)} ${n(a.y)} ${n(a.w)} ${n(a.h)} re `);
  });
});

describe("a sheet turned over by hand", () => {
  /** A point on a page as it comes out of the printer, mm from the printed page's top left. */
  const printed = (g: { pageW: number; pageH: number }, turned: boolean, x: number, y: number) => (turned ? { x: y, y: g.pageW - x } : { x, y });

  it("lands each back behind its front, upright, on Letter's landscape layout printed portrait", () => {
    const s = on("letter", "standard");
    const g = grid(s);
    expect(s.flip).toBe("hand");
    expect(turnedToPortrait(g, s)).toBe(true);
    // As the v6 sheet: the columns mirror on the layout, and the backs aren't turned.
    expect(g.mirrorColumns).toBe(true);
    expect(backsTurned(g)).toBe(false);
    // Bryan's way: page 1 printed, the sheet turned over, the other end in first. Seen from the
    // back with page 2's top (the end that went in first) up, a point of the front at (x, y) on
    // the printed portrait page is at (x, height - y).
    const H = g.pageW;
    for (let slot = 0; slot < g.perPage; slot++) {
      const f = trimOf(frontCell(g, s, slot), s);
      const b = trimOf(backCell(g, s, slot), s);
      const front = printed(g, true, f.x + f.w / 2, f.y + f.h / 2);
      const back = printed(g, true, b.x + b.w / 2, b.y + b.h / 2);
      expect(back.x).toBeCloseTo(front.x, 6);
      expect(back.y).toBeCloseTo(H - front.y, 6);
    }
    // Upright: a card's top on the layout points the same way on both pages (to the printed
    // page's left), and that left edge stays left when the sheet turns over end for end, as a
    // card turns over along its length.
  });

  it("prints portrait pages with the note on the fronts' end that goes in last, and asks the dialog for no duplex", () => {
    const s = on("letter", "standard");
    const project = { v: 1 as const, name: "Test", cards: [{ id: "a", name: "A", count: 9, front: null }], back: { src: "mpc" as const, id: "x".repeat(33), dpi: 1200 }, settings: s };
    const pages = sheetPages(project, "duplex", () => null);
    expect(pages.map((p) => p.portrait)).toEqual([true, true, true, true]);
    const notes = pages.map((p) => p.ops.filter((o) => o.op === "text" && o.text.endsWith(HAND_NOTE)).map((o) => (o as { text: string }).text));
    expect(notes).toEqual([[`PAGE 2: ${HAND_NOTE}`], [`PAGE 1: ${HAND_NOTE}`], [`PAGE 4: ${HAND_NOTE}`], [`PAGE 3: ${HAND_NOTE}`]]);
    // Down the layout's left edge, the printed page's bottom, with an arrow either side on BOTH sides; no marks on the backs.
    const text = pages[0]!.ops.find((o) => o.op === "text" && o.text.endsWith(HAND_NOTE)) as Extract<PdfOp, { op: "text" }>;
    expect(text.down).toBe(true);
    expect((text.x * 25.4) / 72).toBeLessThan(8);
    expect(pages[0]!.ops.filter((o) => o.op === "poly")).toHaveLength(2);
    expect(pages[1]!.ops.filter((o) => o.op === "poly")).toHaveLength(2);
    expect(pages[1]!.ops.some((o) => o.op === "rect")).toBe(false);
    // Backs-only prints FRONTS: ... turn-over note.
    expect(sheetPages(project, "backs", () => null)[0]!.ops.some((o) => o.op === "text" && o.text === `FRONTS: ${HAND_NOTE}`)).toBe(true);
    // Fronts alone say the backs follow; with no backs, nothing.
    expect(sheetPages(project, "fronts", () => null)[0]!.ops.some((o) => o.op === "text" && o.text === `BACKS: ${HAND_NOTE}`)).toBe(true);
    expect(sheetPages({ ...project, back: null }, "fronts", () => null)[0]!.ops.some((o) => o.op === "text" && o.text.endsWith(HAND_NOTE))).toBe(false);
    const pdf = new TextDecoder("latin1").decode(Uint8Array.from(writePdf(pages.slice(0, 1), new Map()).flatMap((p) => [...(p as Uint8Array)])));
    expect(pdf).toContain("/MediaBox [0 0 612 792]");
    expect(pdf).toContain("q 0 1 -1 0 612 0 cm");
    expect(pdf).not.toContain("/Duplex");
    // The calibration sheet turns the same way, with the same note.
    const test = calibrationPages(s);
    expect(test.map((p) => p.portrait)).toEqual([true, true]);
    expect(test[0]!.ops.some((o) => o.op === "text" && o.text === `PAGE 2: ${HAND_NOTE}`)).toBe(true);
  });

  it("keeps a duplex printer's turn once chosen, and starts Silhouette Card Maker's layout by hand", () => {
    const duplex = scmSettings({ ...on("letter", "standard"), flip: "long" });
    expect(duplex.flip).toBe("long");
    expect(scmSettings({ ...DEFAULT_SETTINGS, flip: "long" }).flip).toBe("hand");
    expect(cleanSettings({ flip: "hand" }).flip).toBe("hand");
    expect(cleanSettings({ flip: "sideways" }).flip).toBe("long");
    // A duplex sheet stays landscape, its note saying which edge it turns over, with no arrows.
    const project = { v: 1 as const, name: "Test", cards: [{ id: "a", name: "A", count: 8, front: null }], back: null, settings: duplex };
    const [front] = sheetPages(project, "duplex", () => null);
    expect(front!.portrait).toBeUndefined();
    expect(front!.ops.some((o) => o.op === "text" && o.text.endsWith(HAND_NOTE))).toBe(false);
    expect(front!.ops.some((o) => o.op === "text" && o.text === "PAGE 2: TURN THE SHEET OVER ITS LONG EDGE")).toBe(true);
    expect(front!.ops.some((o) => o.op === "poly")).toBe(false);
  });

  it("says how to turn the sheet for every print with backs, on a duplex printer too", () => {
    const s: PrintSettings = { ...DEFAULT_SETTINGS, flip: "short" };
    const project = { v: 1 as const, name: "Test", cards: [{ id: "a", name: "A", count: 9, front: null }], back: { src: "mpc" as const, id: "x".repeat(33), dpi: 1200 }, settings: s };
    const said = (pages: PdfPage[]) => pages.map((p) => p.ops.filter((o) => o.op === "text" && o.text.includes("TURN THE SHEET")).map((o) => (o as { text: string }).text));
    expect(said(sheetPages(project, "duplex", () => null))).toEqual([
      ["PAGE 2: TURN THE SHEET OVER ITS SHORT EDGE"],
      ["PAGE 1: TURN THE SHEET OVER ITS SHORT EDGE"],
    ]);
    // Fronts printed now for backs printed later.
    expect(said(sheetPages(project, "fronts", () => null))).toEqual([["BACKS: TURN THE SHEET OVER ITS SHORT EDGE"]]);
    expect(said(sheetPages({ ...project, back: null }, "fronts", () => null))).toEqual([[]]);
    expect(said(calibrationPages(s))).toEqual([
      ["PAGE 2: TURN THE SHEET OVER ITS SHORT EDGE"],
      ["PAGE 1: TURN THE SHEET OVER ITS SHORT EDGE"],
    ]);
  });

  it("fits the note into Letter's thin bottom margin, inside the printer's unprintable edge", () => {
    // Letter portrait, 3 × 3: 4.7 mm below the cards, 3 mm of it more than most printers ink.
    const s: PrintSettings = { ...DEFAULT_SETTINGS, flip: "hand" };
    const g = grid(s);
    const note = feedNote(g, s)!;
    expect(note.edge).toBe("bottom");
    expect(note.centre - note.half).toBeGreaterThanOrEqual(MARGIN);
    const cards = g.pageH - Math.max(...Array.from({ length: g.perPage }, (_, i) => printedArea(g, s, i, "front", s.bleed)).map((c) => c.y + c.h));
    expect(note.centre + note.half).toBeLessThanOrEqual(cards + 1e-9);
    expect(note.centre + note.arrow).toBeLessThanOrEqual(cards + 1e-9);
    const project = { v: 1 as const, name: "Test", cards: [{ id: "a", name: "A", count: 9, front: null }], back: { src: "mpc" as const, id: "x".repeat(33), dpi: 1200 }, settings: s };
    const [front] = sheetPages(project, "duplex", () => null);
    const text = front!.ops.find((o) => o.op === "text" && o.text === `PAGE 2: ${HAND_NOTE}`) as Extract<PdfOp, { op: "text" }>;
    // Its capitals and its comma's tail (Helvetica: 0.718 above the line, 0.147 below) fit the band.
    expect(text.size).toBeGreaterThanOrEqual(5);
    const base = (text.y * 25.4) / 72;
    const mm = (text.size * 25.4) / 72;
    expect(base - 0.147 * mm).toBeGreaterThanOrEqual(MARGIN - 1e-9);
    expect(base + 0.718 * mm).toBeLessThanOrEqual(cards + 1e-9);
    // The bottom ticks give way to the note only when it prints: fronts with no backs keep them all.
    const slots = Array.from({ length: g.perPage }, (_, i) => i);
    const lines = (page: PdfPage) => page.ops.filter((o) => o.op === "line").length;
    expect(lines(front!)).toBe(guideLines(g, s, slots, "front", note.box).length);
    const [alone] = sheetPages({ ...project, back: null }, "fronts", () => null);
    expect(lines(alone!)).toBe(guideLines(g, s, slots, "front").length);
    expect(lines(alone!)).toBeGreaterThan(lines(front!));
  });

  it("puts the note across a portrait sheet's bottom, moving the page label out of its way", () => {
    // A4 portrait, 3 × 3: 13.5 mm free at the bottom.
    const s: PrintSettings = { ...DEFAULT_SETTINGS, page: "a4", pageW: PAGE_SIZES.a4.w, pageH: PAGE_SIZES.a4.h, flip: "hand" };
    const g = grid(s);
    expect(turnedToPortrait(g, s)).toBe(false);
    const note = feedNote(g, s);
    expect(note?.edge).toBe("bottom");
    const project = { v: 1 as const, name: "Test", cards: [{ id: "a", name: "A", count: 9, front: null }], back: { src: "mpc" as const, id: "x".repeat(33), dpi: 1200 }, settings: s };
    const [front] = sheetPages(project, "duplex", () => null);
    const texts = front!.ops.filter((o) => o.op === "text") as Extract<PdfOp, { op: "text" }>[];
    expect(texts.map((t) => t.text)).toContain(`PAGE 2: ${HAND_NOTE}`);
    // The labels read up the left side or along the top instead (or are left off), never along the bottom with the note.
    expect(texts.filter((t) => !t.text.endsWith(HAND_NOTE)).every((t) => t.up || t.y > (g.pageH / 2) * (72 / 25.4))).toBe(true);
    // The margin ticks stop short of it.
    const box = note!.box;
    for (const l of guideLines(g, s, Array.from({ length: g.perPage }, (_, i) => i), "front", box)) {
      const crosses = Math.max(l.x1, l.x2) > box.x && Math.min(l.x1, l.x2) < box.x + box.w && Math.max(l.y1, l.y2) > box.y && Math.min(l.y1, l.y2) < box.y + box.h;
      expect(crosses).toBe(false);
    }
  });

  it("can turn turn-over notes off cleanly, and falls back to the left margin on tight duplex sheets", () => {
    const off = on("letter", "standard", { feedNotes: false });
    expect(feedNote(grid(off), off)).toBeNull();
    expect(feedNoteProblem(grid(off), off)).toBeNull();
    const project = { v: 1 as const, name: "Test", cards: [{ id: "a", name: "A", count: 8, front: null }], back: { src: "mpc" as const, id: "x".repeat(33), dpi: 1200 }, settings: off };
    expect(sheetPages(project, "duplex", () => null)[0]!.ops.some((o) => o.op === "text" && o.text.includes("TURN THE SHEET"))).toBe(false);
    expect(calibrationPages(off)[0]!.ops.some((o) => o.op === "text" && o.text.includes("TURN THE SHEET"))).toBe(false);

    // Letter 3 × 3 with 1.5 mm bleed leaves only 3.2 mm at the bottom (< 4.6 mm), but 9.45 mm on the left:
    // non-hand duplex falls back to the left edge, and the sheet label moves off the left so they never collide.
    const tightLong: PrintSettings = { ...DEFAULT_SETTINGS, bleed: 1.5, flip: "long" };
    const tightGrid = grid(tightLong);
    expect(feedNote(tightGrid, tightLong)?.edge).toBe("left");
    expect(feedNoteProblem(tightGrid, tightLong)).toBeNull();
    const tightProj = { v: 1 as const, name: "Tight", cards: [{ id: "a", name: "A", count: 9, front: null }], back: { src: "mpc" as const, id: "x".repeat(33), dpi: 1200 }, settings: tightLong };
    const tightPlaced = paginate(tightProj.cards, tightLong, tightGrid)[0]!;
    const chrome = sheetChrome(tightProj, tightPlaced, "front", { sheet: 0, total: 1, mode: "duplex", backPage: 2, made: "2026-12-10" });
    expect(chrome.note.some((o) => o.op === "text" && o.text === "PAGE 2: TURN THE SHEET OVER ITS LONG EDGE" && o.up)).toBe(true);
    // Label does not sit on the left edge alongside the note (it moves to top or right, or omits if cramped).
    const labelText = chrome.label.find((o) => o.op === "text") as Extract<PdfOp, { op: "text" }> | undefined;
    if (labelText && labelText.up) expect((labelText.x * 25.4) / 72).toBeGreaterThan(tightGrid.pageW / 2);

    // SCM 4-mark landscape on long-edge duplex: bottom is in the Alpha scan band, so feedNote falls back to the left edge.
    const alphaLong = on("letter", "standard", { scmMarks: 4, flip: "long" });
    expect(feedNote(grid(alphaLong), alphaLong)?.edge).toBe("left");
    expect(feedNoteProblem(grid(alphaLong), alphaLong)).toBeNull();

    // When hand-turn can't fit (e.g. tight bottom margin or Alpha 4-mark borderless), feedNoteProblem explains why.
    const tightHand: PrintSettings = { ...DEFAULT_SETTINGS, bleed: 1.5, flip: "hand" };
    expect(feedNote(grid(tightHand), tightHand)).toBeNull();
    expect(feedNoteProblem(grid(tightHand), tightHand)).toMatch(/bottom margin is 3\.2 mm/);

    const alphaBorderless = on("letter", "standard", { scmBorderless: true, scmMarks: 4, flip: "hand" });
    expect(feedNote(grid(alphaBorderless), alphaBorderless)).toBeNull();
    expect(feedNoteProblem(grid(alphaBorderless), alphaBorderless)).toMatch(/4-mark scan bands/);

    // Narrow 120 × 200 mm custom sheet on long edge: bottom has only 28 mm text room (too narrow
    // for the 5 pt note), so feedNote skips bottom and falls back to the 200 mm left margin.
    const narrowLong: PrintSettings = { ...DEFAULT_SETTINGS, page: "custom", pageW: 120, pageH: 200, columns: 1, rows: 1, flip: "long" };
    const narrowGrid = grid(narrowLong);
    expect(feedNote(narrowGrid, narrowLong)?.edge).toBe("left");
    expect(feedNoteProblem(narrowGrid, narrowLong)).toBeNull();

    // Narrow 120 × 120 mm custom sheet: neither bottom nor left can fit the 5 pt note, so feedNote
    // is null and feedNoteProblem explains why.
    const tinyLong: PrintSettings = { ...DEFAULT_SETTINGS, page: "custom", pageW: 120, pageH: 120, columns: 1, rows: 1, flip: "long" };
    expect(feedNote(grid(tinyLong), tinyLong)).toBeNull();
    expect(feedNoteProblem(grid(tinyLong), tinyLong)).toMatch(/too narrow/);

    // Wide-glyph label (@ = 1015, Æ = 1000, W = 944) on a 50 mm narrow page fits within actual Helvetica glyph width.
    const slimPage: PrintSettings = { ...DEFAULT_SETTINGS, page: "custom", pageW: 50, pageH: 120, card: "custom", cardW: 36, cardH: 80, bleed: 0, columns: 1, rows: 1, offsetY: 12, pageLabels: true };
    for (const name of ["W".repeat(40), "@Æ".repeat(20)]) {
      const slimProj = { v: 1 as const, name, cards: [{ id: "a", name: "A", count: 1, front: null }], back: null, settings: slimPage };
      const slimPlaced = paginate(slimProj.cards, slimPage, grid(slimPage))[0]!;
      const slimChrome = sheetChrome(slimProj, slimPlaced, "front", { sheet: 0, total: 1, mode: "fronts", made: "2026-12-10" });
      const slimLbl = slimChrome.label.find((o) => o.op === "text") as Extract<PdfOp, { op: "text" }> | undefined;
      if (slimLbl) {
        const span = slimLbl.up ? 120 - 16 : 50 - 16;
        expect(helveticaWidth(slimLbl.text, slimLbl.size)).toBeLessThanOrEqual(span);
      }
    }
    expect(helveticaWidth("@", 72)).toBeCloseTo((1015 / 1000) * 25.4, 3);
    expect(helveticaWidth("Æ", 72)).toBeCloseTo(25.4, 3);
    expect(helveticaWidth("ø", 72)).toBeCloseTo((611 / 1000) * 25.4, 3);
  });

  it("gives exact rear-feed flip instructions and square-mark orientation for every layout and flip mode", () => {
    // 1. SCM 3-mark Letter 4 × 2 (landscape turned portrait, hand): square is at bottom-left, goes in FIRST.
    const scm4x2 = on("letter", "standard");
    expect(feedGuide(grid(scm4x2), scm4x2)).toMatchObject({
      flip: "hand",
      flipAxis: "short",
      portraitPdf: true,
      hasDot: true,
      dotCorner: "bottom-left",
      dotFirst: true,
      headline: "Square (■) end goes in first",
    });

    // 2. SCM 3-mark Letter borderless 3 × 3 (portrait, hand): square is at top-left, goes in LAST.
    const scm3x3 = on("letter", "standard", { scmBorderless: true });
    expect(feedGuide(grid(scm3x3), scm3x3)).toMatchObject({
      flip: "hand",
      flipAxis: "short",
      portraitPdf: false,
      hasDot: true,
      dotCorner: "top-left",
      dotFirst: false,
      headline: "Square (■) end goes in last (arrow end first)",
    });
    expect(feedGuide(grid(scm3x3), { ...scm3x3, feedNotes: false }).headline).toBe("Square (■) end goes in last (bottom edge first)");

    // 3. Portrait 3-mark on long-edge duplex: square is at top-left, goes in FIRST.
    const scm3x3Long: PrintSettings = { ...on("letter", "standard", { scmBorderless: true }), flip: "long" };
    expect(feedGuide(grid(scm3x3Long), scm3x3Long)).toMatchObject({
      flip: "long",
      flipAxis: "long",
      portraitPdf: false,
      hasDot: true,
      dotCorner: "top-left",
      dotFirst: true,
    });

    // 4. Portrait 3-mark on short-edge duplex: square is at top-left, goes in LAST.
    const scm3x3Short: PrintSettings = { ...on("letter", "standard", { scmBorderless: true }), flip: "short" };
    expect(feedGuide(grid(scm3x3Short), scm3x3Short)).toMatchObject({
      flip: "short",
      flipAxis: "short",
      portraitPdf: false,
      hasDot: true,
      dotCorner: "top-left",
      dotFirst: false,
    });

    // 5. Landscape 3-mark on long/short duplex: dotFirst is null (driver picks CW vs CCW rotation).
    const scm4x2Long: PrintSettings = { ...on("letter", "standard"), flip: "long" };
    expect(feedGuide(grid(scm4x2Long), scm4x2Long)).toMatchObject({
      flip: "long",
      portraitPdf: false,
      hasDot: true,
      dotFirst: null,
    });
    const scm4x2Short: PrintSettings = { ...on("letter", "standard"), flip: "short" };
    expect(feedGuide(grid(scm4x2Short), scm4x2Short)).toMatchObject({
      flip: "short",
      portraitPdf: false,
      hasDot: true,
      dotFirst: null,
    });

    // 6. Plain Letter 3 × 3 (no marks) and SCM 4-mark (4 Ls, no square): hasDot is false.
    const plainHand: PrintSettings = { ...DEFAULT_SETTINGS, flip: "hand" };
    expect(feedGuide(grid(plainHand), plainHand)).toMatchObject({
      hasDot: false,
      dotCorner: null,
      dotFirst: null,
      headline: "Arrow end goes in first",
    });
    const scm4mark = on("letter", "standard", { scmMarks: 4 });
    expect(feedGuide(grid(scm4mark), scm4mark)).toMatchObject({
      hasDot: false,
      dotCorner: null,
      dotFirst: null,
    });
  });

  it("prints a Cut Test Sheet with marks, staggered edge scales, and wrapped instructions", () => {
    const s = on("letter", "standard");
    const [page] = cutTestPages(s, undefined, "2026-12-15");
    expect(page).toBeDefined();
    expect(page!.portrait).toBe(true);
    // Registration marks (3 marks = 5 rects) + red 0-lines + L/R/U/D labels + instructions + sheet label.
    expect(page!.ops.filter((o) => o.op === "rect")).toHaveLength(5);
    const texts = page!.ops.filter((o): o is Extract<PdfOp, { op: "text" }> => o.op === "text").map((o) => o.text);
    expect(texts).toContain("CUT TEST SHEET");
    expect(texts.filter((t) => t === "L").length).toBeGreaterThanOrEqual(8);
    expect(texts.filter((t) => t === "U").length).toBeGreaterThanOrEqual(8);
    expect(texts.some((t) => t.startsWith("Cut test sheet"))).toBe(true);
    // Red 0-lines exist on every card edge.
    const reds = page!.ops.filter((o) => o.op === "line" && o.color[0] > 0.8 && o.color[1] < 0.2);
    expect(reds.length).toBeGreaterThanOrEqual(32);
  });

  it("extends cornerClearing, registrationLength, sheetSizes marks, and cut border checks to custom Silhouette mode", () => {
    const custom: PrintSettings = {
      ...DEFAULT_SETTINGS,
      registration: "silhouette",
      landscape: true,
      columns: 3,
      rows: 2,
      registrationInset: 10,
      registrationLength: 12,
      bleed: 2,
      scmClearCorners: true,
    };
    const g = grid(custom);
    const { marks } = registrationMarks(g, custom);
    // Top-right horizontal arm length is 12 + 0.5 = 12.5 mm.
    expect(marks[1]!.w).toBeCloseTo(12.5, 4);
    expect(sheetSizes(g, custom).marks).toEqual({ w: g.pageW - 20, h: g.pageH - 20 });
    const clearing = cornerClearing(g, custom);
    expect(clearing).not.toBeNull();
    expect(clearing!.zones).toHaveLength(4);
    expect(slotsOutsideCutBorder(g, custom, [0, 1, 2, 3, 4, 5])).toEqual([]);
    // Tight portrait 3x3 runs outside 10 mm cut border on top/bottom rows.
    const tight: PrintSettings = { ...DEFAULT_SETTINGS, registration: "silhouette" };
    expect(slotsOutsideCutBorder(grid(tight), tight, [0, 1, 2, 3, 4, 5, 6, 7, 8])).toEqual([0, 1, 2, 6, 7, 8]);
  });

  it("leads regular back sheet labels with back alignment settings when non-zero and stays clear of Epson's 3.5 mm edge", () => {
    const s = on("letter", "standard", { backRotate: 0.25, backOffsetX: -0.8, backOffsetY: 0.3 });
    const project = { v: 1 as const, name: "A Very Long Commander Deck Name For Testing Truncation", cards: [{ id: "a", name: "A", count: 8, front: null }], back: { src: "mpc" as const, id: "x".repeat(33), dpi: 1200 }, settings: s };
    const [, back] = sheetPages(project, "duplex", () => null, undefined, "2026-12-15");
    const lbl = back!.ops.find((o): o is Extract<PdfOp, { op: "text" }> => o.op === "text" && o.size === 7)!;
    expect(lbl.text).toContain("Turn the backs 0.25°, Backs right -0.80 mm, Backs down 0.30 mm");
    // On tight Letter 3x3 back (8.45 mm side margin), label stays clear of 3.5 mm printer edge.
    const tightBack: PrintSettings = { ...DEFAULT_SETTINGS, backOffsetX: 0.2 };
    const g = grid(tightBack);
    const tightChrome = sheetChrome({ ...project, settings: tightBack }, [], "back", { sheet: 0, total: 1, mode: "duplex", frontPage: 1, made: "2026-12-15" });
    const tlbl = tightChrome.label[0] as Extract<PdfOp, { op: "text" }>;
    const xMm = (tlbl.x * 25.4) / 72;
    const hMm = (tlbl.size * 25.4) / 72;
    const fromEdge = tlbl.up ? Math.min(xMm - hMm, g.pageW - xMm) : Math.min((tlbl.y * 25.4) / 72, g.pageH - (tlbl.y * 25.4) / 72);
    expect(fromEdge).toBeGreaterThanOrEqual(3.4);
  });

  it("keeps Cut Test Sheet scales and trim lines out of Cameo 5 Alpha 4-mark scan bands and explains additive re-testing", () => {
    for (const paper of ["letter", "a4"] as const) {
      const s = on(paper, "standard", { scmMarks: 4, cutShiftX: 1, cutShiftY: 0.25 });
      const g = grid(s);
      const found = scmFor(s);
      expect("layout" in found).toBe(true);
      const bands = scmAlphaBands(g.pageW, g.pageH, s, "layout" in found ? found.layout.length : 0);
      const [page] = cutTestPages(s, undefined, "2026-12-15");
      expect(page).toBeDefined();
      // No line segment (trim OR scale) and no text anchor on the Cut Test Sheet may enter the Alpha scan bands.
      const toMmY = (pdfY: number) => g.pageH - (pdfY * 25.4) / 72;
      const toMmX = (pdfX: number) => (pdfX * 25.4) / 72;
      for (const op of page!.ops) {
        if (op.op === "line") {
          const minX = Math.min(toMmX(op.x1), toMmX(op.x2));
          const maxX = Math.max(toMmX(op.x1), toMmX(op.x2));
          const minY = Math.min(toMmY(op.y1), toMmY(op.y2));
          const maxY = Math.max(toMmY(op.y1), toMmY(op.y2));
          for (const b of bands) {
            const hits = minX < b.x + b.w - 1e-6 && maxX > b.x + 1e-6 && minY < b.y + b.h - 1e-6 && maxY > b.y + 1e-6;
            expect(hits, `${paper} line inside alpha band`).toBe(false);
          }
        } else if (op.op === "text") {
          const x = toMmX(op.x);
          const y = toMmY(op.y);
          for (const b of bands) {
            const hits = x > b.x + 1e-6 && x < b.x + b.w - 1e-6 && y > b.y + 1e-6 && y < b.y + b.h - 1e-6;
            expect(hits, `${paper} text "${op.text}" inside alpha band`).toBe(false);
          }
        }
      }
      // Interior horizontal scales (row seam) and vertical scales still print, plus additive instructions & label.
      const texts = page!.ops.filter((o): o is Extract<PdfOp, { op: "text" }> => o.op === "text").map((o) => o.text);
      expect(texts).toContain("L");
      expect(texts).toContain("U");
      expect(texts.join(" ")).toContain("ADD this remaining reading to it");
      // In a margin, or wrapped inside a card where every margin is taken by bands and scales.
      expect(texts.join(" ")).toContain("saved cut offset: landed right 1.00 mm, down 0.25 mm (add remaining shift)");
    }
  });

  it("clears large custom Silhouette mark reaches and prevents overlapping keep shapes under even-odd fill", () => {
    // Repro 1: 30 mm inset + 20 mm arm reaches 50 mm (beyond 35 mm); cornerClearing extends to cover marks cleanly.
    const bigMarks: PrintSettings = {
      ...DEFAULT_SETTINGS,
      registration: "silhouette",
      landscape: false,
      columns: 2,
      rows: 2,
      bleed: 3,
      gapX: 0,
      gapY: 0,
      offsetY: 16.5,
      registrationInset: 30,
      registrationLength: 20,
      scmClearCorners: true,
    };
    const g1 = grid(bigMarks);
    const clr1 = cornerClearing(g1, bigMarks)!;
    expect(clr1.zones[0]!.w).toBeGreaterThanOrEqual(52);
    // Bottom-left mark is cleared of bleed (clearance > 0.5 mm), while clear-pad warning still alerts about closeness.
    const clearances = markClearance(bigMarks, 0.2);
    expect(Math.min(...clearances)).toBeGreaterThan(0.5);
    expect(slotsUnderMarks(g1, bigMarks, [0, 1, 2, 3])).toEqual([]);
    expect(layoutWarnings(g1, bigMarks).some((w) => w.includes("slot 3"))).toBe(true);
    // Moving cards further so the kept area itself overlaps the mark MUST block export via slotsUnderMarks.
    const hitMark = { ...bigMarks, offsetY: 19 };
    expect(slotsUnderMarks(grid(hitMark), hitMark, [0, 1, 2, 3])).toContain(2);

    // Repro 1b: rounded keep corner that clears the registration square by > 1 mm must NOT falsely block PDF export.
    const roundedClears: PrintSettings = {
      ...DEFAULT_SETTINGS,
      registration: "silhouette",
      landscape: false,
      columns: 2,
      rows: 2,
      bleed: 1,
      gapX: 0,
      gapY: 0,
      offsetX: -28,
      offsetY: -35,
      scmClearCorners: true,
      roundCorners: true,
    };
    expect(Math.min(...markClearance(roundedClears, 0.2))).toBeGreaterThan(1.0);
    expect(slotsUnderMarks(grid(roundedClears), roundedClears, [0, 1, 2, 3])).toEqual([]);

    // Repro 2: tightly packed zero-bleed/zero-gap custom grid must NEVER produce overlapping keep shapes.
    const tight: PrintSettings = {
      ...DEFAULT_SETTINGS,
      page: "custom",
      pageW: 100,
      pageH: 100,
      card: "custom",
      cardW: 20,
      cardH: 20,
      columns: 3,
      rows: 3,
      bleed: 0,
      gapX: 0,
      gapY: 0,
      offsetX: -7,
      registration: "silhouette",
      scmClearCorners: true,
    };
    const clr2 = cornerClearing(grid(tight), tight)!;
    expect(clr2.keep.length).toBeGreaterThan(1);
    for (let i = 0; i < clr2.keep.length; i++) {
      for (let j = i + 1; j < clr2.keep.length; j++) {
        const a = clr2.keep[i]!;
        const b = clr2.keep[j]!;
        const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
        const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
        expect(ox > 1e-6 && oy > 1e-6).toBe(false);
      }
    }
  });

  it("keeps rotated back labels and feed arrows unrotated and inside printer edges even at 3° rotation", () => {
    for (const s of [on("letter", "standard", { backRotate: 3 }), { ...DEFAULT_SETTINGS, columns: 2, rows: 3, flip: "hand" as const, backRotate: 3 }]) {
      const g = grid(s);
      const project = { v: 1 as const, name: "Rotate test", cards: [{ id: "a", name: "A", count: g.perPage, front: null }], back: { src: "mpc" as const, id: "x".repeat(33), dpi: 1200 }, settings: s };
      const [, back] = sheetPages(project, "duplex", () => null, undefined, "2026-12-15");
      const texts = back!.ops.filter((o): o is Extract<PdfOp, { op: "text" }> => o.op === "text");
      const polys = back!.ops.filter((o): o is Extract<PdfOp, { op: "poly" }> => o.op === "poly");
      expect(texts.length).toBeGreaterThan(0);
      expect(texts.every((t) => t.unrotated === true)).toBe(true);
      expect(polys.every((p) => p.unrotated === true)).toBe(true);
      for (const p of polys) {
        for (const [px, py] of p.points) {
          const xMm = (px * 25.4) / 72;
          const yMm = g.pageH - (py * 25.4) / 72;
          expect(Math.min(xMm, g.pageW - xMm, yMm, g.pageH - yMm)).toBeGreaterThanOrEqual(MARGIN - 0.01);
        }
      }
      // Verify writePdf emits unrotated back chrome AFTER closing the page rotate transform block.
      const pdf = new TextDecoder("latin1").decode(Uint8Array.from(writePdf([back!], new Map()).flatMap((p) => [...(p as Uint8Array)])));
      const rotClose = pdf.indexOf("\nQ\nq ");
      expect(rotClose).toBeGreaterThan(-1);
      expect(pdf.indexOf("Turn the backs 3.00", rotClose)).toBeGreaterThan(rotClose);
    }
  });

  it("shares occupied slot selection across full and partial pages via cutSlotsFor", () => {
    const s = on("letter", "standard");
    const project = { cards: [{ id: "a", name: "A", count: 9, front: null }] };
    expect(cutSlotsFor(s, project)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(cutSlotsFor(s, project, [1])).toEqual([0]);
    expect(cutSlotsFor(s, { cards: [] })).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  it("prints active grid, cut, and back offsets untruncated across front, back, calibration, and narrow-margin sheets", () => {
    const s = { ...on("letter", "standard", { flip: "long" }), offsetX: 0, offsetY: -30.5, cutShiftX: 0.25, cutShiftY: -0.5, backOffsetY: 2 };
    expect(sheetOffsetsWords(s, "front")).toBe("Grid right 0.00 mm, down -30.50 mm, Cut landed right 0.25 mm, down -0.50 mm");
    expect(sheetOffsetsWords(s, "back")).toBe("Turn the backs 0.00°, Backs right 0.00 mm, Backs down 2.00 mm, Grid right 0.00 mm, down -30.50 mm, Cut landed right 0.25 mm, down -0.50 mm");

    const portrait = leadingEdgePortraitPreset({ ...on("letter", "standard", { flip: "long" }), backOffsetY: 2, cutShiftX: 0.5, cutShiftY: -0.25 })!;
    const project = { v: 1 as const, name: "Very Long Deck Name That Would Normally Truncate Everything", cards: [{ id: "a", name: "A", count: 6, front: null }], back: { src: "yama" as const, id: "arcane-filigree-tile" as const }, settings: portrait };
    const [front, back] = sheetPages(project, "duplex", () => null, undefined, "2026-12-17");
    const frontTexts = front!.ops.filter((o): o is Extract<PdfOp, { op: "text" }> => o.op === "text").map((t) => t.text);
    const backTexts = back!.ops.filter((o): o is Extract<PdfOp, { op: "text" }> => o.op === "text").map((t) => t.text);
    expect(frontTexts.some((t) => t.includes(`Grid right 0.00 mm, down ${portrait.offsetY.toFixed(2)} mm`) && t.includes("Cut landed right 0.50 mm, down -0.25 mm"))).toBe(true);
    expect(backTexts.some((t) => t.includes("Backs down 2.00 mm") && t.includes(`Grid right 0.00 mm, down ${portrait.offsetY.toFixed(2)} mm`) && t.includes("Cut landed right 0.50 mm, down -0.25 mm"))).toBe(true);

    // Wide margin preference prevents truncating long multi-offset labels (e.g. Letter landscape 3x2 with 20 mm marks).
    const longArm: PrintSettings = {
      ...DEFAULT_SETTINGS,
      landscape: true,
      columns: 3,
      rows: 2,
      registration: "silhouette",
      registrationInset: 10,
      registrationLength: 20,
      flip: "long",
      backRotate: 1,
      backOffsetX: 0.5,
      backOffsetY: 2,
      offsetX: 1,
      offsetY: -5,
      cutShiftX: 0.5,
      cutShiftY: -0.25,
    };
    const [, longArmBack] = sheetPages(
      { v: 1, name: "Deck", cards: [{ id: "a", name: "A", count: 6, front: null }], back: { src: "mpc", id: "x".repeat(33), dpi: 1200 }, settings: longArm },
      "duplex",
      () => null,
      undefined,
      "2026-12-17",
    );
    const longArmLabel = longArmBack!.ops.filter((o): o is Extract<PdfOp, { op: "text" }> => o.op === "text").map((t) => t.text).join(" ");
    expect(longArmLabel).toContain("-0.25");
    expect(longArmLabel).toContain("1.00°");
    expect(longArmLabel).toContain("-5.00");

    // Ellipsis reservation never chops the end of required offsets on A4 landscape 3x2 (and preserves sheet info on the wider margin).
    const a4Land3x2: PrintSettings = {
      ...DEFAULT_SETTINGS,
      page: "a4",
      pageW: PAGE_SIZES.a4.w,
      pageH: PAGE_SIZES.a4.h,
      landscape: true,
      columns: 3,
      rows: 2,
      registration: "silhouette",
      registrationInset: 10,
      registrationLength: 10,
      flip: "long",
      backRotate: 1,
      backOffsetX: 0.5,
      backOffsetY: 2,
      offsetX: 1,
      offsetY: -5,
      cutShiftX: 0.5,
      cutShiftY: -0.25,
    };
    const [, a4LandBack] = sheetPages(
      { v: 1, name: "Deck", cards: [{ id: "a", name: "A", count: 6, front: null }], back: { src: "mpc", id: "x".repeat(33), dpi: 1200 }, settings: a4Land3x2 },
      "duplex",
      () => null,
      undefined,
      "2026-12-17",
    );
    const a4LandLabel = a4LandBack!.ops.filter((o): o is Extract<PdfOp, { op: "text" }> => o.op === "text").map((t) => t.text).join(" ");
    expect(a4LandLabel).toContain(sheetOffsetsWords(a4Land3x2, "back"));
    expect(a4LandLabel).toContain("sheet 1 of 1");

    // Ordinary A4 moved to top edge shares the deep bottom margin with the feed note without dropping offsets or overlapping.
    const a4DefaultTop = leadingEdgeShift({ ...DEFAULT_SETTINGS, page: "a4", pageW: PAGE_SIZES.a4.w, pageH: PAGE_SIZES.a4.h, flip: "long" }, "top")!;
    expect(a4DefaultTop).not.toBeNull();
    const a4Proj = { v: 1 as const, name: "A4 Deck", cards: [{ id: "a", name: "A", count: 9, front: null }], back: { src: "mpc" as const, id: "x".repeat(33), dpi: 1200 }, settings: a4DefaultTop };
    const [, a4Back] = sheetPages(a4Proj, "duplex", () => null, undefined, "2026-12-17");
    const a4Chrome = sheetChrome(a4Proj, paginate(a4Proj.cards, a4DefaultTop)[0]!, "back", { sheet: 0, total: 1, mode: "duplex", frontPage: 1, made: "2026-12-17" });
    expect(a4Chrome.labelBox).toBeDefined();
    expect(a4Chrome.noteBox).toBeDefined();
    expect(a4Chrome.labelBox!.y + a4Chrome.labelBox!.h).toBeLessThanOrEqual(a4Chrome.noteBox!.y + 1.05);
    const a4BackTexts = a4Back!.ops.filter((o): o is Extract<PdfOp, { op: "text" }> => o.op === "text").map((t) => t.text);
    expect(a4BackTexts.some((t) => t.includes(sheetOffsetsWords(a4DefaultTop, "back")))).toBe(true);

    // Calibration back sheet records both grid and cut offsets alongside back alignment.
    const [, calBack] = calibrationPages(portrait, "2026-12-17");
    const calBackTexts = calBack!.ops.filter((o): o is Extract<PdfOp, { op: "text" }> => o.op === "text").map((t) => t.text).join(" ");
    expect(calBackTexts).toContain(`Grid right 0.00 mm, down ${portrait.offsetY.toFixed(2)} mm`);
    expect(calBackTexts).toContain("Cut landed right 0.50 mm, down -0.25 mm");
  });

  it("prints outer-margin back guides independently of front guides, keeping fronts clean and label-clear", () => {
    const s = on("letter", "standard", { flip: "long", backOuterBleed: 2 });
    expect(s.guides).toBe("none");
    expect(s.marginMarks).toBe(false);
    expect(s.guidesOnBacks).toBe(false);
    expect(s.backMarginGuides).toBe(true);
    const project = { v: 1 as const, name: "Reprint Deck", cards: [{ id: "a", name: "A", count: 5, front: null }], back: { src: "mpc" as const, id: "x".repeat(33), dpi: 1200 }, settings: s };
    const [front, back] = sheetPages(project, "duplex", () => null, undefined, "2026-12-17");
    // Front stays completely guide-free for Silhouette scanning.
    expect(front!.ops.filter((o) => o.op === "line")).toEqual([]);
    // Back carries margin ticks outside the black outer bleed of the 5 occupied slots, and none cross the margin label.
    const backLines = back!.ops.filter((o): o is Extract<PdfOp, { op: "line" }> => o.op === "line");
    expect(backLines.length).toBeGreaterThan(0);
    const g = grid(s);
    const placed = paginate(project.cards, s, g)[0]!;
    const slots = placed.map((pl) => pl.slot);
    const filled = new Set(slots);
    const areas = slots.map((i) => printedArea(g, s, i, "back", s.bleed, filled));
    const chrome = sheetChrome(project, placed, "back", { sheet: 0, total: 1, mode: "duplex", frontPage: 1, made: "2026-12-17" });
    expect(chrome.labelBox).toBeDefined();
    for (const l of backLines) {
      const x0 = Math.min(l.x1, l.x2) * 25.4 / 72;
      const x1 = Math.max(l.x1, l.x2) * 25.4 / 72;
      const y0 = g.pageH - Math.max(l.y1, l.y2) * 25.4 / 72;
      const y1 = g.pageH - Math.min(l.y1, l.y2) * 25.4 / 72;
      for (const area of areas) {
        const hitsInk = x0 < area.x + area.w - 0.05 && x1 > area.x + 0.05 && y0 < area.y + area.h - 0.05 && y1 > area.y + 0.05;
        expect(hitsInk).toBe(false);
      }
      const lb = chrome.labelBox!;
      const hitsLabel = x0 < lb.x + lb.w - 0.1 && x1 > lb.x + 0.1 && y0 < lb.y + lb.h - 0.1 && y1 > lb.y + 0.1;
      expect(hitsLabel).toBe(false);
    }

    // Enabling backMarginGuides on custom Silhouette (corner clearing off, guides none) never adds front lines.
    const customSil: PrintSettings = { ...DEFAULT_SETTINGS, registration: "silhouette", scmClearCorners: false, guides: "none", marginMarks: false, guidesOnBacks: false, backMarginGuides: true };
    expect(guideLines(grid(customSil), customSil, [0, 1, 2, 3, 4, 5], "front")).toEqual([]);
    expect(guideLines(grid(customSil), customSil, [0, 1, 2, 3, 4, 5], "back").length).toBeGreaterThan(0);

    // With guides: "lines" on fronts and guidesOnBacks: false, backMarginGuides draws ONLY outer-margin ticks (never crossing back bleed).
    const linesFront: PrintSettings = { ...DEFAULT_SETTINGS, columns: 2, rows: 2, guides: "lines", marginMarks: false, guidesOnBacks: false, backMarginGuides: true, backOuterBleed: 2 };
    const lg = grid(linesFront);
    const lSlots = [0, 1, 2, 3];
    const lFilled = new Set(lSlots);
    const lAreas = lSlots.map((i) => printedArea(lg, linesFront, i, "back", linesFront.bleed, lFilled));
    const lBackLines = guideLines(lg, linesFront, lSlots, "back");
    expect(lBackLines.length).toBeGreaterThan(0);
    for (const l of lBackLines) {
      const x0 = Math.min(l.x1, l.x2);
      const x1 = Math.max(l.x1, l.x2);
      const y0 = Math.min(l.y1, l.y2);
      const y1 = Math.max(l.y1, l.y2);
      for (const a of lAreas) {
        expect(x0 < a.x + a.w - 0.05 && x1 > a.x + 0.05 && y0 < a.y + a.h - 0.05 && y1 > a.y + 0.05).toBe(false);
      }
    }
  });

  it("shifts layouts cleanly toward the leading edge while protecting backs, borderless SCM, A4 cut borders, and .studio3 files", () => {
    // Widened offset bounds preserve up to ±80 mm.
    expect(cleanSettings({ offsetX: -75, offsetY: 120 })).toMatchObject({ offsetX: -75, offsetY: 80 });

    const start = on("letter", "standard", { flip: "long", backOffsetY: 2, backOuterBleed: 2 });
    const preset = leadingEdgePortraitPreset(start)!;
    expect(preset).not.toBeNull();
    expect(preset.landscape).toBe(false);
    expect(preset.columns).toBe(3);
    expect(preset.rows).toBe(2);
    expect(preset.registration).toBe("silhouette");
    expect(preset.offsetY).toBeLessThan(-25);
    const pg = grid(preset);
    expect(pg.problem).toBeNull();
    expect(pg.backProblem).toBeNull();
    expect(layoutWarnings(pg, preset)).toEqual([]);
    expect(studio3Problem(preset)).toBeNull();
    const m = sheetMargins(pg, preset)!;
    expect(m.top).toBeGreaterThanOrEqual(16);
    expect(m.top).toBeLessThanOrEqual(22);
    expect(m.bottom).toBeGreaterThanOrEqual(80);
    const { pageW, pageH, trims } = sheetTrims(preset);
    expect(cutBorderProblem(pageW, pageH, cutTrims(trims, preset), preset)).toBeNull();
    // Produces valid Sticky and Electrostatic .studio3 files with all 6 shifted cards.
    for (const mat of ["sticky", "electrostatic"] as const) {
      const bytes = cutTemplateStudio3(pageW, pageH, trims, studio3CornerRadius(preset), studio3MarkLength(preset), mat);
      expect(bytes.length).toBeGreaterThan(20_000);
    }
    // Fronts remain guide-free for Cameo 5 scanning while backs carry outer-margin cut guides.
    expect(guideLines(pg, preset, [0, 1, 2, 3, 4, 5], "front")).toEqual([]);
    expect(guideLines(pg, preset, [0, 1, 2, 3, 4, 5], "back").length).toBeGreaterThan(0);

    // Back ink bounds (including outer bleed and flip direction) never clip past the 3.5 mm printable margin.
    const noMarksLong: PrintSettings = { ...DEFAULT_SETTINGS, landscape: false, columns: 3, rows: 2, registration: "none", flip: "long", backOffsetY: -4, backOuterBleed: 2 };
    const shiftedLong = leadingEdgeShift(noMarksLong, "top")!;
    expect(shiftedLong).not.toBeNull();
    const bmLong = sheetMargins(grid(shiftedLong), shiftedLong, undefined, "back")!;
    expect(bmLong.top).toBeGreaterThanOrEqual(3.5);
    expect(bmLong.bottom).toBeGreaterThanOrEqual(3.5);

    for (const flip of ["hand", "short"] as const) {
      const noMarksFlipped: PrintSettings = { ...DEFAULT_SETTINGS, landscape: false, columns: 3, rows: 2, registration: "none", flip, backOffsetY: 4, backOuterBleed: 2 };
      const shiftedFlipped = leadingEdgeShift(noMarksFlipped, "top")!;
      expect(shiftedFlipped).not.toBeNull();
      const bmFlipped = sheetMargins(grid(shiftedFlipped), shiftedFlipped, undefined, "back")!;
      expect(bmFlipped.top).toBeGreaterThanOrEqual(3.5);
      expect(bmFlipped.bottom).toBeGreaterThanOrEqual(3.5);
    }

    // Borderless SCM never returns a shifted invalid SCM template; its portrait preset converts to valid bordered custom Silhouette.
    const borderless = on("letter", "standard", { scmBorderless: true, flip: "long" });
    const borderlessShift = leadingEdgeShift(borderless, "top");
    if (borderlessShift) {
      expect(borderlessShift.registration).toBe("silhouette");
      expect(borderlessShift.scmBorderless).toBe(false);
      expect(layoutWarnings(grid(borderlessShift), borderlessShift)).toEqual([]);
    }
    const borderlessPreset = leadingEdgePortraitPreset(borderless)!;
    expect(borderlessPreset).not.toBeNull();
    expect(borderlessPreset.registration).toBe("silhouette");
    expect(borderlessPreset.scmBorderless).toBe(false);
    expect(studio3Problem(borderlessPreset)).toBeNull();
    expect(layoutWarnings(grid(borderlessPreset), borderlessPreset)).toEqual([]);

    // Perpendicular back clearance is validated against the original layout (never degraded by comparing against offset 0).
    const rotatedExisting: PrintSettings = {
      ...DEFAULT_SETTINGS,
      landscape: false,
      columns: 3,
      rows: 2,
      registration: "none",
      flip: "long",
      offsetY: 40,
      backRotate: 2,
      backOffsetX: 3,
      backOuterBleed: 2,
    };
    const origBackRight = sheetMargins(grid(rotatedExisting), rotatedExisting, undefined, "back")!.right;
    expect(origBackRight).toBeGreaterThanOrEqual(3.5);
    const rotatedShifted = leadingEdgeShift(rotatedExisting, "top");
    if (rotatedShifted) {
      const shiftedBack = sheetMargins(grid(rotatedShifted), rotatedShifted, undefined, "back")!;
      expect(shiftedBack.right).toBeGreaterThanOrEqual(3.5);
      expect(shiftedBack.left).toBeGreaterThanOrEqual(3.5);
      expect(shiftedBack.top).toBeGreaterThanOrEqual(3.5);
      expect(shiftedBack.bottom).toBeGreaterThanOrEqual(3.5);
    }

    // Portrait preset enforces >= 3.5 mm clearance on ALL four front & back edges (rejecting e.g. A4 3x2/2x2 with huge backOffsetX clipping right edge).
    const a4HugeBackX = leadingEdgePortraitPreset({ ...DEFAULT_SETTINGS, page: "a4", pageW: PAGE_SIZES.a4.w, pageH: PAGE_SIZES.a4.h, landscape: true, registration: "none", backOffsetX: 5.5, backOuterBleed: 2 });
    if (a4HugeBackX) {
      const bm = sheetMargins(grid(a4HugeBackX), a4HugeBackX, undefined, "back")!;
      expect(bm.left).toBeGreaterThanOrEqual(3.5);
      expect(bm.right).toBeGreaterThanOrEqual(3.5);
      expect(bm.top).toBeGreaterThanOrEqual(3.5);
      expect(bm.bottom).toBeGreaterThanOrEqual(3.5);
    }

    // Standard A4 SCM skips uncuttable 3x2 (cards outside 10 mm cut border) and picks validated Portrait 2x2.
    const a4Scm = on("a4", "standard", { flip: "long" });
    const a4Preset = leadingEdgePortraitPreset(a4Scm)!;
    expect(a4Preset).not.toBeNull();
    expect(a4Preset.columns).toBe(2);
    expect(a4Preset.rows).toBe(2);
    expect(layoutWarnings(grid(a4Preset), a4Preset)).toEqual([]);
    const a4Trims = sheetTrims(a4Preset);
    expect(cutBorderProblem(a4Trims.pageW, a4Trims.pageH, cutTrims(a4Trims.trims, a4Preset), a4Preset)).toBeNull();
    expect(sheetMargins(grid(a4Preset), a4Preset)!.bottom).toBeGreaterThanOrEqual(95);

    // Landscape 3x2 shifts cleanly to left or right short edge without warnings.
    const land3x2 = { ...start, registration: "silhouette" as const, registrationInset: 10, registrationLength: 8.04, columns: 3, rows: 2 };
    const leftShifted = leadingEdgeShift(land3x2, "left")!;
    const rightShifted = leadingEdgeShift(land3x2, "right")!;
    expect(leftShifted.offsetX).toBeLessThan(-25);
    expect(rightShifted.offsetX).toBeGreaterThan(25);
    expect(layoutWarnings(grid(leftShifted), leftShifted)).toEqual([]);
    expect(layoutWarnings(grid(rightShifted), rightShifted)).toEqual([]);
  });

  it("shifts 2D away from the trailing edge and down clear of top marks, moves front label text toward the leading end, and builds landscape trailing-clear presets", () => {
    const hand8 = on("letter", "standard", { flip: "hand", backOuterBleed: 2 });
    expect(frontFeedEdges(grid(hand8), hand8)).toEqual({ leading: "right", trailing: "left", known: true });
    expect(frontFeedEdges(grid({ ...hand8, flip: "long" }), { ...hand8, flip: "long" }).known).toBe(false);
    expect(frontFeedEdges(grid({ ...DEFAULT_SETTINGS, landscape: false }), DEFAULT_SETTINGS)).toEqual({ leading: "top", trailing: "bottom", known: true });

    // 2D shift on 8-card Letter (4x2, hand flip): moves right (away from left trailing edge) AND down (away from top ■ and ┐ marks).
    const shifted8 = trailingEdgeShift(hand8)!;
    expect(shifted8).not.toBeNull();
    expect(shifted8.registration).toBe("silhouette");
    expect(shifted8.offsetX).toBeGreaterThanOrEqual(1.8);
    expect(shifted8.offsetY).toBeGreaterThanOrEqual(6.5);
    const g8 = grid(shifted8);
    expect(g8.problem).toBeNull();
    expect(g8.backProblem).toBeNull();
    expect(layoutWarnings(g8, shifted8)).toEqual([]);
    expect(studio3Problem(shifted8)).toBeNull();
    expect(feedNote(g8, shifted8, undefined, "front")).not.toBeNull();
    expect(feedNote(g8, shifted8, undefined, "back")).not.toBeNull();
    const fm8 = sheetMargins(g8, shifted8, undefined, "front")!;
    const bm8 = sheetMargins(g8, shifted8, undefined, "back")!;
    expect(fm8.top).toBeGreaterThan(25); // up from 18.7 mm: >3x more clearance below top ■ mark
    for (const k of ["left", "right", "top", "bottom"] as const) {
      expect(fm8[k]).toBeGreaterThanOrEqual(3.5);
      expect(bm8[k]).toBeGreaterThanOrEqual(3.5);
    }

    // Front margin label on hand-flipped landscape sheets sits in the deep top margin AND anchored toward the leading end (well past 38.1 mm / 1.5 in and 35 mm corner zones).
    const proj8 = { v: 1 as const, name: "Berserk Deck", cards: [{ id: "a", name: "A", count: 8, front: null }], back: { src: "mpc" as const, id: "x".repeat(33), dpi: 1200 }, settings: shifted8 };
    const [frontPage8] = sheetPages(proj8, "duplex", () => null, undefined, "2026-12-17");
    const frontTexts8 = frontPage8!.ops.filter((o): o is Extract<PdfOp, { op: "text" }> => o.op === "text");
    const label8 = frontTexts8.find((t) => t.text.includes("Grid right"))!;
    expect(label8).toBeDefined();
    const labelXmm = (label8.x * 25.4) / 72;
    const labelYmm = g8.pageH - (label8.y * 25.4) / 72;
    expect(labelXmm).toBeGreaterThan(TRAILING_EDGE_ZONE_MM + 30); // well outside the trailing 1.5-inch zone & left marks
    expect(labelYmm).toBeLessThan(fm8.top); // placed in the spacious top margin rather than squeezed into bottom

    // Dropping down (`offsetY > 0`) unlocks horizontal shift past the top-right ┐ mark when 1D shift at offsetY = 0 is blocked by un-cleared bleed.
    const blocked1d: PrintSettings = {
      ...customSilhouetteFromScm(hand8),
      columns: 3,
      rows: 2,
      bleed: 1.5,
      scmClearCorners: false,
      registrationLength: 12,
    };
    const onlyRight = leadingEdgeShift(blocked1d, "right")!;
    const rightAndDown = trailingEdgeShift(blocked1d, { awayFrom: "left", down: true })!;
    expect(rightAndDown.offsetY).toBeGreaterThan(4);
    expect(rightAndDown.offsetX).toBeGreaterThan(onlyRight.offsetX + 1.5);
    expect(layoutWarnings(grid(rightAndDown), rightAndDown)).toEqual([]);

    // Skipping the single bottom-left trailing slot (slot index 4 -> 7 cards a sheet) unlocks the full +9.3 mm downward shift into the mark-free bottom-right corner.
    const skipBottomLeft = trailingEdgeShift({ ...hand8, skip: [4] })!;
    expect(skipBottomLeft.offsetY).toBeGreaterThanOrEqual(9.2);
    expect(layoutWarnings(grid(skipBottomLeft), skipBottomLeft)).toEqual([]);

    // Landscape trailing-clear preset keeps landscape + hand flip intact while clearing the entire 38.1 mm (1.5 in) trailing zone.
    const landPreset = trailingClearLandscapePreset(hand8)!;
    expect(landPreset).not.toBeNull();
    expect(landPreset.landscape).toBe(true);
    expect(landPreset.flip).toBe("hand");
    expect(landPreset.columns).toBe(3);
    expect(landPreset.rows).toBe(2);
    expect(landPreset.offsetX).toBeGreaterThan(33);
    expect(landPreset.offsetY).toBeGreaterThan(9);
    expect(studio3Problem(landPreset)).toBeNull();
    expect(layoutWarnings(grid(landPreset), landPreset)).toEqual([]);
    const landFm = sheetMargins(grid(landPreset), landPreset, undefined, "front")!;
    expect(landFm.left).toBeGreaterThanOrEqual(75); // >3 inches clear of trailing edge!

    // Legal paper fits all 8 cards (4x2) in landscape while clearing the 1.5-inch trailing zone.
    const legalPreset = trailingClearLandscapePreset(on("legal", "standard", { flip: "hand" }))!;
    expect(legalPreset).not.toBeNull();
    expect(legalPreset.columns).toBe(4);
    expect(legalPreset.rows).toBe(2);
    expect(sheetMargins(grid(legalPreset), legalPreset)!.left).toBeGreaterThan(80);

    // Preserves both front and back feed notes on BOTH axes (e.g. backOffsetX: -4 idempotently keeps back note).
    const tightBackNote = on("letter", "standard", { flip: "hand", backOffsetX: -4 });
    const shiftedKeepNote = trailingEdgeShift(tightBackNote)!;
    expect(shiftedKeepNote).not.toBeNull();
    expect(feedNote(grid(shiftedKeepNote), shiftedKeepNote, undefined, "front")).not.toBeNull();
    expect(feedNote(grid(shiftedKeepNote), shiftedKeepNote, undefined, "back")).not.toBeNull();
    expect(trailingEdgeShift(shiftedKeepNote)).toEqual(shiftedKeepNote);

    // Exact 0.1 mm search finds narrow feasible windows (e.g. backOffsetX: 7.3 -> [1.6, 1.8] mm) in both 2D and 1D.
    const narrowWindow = on("letter", "standard", { flip: "hand", backOffsetX: 7.3 });
    const found2d = trailingEdgeShift(narrowWindow)!;
    expect(found2d).not.toBeNull();
    expect(found2d.offsetX).toBeCloseTo(1.8, 1);
    expect(found2d.offsetY).toBeGreaterThanOrEqual(6.5);
    const found1d = leadingEdgeShift({ ...customSilhouetteFromScm(narrowWindow), offsetY: 4.5 }, "right")!;
    expect(found1d).not.toBeNull();
    expect(found1d.offsetX).toBeCloseTo(1.8, 1);

    // Evaluates every 0.1 mm Y row so rotated already-shifted sheets never jump upward unnecessarily.
    const alreadyDown: PrintSettings = {
      ...DEFAULT_SETTINGS,
      landscape: true,
      columns: 4,
      rows: 2,
      bleed: 0.625,
      registration: "none",
      feedNotes: false,
      backRotate: 0.3,
      offsetY: 4,
    };
    const rotatedDown = trailingEdgeShift(alreadyDown)!;
    expect(rotatedDown.offsetX).toBeCloseTo(5.2, 1);
    expect(rotatedDown.offsetY).toBeGreaterThanOrEqual(4.5);

    // Preserves user's scmClearCorners, backMarginGuides, and Japanese 1 mm corner radius across SCM conversion; rejects invalid borderless 3x3 conversions.
    const customPrefs = { ...on("letter", "japanese"), scmClearCorners: false, backMarginGuides: false };
    const convertedPrefs = customSilhouetteFromScm(customPrefs);
    expect(convertedPrefs.scmClearCorners).toBe(false);
    expect(convertedPrefs.backMarginGuides).toBe(false);
    expect(cutRadius(convertedPrefs)).toBe(1);
    expect(validCustomSilhouetteFromScm({ ...on("letter", "standard", { scmBorderless: true }), offsetX: 0.1 })).toBeNull();
    expect(validCustomSilhouetteFromScm({ ...hand8, offsetX: 1.5, offsetY: 4 })).not.toBeNull();

    // Square custom pages never produce a bogus landscape short-edge preset.
    expect(trailingClearLandscapePreset({ ...DEFAULT_SETTINGS, page: "custom", pageW: 220, pageH: 220, landscape: true })).toBeNull();

    // Long 200-char project titles on hand-flipped landscape fronts reserve the 38.1 mm trailing zone; small custom sheets stay outside 35 mm cleared corners.
    const longTitle = "X".repeat(200);
    for (const settings of [landPreset, { ...landPreset, registration: "none" as const }]) {
      const [frontLong] = sheetPages(
        { v: 1, name: longTitle, cards: [{ id: "a", name: "A", count: 6, front: null }], back: { src: "mpc", id: "x".repeat(33), dpi: 1200 }, settings },
        "duplex",
        () => null,
        undefined,
        "2026-12-17",
      );
      const longLabel = frontLong!.ops.filter((o): o is Extract<PdfOp, { op: "text" }> => o.op === "text").find((t) => t.text.includes("Grid right"))!;
      expect(longLabel).toBeDefined();
      expect((longLabel.x * 25.4) / 72).toBeGreaterThan(TRAILING_EDGE_ZONE_MM);
    }
    const smallCustom: PrintSettings = {
      ...DEFAULT_SETTINGS,
      page: "custom",
      pageW: 100,
      pageH: 110,
      landscape: true,
      card: "custom",
      cardW: 60,
      cardH: 60,
      columns: 1,
      rows: 1,
      offsetY: 3,
      registration: "silhouette",
      scmClearCorners: true,
      flip: "hand",
    };
    const [smallFront] = sheetPages(
      { v: 1, name: "Small Sheet", cards: [{ id: "a", name: "A", count: 1, front: null }], back: null, settings: smallCustom },
      "fronts",
      () => null,
      undefined,
      "2026-12-17",
    );
    const smallLabel = smallFront!.ops.find((o): o is Extract<PdfOp, { op: "text" }> => o.op === "text");
    if (smallLabel && !smallLabel.up && !smallLabel.down) {
      expect((smallLabel.x * 25.4) / 72).toBeGreaterThanOrEqual(37);
    }

    // IEEE-754 pruning boundary (backOffsetX: 7.51 -> right margin ~3.49 mm at ox = 1.8) is never rejected prematurely.
    const boundaryPrune = on("letter", "standard", { flip: "hand", backOffsetX: 7.51 });
    const pruned2d = trailingEdgeShift(boundaryPrune)!;
    expect(pruned2d).not.toBeNull();
    expect(pruned2d.offsetX).toBeCloseTo(1.8, 1);
    const pruned1d = leadingEdgeShift({ ...customSilhouetteFromScm(boundaryPrune), offsetY: 4.5 }, "right")!;
    expect(pruned1d).not.toBeNull();
    expect(pruned1d.offsetX).toBeCloseTo(1.8, 1);

    // Never abandons existing turn-over feed-note preservation when no note-preserving shift fits.
    const noteBlocked = on("letter", "standard", { flip: "hand", backOffsetX: -4.5, backOffsetY: 13.2 });
    expect(feedNote(grid(noteBlocked), noteBlocked, undefined, "back")).not.toBeNull();
    const resBlocked2d = trailingEdgeShift(noteBlocked);
    if (resBlocked2d) {
      expect(feedNote(grid(resBlocked2d), resBlocked2d, undefined, "back")).not.toBeNull();
    }
    const noteBlocked1d = on("letter", "standard", { flip: "hand", backOffsetX: -4.5 });
    const resBlocked1d = leadingEdgeShift(noteBlocked1d, "right");
    if (resBlocked1d) {
      expect(feedNote(grid(resBlocked1d), resBlocked1d, undefined, "back")).not.toBeNull();
    } else {
      expect(resBlocked1d).toBeNull();
    }

    // Enumerates intermediate negative Y tenths (e.g. offsetY: -2 reaches (-0.2) to unlock ox = 2.8).
    const negStart: PrintSettings = {
      ...DEFAULT_SETTINGS,
      landscape: true,
      columns: 4,
      rows: 2,
      bleed: 0.625,
      gapY: 20,
      offsetY: -2,
      registration: "none",
      flip: "hand",
      backRotate: 1,
      backOffsetY: 1.1,
    };
    const negShifted = trailingEdgeShift(negStart)!;
    expect(negShifted).not.toBeNull();
    expect(negShifted.offsetX).toBeCloseTo(2.8, 1);
    expect(negShifted.offsetY).toBeGreaterThan(-2);
    expect(feedNote(grid(negShifted), negShifted, undefined, "front")).not.toBeNull();
    expect(feedNote(grid(negShifted), negShifted, undefined, "back")).not.toBeNull();

    // Narrow 94 × 95 mm custom landscape sheet never drops the 38.1 mm trailing reservation on front labels.
    const narrowSheet: PrintSettings = {
      ...DEFAULT_SETTINGS,
      page: "custom",
      pageW: 94,
      pageH: 95,
      landscape: true,
      card: "custom",
      cardW: 60,
      cardH: 60,
      columns: 1,
      rows: 1,
      registration: "silhouette",
      scmClearCorners: true,
      flip: "hand",
    };
    const [narrowFront] = sheetPages(
      { v: 1, name: longTitle, cards: [{ id: "a", name: "A", count: 1, front: null }], back: null, settings: narrowSheet },
      "fronts",
      () => null,
      undefined,
      "2026-12-17",
    );
    for (const op of narrowFront!.ops) {
      if (op.op === "text" && op.text.includes("X")) {
        expect((op.x * 25.4) / 72).toBeGreaterThan(TRAILING_EDGE_ZONE_MM);
      }
    }

    // Multi-sheet projects preserve multi-digit PAGE 2N / PAGE 2N-1 turn-over instructions across all generated sheetPages.
    const twentyCards = [{ id: "a", name: "A", count: 20, front: null }];
    const multiSheetSettings: PrintSettings = {
      ...DEFAULT_SETTINGS,
      page: "custom",
      pageW: 163,
      pageH: 270,
      landscape: true,
      columns: 4,
      rows: 1,
      registration: "none",
      flip: "hand",
      backOuterBleed: 0,
      backOffsetX: 1.5,
    };
    const multiShifted2d = trailingEdgeShift(multiSheetSettings, { cards: twentyCards })!;
    expect(multiShifted2d).not.toBeNull();
    expect(multiShifted2d.offsetX).toBeCloseTo(1.0, 1);
    expect(multiShifted2d.offsetY).toBeCloseTo(33.0, 1);
    const multiShifted1d = leadingEdgeShift(multiSheetSettings, "right", { cards: twentyCards })!;
    expect(multiShifted1d).not.toBeNull();
    expect(multiShifted1d.offsetX).toBeCloseTo(1.0, 1);
    for (const candidate of [multiShifted2d, multiShifted1d]) {
      const pages = sheetPages(
        { v: 1, name: "Twenty", cards: twentyCards, back: { src: "mpc", id: "x".repeat(33), dpi: 1200 }, settings: candidate },
        "duplex",
        () => null,
        undefined,
        "2026-12-17",
      );
      expect(pages).toHaveLength(10);
      expect(pages[8]!.ops.some((o) => o.op === "text" && o.text.startsWith("PAGE 10:"))).toBe(true);
      expect(pages[9]!.ops.some((o) => o.op === "text" && o.text.startsWith("PAGE 9:"))).toBe(true);
    }
    // Presets carry the original layout's feed-note guarantees into candidate validation, rejecting presets that would lose existing notes
    // or rotated-back printable margins in O(1) via 2D half-plane polygon clipping and pre-enumeration clearance checks.
    const rotatedUnreachable: PrintSettings = {
      ...DEFAULT_SETTINGS,
      page: "custom",
      pageW: 255,
      pageH: 279.4,
      landscape: true,
      offsetX: -60,
      backOffsetX: -44,
      backRotate: 0.05,
      feedNotes: false,
    };
    const halfStepBoundary: PrintSettings = {
      ...DEFAULT_SETTINGS,
      page: "custom",
      pageW: 163,
      pageH: 242,
      landscape: true,
      flip: "hand",
      backOffsetX: -3.5,
    };
    const t0 = performance.now();
    expect(trailingClearLandscapePreset(multiSheetSettings, undefined, { cards: twentyCards })).toBeNull();
    expect(leadingEdgePortraitPreset(multiSheetSettings, { cards: twentyCards })).toBeNull();
    expect(trailingClearLandscapePreset(rotatedUnreachable)).not.toBeUndefined();
    expect(trailingClearLandscapePreset(halfStepBoundary)).not.toBeUndefined();
    expect(performance.now() - t0).toBeLessThan(200);

    // Presets that repaginate a project onto FEWER sheets (e.g. Letter 4 × 1 = 5 sheets -> 3 × 2 = 4 sheets for 20 cards)
    // select 3 × 2 rather than degrading to 2 × 2, printing all 8 required notes across the 4 sheets.
    const letter4x1: PrintSettings = { ...DEFAULT_SETTINGS, page: "letter", landscape: true, columns: 4, rows: 1, flip: "hand" };
    const landFrom4x1 = trailingClearLandscapePreset(letter4x1, undefined, { cards: twentyCards })!;
    const portFrom4x1 = leadingEdgePortraitPreset(letter4x1, { cards: twentyCards })!;
    expect(landFrom4x1.columns).toBe(3);
    expect(landFrom4x1.rows).toBe(2);
    expect(portFrom4x1.columns).toBe(3);
    expect(portFrom4x1.rows).toBe(2);
    for (const preset of [landFrom4x1, portFrom4x1]) {
      const pages = sheetPages(
        { v: 1, name: "Repaginated", cards: twentyCards, back: { src: "mpc", id: "x".repeat(33), dpi: 1200 }, settings: preset },
        "duplex",
        () => null,
        undefined,
        "2026-12-17",
      );
      expect(pages).toHaveLength(8);
      expect(pages.filter((page) => page.ops.some((o) => o.op === "text" && o.text.startsWith("PAGE "))).length).toBe(8);
    }

    // Intermediate page-number digit widths (e.g. 200 cards = 50 sheets on 161 × 270 mm, where PAGE 100 misses at origin
    // while 2-digit PAGE 10..98 fit) protect all 49 existing notes instead of dropping down to the 4 single-digit sheets.
    const twoHundredCards = [{ id: "a", name: "A", count: 200, front: null }];
    const intermediateSettings: PrintSettings = { ...multiSheetSettings, pageW: 161, pageH: 270 };
    for (const candidate of [
      trailingEdgeShift(intermediateSettings, { cards: twoHundredCards })!,
      leadingEdgeShift(intermediateSettings, "right", { cards: twoHundredCards })!,
    ]) {
      expect(candidate).not.toBeNull();
      const pages = sheetPages(
        { v: 1, name: "TwoHundred", cards: twoHundredCards, back: { src: "mpc", id: "x".repeat(33), dpi: 1200 }, settings: candidate },
        "duplex",
        () => null,
        undefined,
        "2026-12-17",
      );
      expect(pages).toHaveLength(100);
      const totalNotes = pages.filter((page) => page.ops.some((o) => o.op === "text" && o.text.startsWith("PAGE "))).length;
      expect(totalNotes).toBe(49);
    }

    // Existing non-SCM custom Silhouette Japanese layouts retain their 3.2 mm geometry (zero false mark collisions),
    // while SCM conversions preserve 1 mm (Japanese) and 3 mm (standard) via cornerRadius.
    expect(cutRadius(customSilhouetteFromScm(on("letter", "standard")))).toBe(3);
    expect(cutRadius(customSilhouetteFromScm(on("letter", "japanese")))).toBe(1);
    const existingCustomJapanese: PrintSettings = {
      ...DEFAULT_SETTINGS,
      page: "letter",
      pageW: PAGE_SIZES.letter.w,
      pageH: PAGE_SIZES.letter.h,
      landscape: true,
      card: "japanese",
      cardW: CARD_SIZES.japanese.w,
      cardH: CARD_SIZES.japanese.h,
      columns: 4,
      rows: 2,
      bleed: 0.625,
      registration: "silhouette",
      registrationInset: 10,
      registrationLength: 10.08,
      scmClearCorners: true,
      roundCorners: true,
      offsetX: -9.8,
      offsetY: -0.7,
    };
    expect(cutRadius(existingCustomJapanese)).toBeCloseTo(3.2, 5);
    expect(layoutWarnings(grid(existingCustomJapanese), existingCustomJapanese)).toEqual([]);
  });
});
