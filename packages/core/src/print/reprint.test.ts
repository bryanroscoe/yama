import { describe, expect, it } from "vitest";
import {
  backFaceBeside,
  buildReprint,
  cardReprintState,
  cleanCard,
  cleanProject,
  clearReprints,
  cutSlotsFor,
  DEFAULT_SETTINGS,
  imagesNeeded,
  isPairedSplitBack,
  isPlacedReprint,
  isSheetMarkedReprint,
  isTwoSidedDfc,
  markSheetReprint,
  missingFaces,
  nameAt,
  paginate,
  pictureAt,
  placedKey,
  printListText,
  reprintCounts,
  reprintProject,
  scmSettings,
  setCardCount,
  setCardReprintPart,
  setCardReprints,
  sheetChrome,
  stepCardReprint,
  toggleCardReprint,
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
  it("preserves canonical slot keys, sorts and deduplicates them, and drops invalid or mismatched keys", () => {
    const single = cleanCard({
      id: "c1",
      name: "Sol Ring",
      count: 4,
      front: img("a"),
      reprints: ["3", "0", "3", "0:front", "-1", "100", "01", "bogus"],
    });
    expect(single?.reprints).toEqual(["0", "3"]);

    const dfc = cleanCard({
      id: "c2",
      name: "Clearwater Pathway // Murkwater Pathway",
      backName: "Murkwater Pathway",
      count: 2,
      front: img("a"),
      back: img("c"),
      reprints: ["1:two_sided", "0:front", "0", "0:bogus", "1:two_sided", "2:back", "99:back", "100:front"],
    });
    expect(dfc?.reprints).toEqual(["0:front", "1:two_sided"]);

    const empty = cleanCard({ id: "c3", name: "Island", count: 4, front: img("d"), reprints: ["bad", "0:front", "4"] });
    expect(empty?.reprints).toBeUndefined();

    const cleaned = cleanProject({ name: "Test", cards: [dfc], back: BACK, settings: {} });
    expect(cleaned.cards[0]?.reprints).toEqual(["0:front", "1:two_sided"]);
  });
});

