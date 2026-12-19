// Each sheet's settings line (Bryan, 19 Dec 2026: "make sure we're printing all the details and
// stuff that we can about settings onto the sheet"), and the Silhouette Card Maker template only
// offered when it cuts the sheet as Yama's own file would.
import { describe, expect, it } from "vitest";
import { CARD_SIZES, DEFAULT_SETTINGS, PAGE_SIZES, type PrintSettings } from "./types";
import { grid, paginate, registrationMarks, trimOf, frontCell, type Rect } from "./layout";
import { cutTestPages, sheetChrome, sheetPages, sheetSettingsWords } from "./sheet";
import { SCM_CLEAR_ZONE, scmSettings, scmTemplateCuts } from "./silhouette";
import { helveticaWidth } from "./layout";
import type { PdfOp } from "./pdf";

type Text = Extract<PdfOp, { op: "text" }>;

/** Finish 01's settings as printed on 18 Dec 2026, with the cut offset the profile has since. */
const hellsing: PrintSettings = scmSettings({
  ...DEFAULT_SETTINGS,
  page: "letter",
  pageW: PAGE_SIZES.letter.w,
  pageH: PAGE_SIZES.letter.h,
  card: "standard",
  cardW: CARD_SIZES.standard.w,
  cardH: CARD_SIZES.standard.h,
  registration: "scm",
  scmMarks: 3,
  flip: "hand",
  cutMat: "electrostatic",
  backRotate: 0.1,
  backOffsetX: 0.4,
  backOffsetY: -0.4,
  cutShiftX: 0,
  cutShiftY: -0.6,
  dpi: 1200,
});

const about = { profile: "ET-8550 Thin glossy", at: "22:17", build: "b30a40c" };
const project = {
  v: 1 as const,
  name: "Finish 01, Hellsing",
  cards: [{ id: "a", name: "A", count: 8, front: { src: "mpc" as const, id: "x".repeat(33), dpi: 1200 } }],
  back: { src: "mpc" as const, id: "y".repeat(33), dpi: 1200 },
  settings: hellsing,
};
const MM = 25.4 / 72;

/** A text op's box in mm from the page's top left (horizontal or reading up). */
function box(g: ReturnType<typeof grid>, t: Text): Rect {
  const w = helveticaWidth(t.text, t.size);
  const h = t.size * MM;
  const x = t.x * MM;
  const y = g.pageH - t.y * MM;
  return t.up ? { x: x - h, y: y - w, w: h, h: w } : { x, y: y - h, w, h };
}
const overlaps = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

