import { describe, expect, it } from "vitest";
import {
  buildReprint,
  cleanCard,
  cleanProject,
  clearReprints,
  cutSlotsFor,
  DEFAULT_SETTINGS,
  imagesNeeded,
  isPlacedReprint,
  isSheetMarkedReprint,
  isTwoSidedDfc,
  markSheetReprint,
  missingFaces,
  paginate,
  pictureAt,
  reprintCounts,
  reprintProject,
  scmSettings,
  setCardReprint,
  sheetChrome,
  togglePlacedReprint,
  type MpcRef,
  type PrintCard,
  type PrintProject,
} from "./index";

const img = (ch: string): MpcRef => ({ src: "mpc", id: ch.repeat(24), dpi: 1200 });
const BACK = img("b");

function makeCard(id: string, name: string, extra: Partial<PrintCard> = {}): PrintCard {
  return { id, name, count: 1, front: img(id[0] ?? "a"), ...extra };
}

function makeProject(cards: PrintCard[], settings: Partial<PrintProject["settings"]> = {}): PrintProject {
  return {
    v: 1,
    name: "Nadu Deck",
    cards,
    back: BACK,
    settings: { ...DEFAULT_SETTINGS, ...settings },
  };
}

describe("cleanCard / cleanProject reprint fields", () => {
  it("preserves valid reprint counts and DFC parts, and drops invalid or inapplicable ones", () => {
    const single = cleanCard({ id: "c1", name: "Sol Ring", count: 1, front: img("a"), reprint: 2, reprintPart: "front" });
    expect(single?.reprint).toBe(2);
    expect(single?.reprintPart).toBeUndefined(); // not a DFC

    const dfc = cleanCard({ id: "c2", name: "Clearwater Pathway // Murkwater Pathway", backName: "Murkwater Pathway", count: 1, front: img("a"), back: img("c"), reprint: 1, reprintPart: "two_sided" });
    expect(dfc?.reprint).toBe(1);
    expect(dfc?.reprintPart).toBe("two_sided");

    const zero = cleanCard({ id: "c3", name: "Island", count: 4, front: img("d"), reprint: 0, reprintPart: "front" });
    expect(zero?.reprint).toBeUndefined();
    expect(zero?.reprintPart).toBeUndefined();

    const clamped = cleanCard({ id: "c4", name: "Mountain", count: 1, front: img("e"), reprint: 500 });
    expect(clamped?.reprint).toBe(100);

    const badPart = cleanCard({ id: "c5", name: "Delver // Bug", backName: "Bug", count: 1, front: img("f"), reprint: 1, reprintPart: "bogus" });
    expect(badPart?.reprint).toBe(1);
    expect(badPart?.reprintPart).toBeUndefined();

    const cleaned = cleanProject({ name: "Test", cards: [dfc], back: BACK, settings: {} });
    expect(cleaned.cards[0]?.reprint).toBe(1);
    expect(cleaned.cards[0]?.reprintPart).toBe("two_sided");
  });
});

