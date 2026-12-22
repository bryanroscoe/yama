import { describe, expect, it } from "vitest";
import {
  backCell,
  backsTurned,
  calibrationPages,
  cleanSettings,
  DEFAULT_SETTINGS,
  duplexEdge,
  feedGuide,
  feedNote,
  frontCell,
  frontFeedEdges,
  grid,
  HAND_NOTE,
  leadingEdgePortraitPreset,
  noteOps,
  scmSettings,
  sheetPages,
  sheetSettingsWords,
  throughSheet,
  trailingClearLandscapePreset,
  turnedToPortrait,
  type PdfOp,
  type PdfPage,
  type PrintSettings,
} from "./index";

const PT = 72 / 25.4;
const same = (over: Partial<PrintSettings> = {}) => cleanSettings({ ...DEFAULT_SETTINGS, flip: "hand-same", ...over });
const a4 = { page: "a4" as const, pageW: 210, pageH: 297 };
const layouts: [string, PrintSettings][] = [
  ["Letter portrait", same()],
  ["Letter landscape", same({ landscape: true })],
  ["A4 portrait", same(a4)],
  ["A4 landscape", same({ ...a4, landscape: true })],
  ["Letter landscape, Silhouette Card Maker", scmSettings({ ...DEFAULT_SETTINGS, registration: "scm", flip: "hand-same" })],
];

/** A layout point (mm from the top left) on the paper as it feeds: how far across, and how far from the end that goes in first. */
const onPaper = (g: ReturnType<typeof grid>, s: PrintSettings, p: { x: number; y: number }) => (turnedToPortrait(g, s) ? { across: p.y, fed: g.pageW - p.x } : { across: p.x, fed: p.y });

const polys = (ops: PdfOp[]) => ops.flatMap((o) => (o.op === "poly" ? [o] : []));
const words = (page: PdfPage) => page.ops.flatMap((o) => (o.op === "text" ? [o.text] : []));

describe("turned over by hand, same end first", () => {
  it.each(layouts)("lands each back behind its front, both sides measured from one paper edge: %s", (_, s) => {
    const g = grid(s);
    const width = Math.min(g.pageW, g.pageH);
    for (let slot = 0; slot < g.perPage; slot++) {
      const [f, b] = [frontCell(g, s, slot), backCell(g, s, slot)];
      const front = onPaper(g, s, { x: f.x + f.w / 2, y: f.y + f.h / 2 });
      const back = onPaper(g, s, { x: b.x + b.w / 2, y: b.y + b.h / 2 });
      // The sheet turns about the way it feeds: across mirrors, and the distance from the leading end stays.
      expect(back.fed).toBeCloseTo(front.fed, 6);
      expect(back.across).toBeCloseTo(width - front.across, 6);
      expect(throughSheet(g, { x: b.x + b.w / 2, y: b.y + b.h / 2 }).x).toBeCloseTo(f.x + f.w / 2, 6);
    }
  });

  it("prints a landscape sheet on portrait pages, its backs turned half way so cut cards read upright", () => {
    const s = same({ landscape: true });
    const g = grid(s);
    expect([turnedToPortrait(g, s), backsTurned(g)]).toEqual([true, true]);
    expect(calibrationPages(s).map((p) => p.portrait)).toEqual([true, true]);
    expect(backsTurned(grid(same()))).toBe(false);
    expect(duplexEdge(s)).toBeUndefined();
  });

  it.each(layouts)("puts the note at the end that goes in first, its arrows pointing off it: %s", (_, s) => {
    const g = grid(s);
    const { leading } = frontFeedEdges(g, s);
    for (const side of ["front", "back"] as const) {
      const text = `PAGE 2: ${HAND_NOTE}`;
      const note = feedNote(g, s, text, side);
      // Letter 3 × 3's outer back bleed leaves a back no room, as it does other end first.
      if (!note) {
        expect(side).toBe("back");
        continue;
      }
      expect(note.edge).toBe(leading);
      const arrows = polys(noteOps(g, s, text, side));
      expect(arrows).toHaveLength(2);
      for (const { points } of arrows) {
        const fed = points.map(([x, y]) => onPaper(g, s, { x: x! / PT, y: g.pageH - y! / PT }).fed);
        // The third point is the tip: nearest the leading end, and on the paper.
        expect(fed[2]).toBeLessThan(Math.min(fed[0]!, fed[1]!));
        expect(fed[2]).toBeGreaterThanOrEqual(3 - 1e-6);
      }
    }
  });

  it("stays chosen when Silhouette Card Maker's marks are turned on", () => {
    expect(scmSettings(same()).flip).toBe("hand-same");
    expect(scmSettings(cleanSettings({ ...DEFAULT_SETTINGS, flip: "short" })).flip).toBe("hand");
  });

  it("says which end goes in first in the guide and on the sheet", () => {
    const portrait = scmSettings({ ...DEFAULT_SETTINGS, registration: "scm", scmBorderless: true, flip: "hand-same" });
    const g = grid(portrait);
    expect(feedGuide(g, portrait)).toMatchObject({ flipAxis: "long", dotFirst: g.pageW <= g.pageH });
    const s = same({ landscape: true });
    expect(feedGuide(grid(s), s).detail).toContain("drop the top edge straight down");
    expect(sheetSettingsWords(s, "back")).toContain("turned by hand, same end first");
    const tight = calibrationPages(same({ feedNotes: false }))[0]!;
    expect(words(tight).join(" ").replace(/\s+/g, " ")).toContain("same end into the");
  });

  it("keeps the note when the grid shifts clear of the trailing end", () => {
    const land = trailingClearLandscapePreset(same({ landscape: true, registration: "silhouette" }))!;
    const port = leadingEdgePortraitPreset(same({ registration: "silhouette" }))!;
    expect([land.flip, port.flip]).toEqual(["hand-same", "hand-same"]);
    for (const s of [land, port]) {
      const project = { v: 1 as const, name: "Test", cards: [{ id: "a", name: "A", count: 4, front: null }], back: { src: "mpc" as const, id: "x".repeat(33), dpi: 1200 }, settings: s };
      const pages = sheetPages(project, "duplex", () => null);
      expect(words(pages[0]!)).toContain(`PAGE 2: ${HAND_NOTE}`);
      expect(words(pages[1]!)).toContain(`PAGE 1: ${HAND_NOTE}`);
    }
  });
});