describe("a sheet's settings line", () => {
  it("names every setting, zeros included, on each side", () => {
    const front = sheetSettingsWords(hellsing, "front", about);
    expect(front).toBe(
      "Profile ET-8550 Thin glossy; letter landscape 4x2; SCM letter-standard-v6, 3 marks; bleed 0.625; 1200 dpi; grid R0.00 D0.00; cut electrostatic mat, landed R0.00 D-0.60; at 22:17; Yama b30a40c (mm)",
    );
    const back = sheetSettingsWords(hellsing, "back", about);
    expect(back).toBe(
      "Profile ET-8550 Thin glossy; backs turn 0.10°, R0.40 D-0.40; bleed 0.625, outer 2; turned by hand, other end first; letter landscape 4x2; SCM letter-standard-v6, 3 marks; 1200 dpi; grid R0.00 D0.00; cut electrostatic mat, landed R0.00 D-0.60; at 22:17; Yama b30a40c (mm)",
    );
    // Settings that are no saved profile's say so, and which they changed from.
    expect(sheetSettingsWords(hellsing, "front", { changedFrom: "Bryan Test" })).toMatch(/^Profile Bryan Test, changed \(not saved\); /);
    expect(sheetSettingsWords(hellsing, "front", { profile: null })).toMatch(/^No saved profile; /);
    // The numbers alone, for a short margin: offsets first, the backs' feed too.
    expect(sheetSettingsWords(hellsing, "back", about, true)).toBe(
      "Back 0.10° R0.40 D-0.40; Grid R0.00 D0.00; Cut landed R0.00 D-0.60 ES; bleed 0.625+2; by hand; 1200dpi; Profile ET-8550 Thin glossy; 22:17; b30a40c (mm)",
    );
    expect(sheetSettingsWords({ ...hellsing, registration: "none" }, "front", undefined, true)).toBe("Grid R0.00 D0.00; bleed 0.625; 1200dpi (mm)");
    // Without a profile known (the on-screen preview), the rest still prints.
    expect(sheetSettingsWords({ ...hellsing, registration: "none" }, "front")).toBe("letter landscape 4x2; no marks; bleed 0.625; 1200 dpi; grid R0.00 D0.00 (mm)");
  });

  it("prints whole on both sides of Bryan's sheet, in its own margin, clear of the label, marks, cleared corners and cards", () => {
    const g = grid(hellsing);
    const placed = paginate(project.cards, hellsing)[0]!;
    const marks = registrationMarks(g, hellsing).marks;
    const cards = placed.map((pl) => trimOf(frontCell(g, hellsing, pl.slot), hellsing));
    const corners: Rect[] = [
      { x: 0, y: 0, w: SCM_CLEAR_ZONE, h: SCM_CLEAR_ZONE },
      { x: g.pageW - SCM_CLEAR_ZONE, y: 0, w: SCM_CLEAR_ZONE, h: SCM_CLEAR_ZONE },
      { x: 0, y: g.pageH - SCM_CLEAR_ZONE, w: SCM_CLEAR_ZONE, h: SCM_CLEAR_ZONE },
      { x: g.pageW - SCM_CLEAR_ZONE, y: g.pageH - SCM_CLEAR_ZONE, w: SCM_CLEAR_ZONE, h: SCM_CLEAR_ZONE },
    ];
    for (const side of ["front", "back"] as const) {
      const chrome = sheetChrome(project, placed, side, { sheet: 2, total: 4, mode: "duplex", backPage: 2, frontPage: 1, made: "2026-12-18", about });
      const texts = chrome.label.filter((o): o is Text => o.op === "text");
      expect(texts).toHaveLength(2);
      const settings = texts.find((t) => t.text.startsWith("Profile "));
      expect(settings?.text).toBe(sheetSettingsWords(hellsing, side, about));
      expect(chrome.labelBoxes).toHaveLength(2);
      const [a, b] = texts.map((t) => box(g, t));
      expect(overlaps(a!, b!)).toBe(false);
      for (const t of texts) {
        const r = box(g, t);
        expect(r.x).toBeGreaterThanOrEqual(0);
        expect(r.y).toBeGreaterThanOrEqual(0);
        expect(r.x + r.w).toBeLessThanOrEqual(g.pageW);
        expect(r.y + r.h).toBeLessThanOrEqual(g.pageH);
        expect(cards.some((c) => overlaps(r, c))).toBe(false);
        if (side === "front") {
          expect(marks.some((m) => overlaps(r, m))).toBe(false);
          expect(corners.some((c) => overlaps(r, c))).toBe(false);
        }
        if (chrome.noteBox) expect(overlaps(r, chrome.noteBox)).toBe(false);
      }
    }
  });

  it("goes on every page of the PDF and on the Cut Test Sheet", () => {
    const pages = sheetPages(project, "duplex", () => null, undefined, "2026-12-18", { about });
    expect(pages).toHaveLength(2);
    const said = pages.map((p) => p.ops.filter((o): o is Text => o.op === "text").map((t) => t.text));
    expect(said[0]).toContain(sheetSettingsWords(hellsing, "front", about));
    expect(said[1]).toContain(sheetSettingsWords(hellsing, "back", about));
    // On the Cut Test Sheet, inside the second card, where no scale is.
    const [test] = cutTestPages(hellsing, undefined, "2026-12-18", about);
    const testOps = test!.ops.filter((o): o is Text => o.op === "text");
    const testTexts = testOps.map((t) => t.text);
    expect(testTexts.some((t) => t.startsWith("Cut test sheet, saved cut offset: landed right 0.00 mm, down -0.60 mm"))).toBe(true);
    const g = grid(hellsing);
    const second = trimOf(frontCell(g, hellsing, 1), hellsing);
    const inside = testOps.filter((t) => {
      const r = box(g, t);
      // The scales' single numbers and letters aside.
      return t.text.length > 1 && r.x >= second.x && r.x + r.w <= second.x + second.w && r.y >= second.y && r.y + r.h <= second.y + second.h;
    });
    expect(inside[0]?.text).toBe("SETTINGS");
    expect(inside.slice(1).map((t) => t.text).join(" ")).toBe(sheetSettingsWords(hellsing, "front", about));
    // A single card: under its instructions.
    const [one] = cutTestPages(hellsing, [0], "2026-12-18", about);
    const oneTexts = one!.ops.filter((o): o is Text => o.op === "text").map((t) => t.text);
    expect(oneTexts).toContain("SETTINGS");
    // A4 borderless poker with 4 marks: every margin is the Alpha's bands or the side scales, so the
    // label goes in a card with the settings rather than across a scale.
    const tight = scmSettings({ ...hellsing, page: "a4", pageW: PAGE_SIZES.a4.w, pageH: PAGE_SIZES.a4.h, card: "poker", cardW: CARD_SIZES.poker.w, cardH: CARD_SIZES.poker.h, scmMarks: 4, scmBorderless: true });
    const tg = grid(tight);
    const [tp] = cutTestPages(tight, undefined, "2026-12-19", about);
    const tTexts = tp!.ops.filter((o): o is Text => o.op === "text");
    const cards = Array.from({ length: tg.perPage }, (_, i) => trimOf(frontCell(tg, tight, i), tight));
    const words = tTexts.filter((t) => t.text.length > 1);
    // Every word the sheet prints (the scales' single numbers and letters aside) sits inside a card.
    for (const t of words) {
      const r = box(tg, t);
      expect(cards.some((c) => r.x >= c.x - 0.01 && r.x + r.w <= c.x + c.w + 0.01 && r.y >= c.y - 0.01 && r.y + r.h <= c.y + c.h + 0.01), t.text).toBe(true);
    }
    expect(words.map((t) => t.text).join(" ")).toContain("Cut test sheet, saved cut offset: landed right 0.00 mm, down -0.60 mm");
    expect(words.map((t) => t.text).join(" ")).toContain(sheetSettingsWords(tight, "front", about));
  });
});