describe("buildReprint and reprint pagination", () => {
  it("packs 10 marked cards from a 40-card project onto 2 fresh sheets with matching cut slots and labels", () => {
    const cards = Array.from({ length: 40 }, (_, i) =>
      makeCard(`c${i}`, `Card ${i + 1}`, {
        count: i === 5 ? 4 : 1,
        reprint: [1, 5, 9, 14, 19, 24, 28, 33, 37].includes(i) ? (i === 5 ? 2 : 1) : undefined,
      }),
    );
    const project = makeProject(cards, scmSettings({ ...DEFAULT_SETTINGS, page: "letter", card: "standard" })); // 4x2 = 8 per sheet
    expect(reprintCounts(project)).toEqual({ lines: 9, copies: 10, slots: 10 });

    const rp = reprintProject(project);
    expect(rp.name).toBe("Nadu Deck (reprint)");
    const pages = paginate(rp.cards, rp.settings);
    expect(pages).toHaveLength(2);
    expect(pages[0]).toHaveLength(8);
    expect(pages[1]).toHaveLength(2);
    // Original project sheets remain untouched (43 copies -> 6 sheets).
    expect(paginate(project.cards, project.settings)).toHaveLength(6);

    // Partial second reprint sheet cuts only slots 0 and 1.
    expect(cutSlotsFor(rp.settings, rp, [1])).toEqual([0, 1]);
    const chrome = sheetChrome(rp, pages[0]!, "front", { sheet: 0, total: pages.length, mode: "fronts", made: "2026-12-17" });
    const labelOp = chrome.label.find((op) => op.op === "text");
    expect(labelOp?.op === "text" && labelOp.text).toContain("Nadu Deck (reprint)");
    expect(labelOp?.op === "text" && labelOp.text).toContain("sheet 1 of 2");
  });

  it("handles Sleeve + two-sided (both) with whole, sleeve-only, and two-sided-only reprints plus dfcOwnSheet", () => {
    const f1 = img("a");
    const b1 = img("x");
    const f2 = img("c");
    const b2 = img("y");
    const f3 = img("d");
    const b3 = img("z");
    const project = makeProject(
      [
        makeCard("reg", "Sol Ring", { reprint: 1 }),
        makeCard("dfc_both", "Clearwater Pathway // Murkwater Pathway", { backName: "Murkwater Pathway", front: f1, back: b1, reprint: 1 }),
        makeCard("dfc_sleeve", "Delver of Secrets // Insectile Aberration", { backName: "Insectile Aberration", front: f2, back: b2, reprint: 1, reprintPart: "front" }),
        makeCard("dfc_two", "Bala Ged Recovery // Bala Ged Sanctuary", { backName: "Bala Ged Sanctuary", front: f3, back: b3, reprint: 1, reprintPart: "two_sided" }),
      ],
      { dfcBacks: "both", dfcOwnSheet: true },
    );

    expect(reprintCounts(project)).toEqual({ lines: 4, copies: 4, slots: 5 });
    const { project: rp, sources } = buildReprint(project);
    expect(rp.settings.dfcBacks).toBe("behind");
    expect(rp.settings.dfcOwnSheet).toBe(true);

    const pages = paginate(rp.cards, rp.settings);
    // Sheet 1 (regular backs): Sol Ring + Clearwater sleeve copy + Delver sleeve copy (3 cards).
    // Sheet 2 (two-sided): Clearwater two-sided + Bala Ged two-sided (2 cards).
    expect(pages).toHaveLength(2);
    expect(pages[0]!.map((pl) => pl.card.name)).toEqual([
      "Sol Ring",
      "Clearwater Pathway // Murkwater Pathway",
      "Delver of Secrets // Insectile Aberration",
    ]);
    for (const pl of pages[0]!) {
      expect(isTwoSidedDfc(pl, rp.settings)).toBe(false);
      expect(pictureAt(rp, pl, "back")).toEqual(BACK);
    }

    expect(pages[1]!.map((pl) => pl.card.name)).toEqual([
      "Clearwater Pathway // Murkwater Pathway",
      "Bala Ged Recovery // Bala Ged Sanctuary",
    ]);
    expect(pages[1]!.every((pl) => isTwoSidedDfc(pl, rp.settings))).toBe(true);
    expect(pictureAt(rp, pages[1]![0]!, "back")).toEqual(b1);
    expect(pictureAt(rp, pages[1]![1]!, "back")).toEqual(b3);

    // Every derived card maps cleanly back to its source card id.
    for (const pl of pages.flat()) {
      expect(project.cards.some((c) => c.id === sources.get(pl.card.id)?.cardId)).toBe(true);
    }

    // Only needed images are fetched (Delver's back face b2 is NOT needed!).
    const needed = imagesNeeded(rp, "duplex");
    expect(needed.some((r) => r.src === "mpc" && r.id === b2.id)).toBe(false);
    expect(needed.some((r) => r.src === "mpc" && r.id === b1.id)).toBe(true);
    expect(needed.some((r) => r.src === "mpc" && r.id === b3.id)).toBe(true);
  });

  it("handles dfcOwnSheet with only two-sided reprints without creating a blank regular sheet", () => {
    const project = makeProject(
      [
        makeCard("reg", "Sol Ring"),
        makeCard("dfc", "Clearwater Pathway // Murkwater Pathway", { backName: "Murkwater Pathway", front: img("a"), back: img("c"), reprint: 1, reprintPart: "two_sided" }),
      ],
      { dfcBacks: "both", dfcOwnSheet: true },
    );
    const rp = reprintProject(project);
    const pages = paginate(rp.cards, rp.settings);
    expect(pages).toHaveLength(1);
    expect(pages[0]).toHaveLength(1);
    expect(isTwoSidedDfc(pages[0]![0]!, rp.settings)).toBe(true);
  });

  it("handles split (beside) mode with front-only, back-only, and both-face reprints", () => {
    const frontImg = img("a");
    const backImg = img("c");
    const project = makeProject(
      [
        makeCard("d1", "Delver of Secrets // Insectile Aberration", { backName: "Insectile Aberration", front: frontImg, back: backImg, reprint: 1, reprintPart: "back" }),
        makeCard("d2", "Fable of the Mirror-Breaker // Reflection of Kiki-Jiki", { backName: "Reflection of Kiki-Jiki", front: img("d"), back: null, reprint: 1, reprintPart: "front" }),
      ],
      { dfcBacks: "beside" },
    );
    const { project: rp, sources } = buildReprint(project);
    const pages = paginate(rp.cards, rp.settings);
    expect(pages).toHaveLength(1);
    expect(pages[0]).toHaveLength(2);
    expect(pages[0]![0]!.card.name).toBe("Insectile Aberration");
    expect(pictureAt(rp, pages[0]![0]!, "front")).toEqual(backImg);
    expect(pictureAt(rp, pages[0]![0]!, "back")).toEqual(BACK);
    expect(sources.get(pages[0]![0]!.card.id)).toEqual({ cardId: "d1", frontIsBack: true });

    expect(pages[0]![1]!.card.name).toBe("Fable of the Mirror-Breaker");
    expect(missingFaces(rp, "duplex")).toEqual([]); // Fable's missing back isn't needed for a front-only reprint!
  });

  it("preserves non-DFC custom backs, skip slots, and sort order", () => {
    const ownBack = img("z");
    const project = makeProject(
      [
        makeCard("b", "Zulaport Cutthroat", { reprint: 1, back: ownBack }),
        makeCard("a", "Arcane Signet", { reprint: 1 }),
      ],
      { sort: "name", skip: [0] },
    );
    const rp = reprintProject(project);
    const pages = paginate(rp.cards, rp.settings);
    expect(pages).toHaveLength(1);
    expect(pages[0]!.map((pl) => [pl.slot, pl.card.name])).toEqual([
      [1, "Arcane Signet"],
      [2, "Zulaport Cutthroat"],
    ]);
    expect(pictureAt(rp, pages[0]![1]!, "back")).toEqual(ownBack);
  });
});