describe("buildReprint and reprint pagination", () => {
  it("packs 10 marked cards from a 40-card project onto 2 fresh sheets with matching cut slots and labels", () => {
    const cards = Array.from({ length: 40 }, (_, i) =>
      makeCard(`c${i}`, `Card ${i + 1}`, {
        count: i === 5 ? 4 : 1,
        reprints: [1, 5, 9, 14, 19, 24, 28, 33, 37].includes(i) ? (i === 5 ? ["0", "3"] : ["0"]) : undefined,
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

  it("reprints the deck's copy, the deck box's or both (pair) as that many two-sided cards", () => {
    const pathway = makeCard("dfc", "Clearwater Pathway // Murkwater Pathway", { backName: "Murkwater Pathway", back: img("m"), count: 2 });
    const settings = { dfcBacks: "pair", dfcOwnSheet: true } as const;
    let c = toggleCardReprint(pathway, true, "pair");
    expect(c.reprints).toEqual(["0:front", "0:two_sided"]);
    c = setCardReprintPart(c, "two_sided", "pair");
    expect(c.reprints).toEqual(["0:two_sided"]);
    expect(stepCardReprint(c, 1, "pair").reprints).toEqual(["0:two_sided", "1:two_sided"]);

    // On the sheet each of the four cards is marked by itself.
    const placed = paginate([pathway], { ...DEFAULT_SETTINGS, ...settings })[0]!;
    expect(placed).toHaveLength(4);
    c = togglePlacedReprint(pathway, placed[3]!, settings);
    expect(c.reprints).toEqual(["1:two_sided"]);
    expect(paginate([c], { ...DEFAULT_SETTINGS, ...settings })[0]!.map((pl) => isPlacedReprint(pl, settings))).toEqual([false, false, false, true]);
    const [all] = markSheetReprint([pathway], placed, settings);

    // Three of them: one line of three, each with its back face behind it.
    const three = togglePlacedReprint(all!, placed[0]!, settings);
    const { project, sources } = buildReprint(makeProject([three], settings));
    expect(project.settings.dfcBacks).toBe("behind");
    expect(project.cards.map((x) => [x.id, x.count, x.backName])).toEqual([["dfc", 3, "Murkwater Pathway"]]);
    expect(sources.get("dfc")).toEqual({ cardId: "dfc" });
    const slots = paginate(project.cards, project.settings).flat();
    expect(slots.map((pl) => pictureAt(project, pl, "back"))).toEqual([img("m"), img("m"), img("m")]);
  });

  it("keeps every card when a pair's reprints are more than one line holds", () => {
    const many = makeCard("dfc", "Clearwater Pathway // Murkwater Pathway", { backName: "Murkwater Pathway", back: img("m"), count: 100 });
    const settings = { dfcBacks: "pair" } as const;
    const [marked] = markSheetReprint([many], paginate([many], { ...DEFAULT_SETTINGS, ...settings }).flat(), settings);
    const { project, sources } = buildReprint(makeProject([marked!], settings));
    expect(project.cards.map((x) => x.count)).toEqual([100, 100]);
    expect(new Set(project.cards.map((x) => x.id)).size).toBe(2);
    expect([...sources.values()]).toEqual([{ cardId: "dfc" }, { cardId: "dfc" }]);
  });

  it("handles Sleeve + two-sided (both) with whole, sleeve-only, two-sided-only, and asymmetric multi-copy reprints on one shared sheet", () => {
    const f1 = img("a");
    const b1 = img("x");
    const f2 = img("c");
    const b2 = img("y");
    const f3 = img("d");
    const b3 = img("z");
    const project = makeProject(
      [
        makeCard("reg", "Sol Ring", { reprints: ["0"] }),
        makeCard("dfc_both", "Clearwater Pathway // Murkwater Pathway", {
          backName: "Murkwater Pathway",
          front: f1,
          back: b1,
          reprints: ["0:front", "0:two_sided"],
        }),
        makeCard("dfc_sleeve", "Delver of Secrets // Insectile Aberration", {
          backName: "Insectile Aberration",
          front: f2,
          back: b2,
          reprints: ["0:front"],
        }),
        makeCard("dfc_mixed", "Bala Ged Recovery // Bala Ged Sanctuary", {
          backName: "Bala Ged Sanctuary",
          count: 2,
          front: f3,
          back: b3,
          reprints: ["0:front", "1:two_sided"], // 1 sleeve + 1 two-sided (2 slots, NOT 4!)
        }),
      ],
      { dfcBacks: "both", dfcOwnSheet: true },
    );

    expect(cardReprintState(project.cards[3]!, "both")).toEqual({
      checked: true,
      slots: 2,
      copies: 2,
      firstCount: 1,
      secondCount: 1,
      part: "mixed",
    });
    expect(reprintCounts(project)).toEqual({ lines: 4, copies: 5, slots: 6 });
    const { project: rp, sources } = buildReprint(project);
    expect(rp.settings.dfcBacks).toBe("behind");
    expect(rp.settings.dfcOwnSheet).toBe(false);

    const pages = paginate(rp.cards, rp.settings);
    // The project keeps double-faced cards on their own sheets; its reprints share one, each with its own back.
    expect(pages).toHaveLength(1);
    expect(pages[0]!.map((pl) => [pl.card.name, isTwoSidedDfc(pl, rp.settings), pictureAt(rp, pl, "back")])).toEqual([
      ["Sol Ring", false, BACK],
      ["Clearwater Pathway // Murkwater Pathway", false, BACK],
      ["Clearwater Pathway // Murkwater Pathway", true, b1],
      ["Delver of Secrets // Insectile Aberration", false, BACK],
      ["Bala Ged Recovery // Bala Ged Sanctuary", false, BACK],
      ["Bala Ged Recovery // Bala Ged Sanctuary", true, b3],
    ]);
    expect(project.settings.dfcOwnSheet).toBe(true);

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

  it("prints a lone two-sided reprint on one sheet", () => {
    const project = makeProject(
      [
        makeCard("reg", "Sol Ring"),
        makeCard("dfc", "Clearwater Pathway // Murkwater Pathway", {
          backName: "Murkwater Pathway",
          front: img("a"),
          back: img("c"),
          reprints: ["0:two_sided"],
        }),
      ],
      { dfcBacks: "both", dfcOwnSheet: true },
    );
    const rp = reprintProject(project);
    const pages = paginate(rp.cards, rp.settings);
    expect(pages).toHaveLength(1);
    expect(pages[0]).toHaveLength(1);
    expect(isTwoSidedDfc(pages[0]![0]!, rp.settings)).toBe(true);
  });

  it("preserves split-face provenance for single-face beside reprints (pairSplitBacks, missingFaces)", () => {
    const frontImg = img("a");
    const backImg = img("c");
    const project = makeProject(
      [
        makeCard("reg", "Sol Ring", { reprints: ["0"] }),
        makeCard("d1", "Delver of Secrets // Insectile Aberration", {
          backName: "Insectile Aberration",
          front: frontImg,
          back: backImg,
          reprints: ["0:back"],
        }),
        makeCard("d2", "Fable of the Mirror-Breaker // Reflection of Kiki-Jiki", {
          backName: "Reflection of Kiki-Jiki",
          front: img("d"),
          back: null,
          reprints: ["0:front"],
        }),
      ],
      { dfcBacks: "beside", dfcOwnSheet: true },
    );
    const { project: rp, sources } = buildReprint(project);
    const pages = paginate(rp.cards, rp.settings);
    expect(pages).toHaveLength(1);
    expect(pages[0]).toHaveLength(3);

    const backOnlySlot = pages[0]![1]!;
    const frontOnlySlot = pages[0]![2]!;
    expect(backFaceBeside(backOnlySlot.card, rp.settings)).toBe(true);
    expect(backOnlySlot.face).toBe("back");
    expect(nameAt(rp, backOnlySlot, "front")).toBe("Insectile Aberration");
    expect(pictureAt(rp, backOnlySlot, "front")).toEqual(backImg);
    // Unpaired backs get the common card back; paired split backs get the opposite face (frontImg)!
    expect(pictureAt(rp, backOnlySlot, "back")).toEqual(BACK);
    const pairBackOnly = new Set([placedKey(backOnlySlot)]);
    expect(isPairedSplitBack(rp, backOnlySlot, pairBackOnly)).toBe(true);
    expect(pictureAt(rp, backOnlySlot, "back", { pairSplitBacks: pairBackOnly })).toEqual(frontImg);
    expect(nameAt(rp, backOnlySlot, "back", { pairSplitBacks: pairBackOnly })).toBe("Delver of Secrets");
    expect(sources.get(backOnlySlot.card.id)).toEqual({ cardId: "d1" });

    // Unpaired front-only reprint of Fable doesn't require its missing back face; pairing DOES flag it!
    expect(missingFaces(rp, "duplex")).toEqual([]);
    const pairFrontOnly = new Set([placedKey(frontOnlySlot)]);
    expect(missingFaces(rp, "backs", undefined, { pairSplitBacks: pairFrontOnly })).toEqual(["Reflection of Kiki-Jiki"]);

    // Text list export respects besideFace so back-only exports the back face's name and image (not the front).
    const listOut = printListText(rp, { images: true });
    expect(listOut).toContain(`1 Insectile Aberration [mpc:${backImg.id}]`);
    expect(listOut).not.toContain(`[mpc-back:${backImg.id}]`);
    expect(listOut).toContain(`1 Fable of the Mirror-Breaker [mpc:${img("d").id}]`);
  });

  it("keeps unmatched split-face copies separate and reconciles marks when reducing project quantity", () => {
    const frontImg = img("a");
    const backImg = img("c");
    const dfc = makeCard("pw", "Clearwater Pathway // Murkwater Pathway", {
      backName: "Murkwater Pathway",
      count: 2,
      front: frontImg,
      back: backImg,
      reprints: ["0:front", "1:back"], // asymmetric across two copies!
    });
    const rp = reprintProject(makeProject([dfc], { dfcBacks: "beside" }));
    expect(rp.cards).toHaveLength(2);
    expect(rp.cards.map((c) => [c.count, c.besideFace])).toEqual([
      [1, "front"],
      [1, "back"],
    ]);

    // Reducing count from 2 -> 1 remaps copy 1's back mark onto copy 0 so visual sheet marking stays exact.
    const reduced = setCardCount({ ...dfc, reprints: ["1:back"] }, 1, "beside");
    expect(reduced.count).toBe(1);
    expect(reduced.reprints).toEqual(["0:back"]);
    const pages = paginate([reduced], { ...DEFAULT_SETTINGS, dfcBacks: "beside" });
    const whole = markSheetReprint([reduced], pages[0]!, { dfcBacks: "beside" });
    expect(whole[0]!.reprints).toEqual(["0:front", "0:back"]);
    expect(reprintCounts(makeProject(whole, { dfcBacks: "beside" }))).toEqual({ lines: 1, copies: 1, slots: 2 });
  });

  it("preserves non-DFC custom backs, skip slots, and sort order", () => {
    const ownBack = img("z");
    const project = makeProject(
      [
        makeCard("b", "Zulaport Cutthroat", { reprints: ["0"], back: ownBack }),
        makeCard("a", "Arcane Signet", { reprints: ["0"] }),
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

describe("exact multi-copy slot toggling and whole-sheet marking", () => {
  it("toggles copy 9 on Sheet 2 independently without touching Sheet 1 copies 0..8, and unions both sheets cleanly", () => {
    const project = makeProject([makeCard("m", "Island", { count: 10 })]); // 9 on sheet 1 (0..8), 1 on sheet 2 (9)
    const pages = paginate(project.cards, project.settings);
    expect(pages).toHaveLength(2);
    expect(pages[0]).toHaveLength(9);
    expect(pages[1]).toHaveLength(1);

    // Click copy 9 on Sheet 2 -> marks ONLY copy 9!
    let c = togglePlacedReprint(project.cards[0]!, pages[1]![0]!, project.settings);
    expect(c.reprints).toEqual(["9"]);
    expect(isPlacedReprint({ ...pages[0]![0]!, card: c }, project.settings)).toBe(false);
    expect(isPlacedReprint({ ...pages[1]![0]!, card: c }, project.settings)).toBe(true);

    // Clicking copy 9 a second time unmarks it back to empty (NOT 2 copies!).
    c = togglePlacedReprint(c, pages[1]![0]!, project.settings);
    expect(c.reprints).toBeUndefined();

    // Mark whole Sheet 1 (9 copies) then Mark whole Sheet 2 (10th copy) -> all 10 copies marked!
    const afterSheet1 = markSheetReprint(project.cards, pages[0]!, project.settings);
    expect(afterSheet1[0]!.reprints).toHaveLength(9);
    const pagesAfter1 = paginate(afterSheet1, project.settings);
    expect(isSheetMarkedReprint(pagesAfter1[0]!, project.settings)).toBe(true);
    expect(isSheetMarkedReprint(pagesAfter1[1]!, project.settings)).toBe(false);

    const afterBothSheets = markSheetReprint(afterSheet1, pagesAfter1[1]!, project.settings);
    expect(afterBothSheets[0]!.reprints).toHaveLength(10);
    expect(reprintProject({ ...project, cards: afterBothSheets }).cards[0]!.count).toBe(10);
  });

  it("toggles DFC sleeve and two-sided slots independently across copies without multiplying into 4 slots", () => {
    const sBoth = { dfcBacks: "both" as const };
    const dfc = makeCard("d", "Clearwater Pathway // Murkwater Pathway", { backName: "Murkwater Pathway", count: 2 });

    // Select copy 0 sleeve + copy 1 two-sided -> exactly 2 slots (1 sleeve + 1 two-sided).
    let d = togglePlacedReprint(dfc, { copy: 0, face: "front", sleeveCopy: true }, sBoth);
    d = togglePlacedReprint(d, { copy: 1, face: "front" }, sBoth);
    expect(d.reprints).toEqual(["0:front", "1:two_sided"]);
    expect(reprintCounts(makeProject([d], sBoth))).toEqual({ lines: 1, copies: 2, slots: 2 });

    // Unclick copy 0 sleeve -> leaves only copy 1 two-sided.
    d = togglePlacedReprint(d, { copy: 0, face: "front", sleeveCopy: true }, sBoth);
    expect(d.reprints).toEqual(["1:two_sided"]);

    // Unclick copy 1 two-sided -> cleared completely.
    d = togglePlacedReprint(d, { copy: 1, face: "front" }, sBoth);
    expect(d.reprints).toBeUndefined();
  });

  it("supports list-level check, copy stepping, DFC part switching, whole-sheet marking, and clear", () => {
    const sBoth = { dfcBacks: "both" as const };
    let c = makeCard("d", "Clearwater Pathway // Murkwater Pathway", { backName: "Murkwater Pathway", count: 3 });

    // Checking from list marks copy 0 both parts.
    c = toggleCardReprint(c, true, "both");
    expect(c.reprints).toEqual(["0:front", "0:two_sided"]);

    // Switching to Sleeve narrows to copy 0 front only; stepping +1 adds copy 1 front only.
    c = setCardReprintPart(c, "front", "both");
    expect(c.reprints).toEqual(["0:front"]);
    c = stepCardReprint(c, 1, "both");
    expect(c.reprints).toEqual(["0:front", "1:front"]);
    c = stepCardReprint(c, -1, "both");
    expect(c.reprints).toEqual(["0:front"]);

    // Mark whole Sheet 1 (regular backs) never marks Sheet 2 (two-sided).
    const project = makeProject(
      [
        makeCard("a", "Sol Ring"),
        makeCard("d", "Clearwater Pathway // Murkwater Pathway", { backName: "Murkwater Pathway", front: img("a"), back: img("c") }),
      ],
      { dfcBacks: "both", dfcOwnSheet: true },
    );
    const pages = paginate(project.cards, project.settings);
    const marked = markSheetReprint(project.cards, pages[0]!, project.settings);
    expect(marked[0]!.reprints).toEqual(["0"]);
    expect(marked[1]!.reprints).toEqual(["0:front"]);
    const nextPages = paginate(marked, project.settings);
    expect(isSheetMarkedReprint(nextPages[0]!, project.settings)).toBe(true);
    expect(isSheetMarkedReprint(nextPages[1]!, project.settings)).toBe(false);

    const markedBoth = markSheetReprint(marked, nextPages[1]!, project.settings);
    expect(markedBoth[1]!.reprints).toEqual(["0:front", "0:two_sided"]);

    const cleared = clearReprints(markedBoth);
    expect(cleared.every((card) => card.reprints === undefined)).toBe(true);
    expect(setCardReprints(markedBoth[0]!, []).reprints).toBeUndefined();
    expect(sBoth.dfcBacks).toBe("both");
  });
});