describe("Silhouette Card Maker's own template", () => {
  it("is offered only when it cuts the sheet as Yama's file would", () => {
    const plain = { ...hellsing, cutMat: "sticky" as const, cutShiftY: 0 };
    expect(scmTemplateCuts(plain)).toBe(true);
    // Set for the standard mat: the Electrostatic mat needs Yama's file.
    expect(scmTemplateCuts({ ...plain, cutMat: "electrostatic" })).toBe(false);
    // It has no cut offset.
    expect(scmTemplateCuts({ ...plain, cutShiftY: -0.6 })).toBe(false);
    expect(scmTemplateCuts({ ...plain, cutShiftX: 0.25 })).toBe(false);
    // It cuts every slot.
    expect(scmTemplateCuts({ ...plain, skip: [3] })).toBe(false);
    expect(scmTemplateCuts(plain, [0, 1, 2])).toBe(false);
    expect(scmTemplateCuts(plain, [0, 1, 2, 3, 4, 5, 6, 7])).toBe(true);
    // Only Silhouette Card Maker's own marks.
    expect(scmTemplateCuts({ ...plain, registration: "none" })).toBe(false);
    expect(scmTemplateCuts({ ...plain, registration: "silhouette" })).toBe(false);
    // Not its layout.
    expect(scmTemplateCuts({ ...plain, offsetY: 0.65 })).toBe(false);
  });
});