describe("visual slot toggling and whole-sheet marking", () => {
  it("toggles single-copy, multi-copy, and Sleeve + two-sided slots cleanly", () => {
    const sBoth = { dfcBacks: "both" as const };
    const multi = makeCard("m", "Mountain", { count: 3 });
    let c = togglePlacedReprint(multi, { copy: 0, face: "front" }, sBoth);
    expect(c.reprint).toBe(1);
    expect(isPlacedReprint({ card: c, copy: 0, face: "front" }, sBoth)).toBe(true);
    expect(isPlacedReprint({ card: c, copy: 1, face: "front" }, sBoth)).toBe(false);

    c = togglePlacedReprint(c, { copy: 1, face: "front" }, sBoth);
    expect(c.reprint).toBe(2);
    c = togglePlacedReprint(c, { copy: 0, face: "front" }, sBoth);
    expect(c.reprint).toBe(1);
    c = togglePlacedReprint(c, { copy: 0, face: "front" }, sBoth);
    expect(c.reprint).toBeUndefined();

    const dfc = makeCard("d", "Clearwater Pathway // Murkwater Pathway", { backName: "Murkwater Pathway", count: 1 });
    // Click sleeve copy -> front only
    let d = togglePlacedReprint(dfc, { copy: 0, face: "front", sleeveCopy: true }, sBoth);
    expect(d.reprint).toBe(1);
    expect(d.reprintPart).toBe("front");
    expect(isPlacedReprint({ card: d, copy: 0, face: "front", sleeveCopy: true }, sBoth)).toBe(true);
    expect(isPlacedReprint({ card: d, copy: 0, face: "front" }, sBoth)).toBe(false);

    // Click two-sided copy too -> upgrades to both
    d = togglePlacedReprint(d, { copy: 0, face: "front" }, sBoth);
    expect(d.reprint).toBe(1);
    expect(d.reprintPart).toBeUndefined();

    // Unclick sleeve copy -> narrows to two_sided only
    d = togglePlacedReprint(d, { copy: 0, face: "front", sleeveCopy: true }, sBoth);
    expect(d.reprint).toBe(1);
    expect(d.reprintPart).toBe("two_sided");

    // Unclick two-sided copy -> clears completely
    d = togglePlacedReprint(d, { copy: 0, face: "front" }, sBoth);
    expect(d.reprint).toBeUndefined();
    expect(d.reprintPart).toBeUndefined();
  });

  it("marks a whole regular sheet without accidentally marking DFC two-sided copies on a later sheet", () => {
    const project = makeProject(
      [
        makeCard("a", "Sol Ring"),
        makeCard("d", "Clearwater Pathway // Murkwater Pathway", { backName: "Murkwater Pathway", front: img("a"), back: img("c") }),
      ],
      { dfcBacks: "both", dfcOwnSheet: true },
    );
    const pages = paginate(project.cards, project.settings);
    expect(pages).toHaveLength(2);

    // Mark Sheet 1 (regular backs: Sol Ring + Clearwater sleeve copy).
    const marked = markSheetReprint(project.cards, pages[0]!, project.settings);
    expect(marked[0]!.reprint).toBe(1);
    expect(marked[1]!.reprint).toBe(1);
    expect(marked[1]!.reprintPart).toBe("front");
    const nextPages = paginate(marked, project.settings);
    expect(isSheetMarkedReprint(nextPages[0]!, project.settings)).toBe(true);
    expect(isSheetMarkedReprint(nextPages[1]!, project.settings)).toBe(false);

    // Marking Sheet 2 upgrades Clearwater Pathway to both parts.
    const markedBoth = markSheetReprint(marked, nextPages[1]!, project.settings);
    expect(markedBoth[1]!.reprint).toBe(1);
    expect(markedBoth[1]!.reprintPart).toBeUndefined();

    // Clearing removes all marks cleanly.
    const cleared = clearReprints(markedBoth);
    expect(cleared.every((card) => card.reprint === undefined && card.reprintPart === undefined)).toBe(true);
    expect(setCardReprint(markedBoth[0]!, null).reprint).toBeUndefined();
  });
});
