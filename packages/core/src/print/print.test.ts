import { describe, expect, it } from "vitest";
import { mpcOrder, mpcXml, type MpcImage } from "../plan/mpc";
import {
  calibrationPages,
  backCell,
  bleedMm,
  cardsFromMpcXml,
  cellOf,
  cleanProject,
  cleanSettings,
  crc32,
  cutTemplateSvg,
  DEFAULT_SETTINGS,
  detectBleedPx,
  formatPageRange,
  frontCell,
  frontFaceName,
  grid,
  guideLines,
  imagesNeeded,
  isTwoSidedDfc,
  jpegInfo,
  layoutWarnings,
  missingFaces,
  nameAt,
  newProject,
  paginate,
  parseMpcXml,
  pdfString,
  parsePrintList,
  pictureAt,
  placedKey,
  printedArea,
  printListText,
  registrationMarks,
  sheetPages,
  sorted,
  trimOf,
  writePdf,
  zipStore,
  type PrintCard,
  type PrintProject,
  type PrintSettings,
} from "./index";

const settings = (over: Partial<PrintSettings> = {}): PrintSettings => ({ ...DEFAULT_SETTINGS, ...over });
const card = (name: string, count = 1, over: Partial<PrintCard> = {}): PrintCard => ({ id: name.replace(/\W/g, "") || "x", name, count, front: { src: "mpc", id: `${"a".repeat(20)}${name.length}` }, ...over });
const join = (parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
const latin = (b: Uint8Array) => Array.from(b, (c) => String.fromCharCode(c)).join("");

/** A JPEG's header up to its frame: enough for `jpegInfo`. */
function jpegHeader(width: number, height: number, components = 3, marker = 0xc0, adobe = false): Uint8Array {
  const app14 = adobe ? [0xff, 0xee, 0x00, 0x0e, 0x41, 0x64, 0x6f, 0x62, 0x65, 0, 100, 0, 0, 0, 0, 0] : [];
  const sof = [0xff, marker, 0x00, 8 + 3 * components, 8, height >> 8, height & 255, width >> 8, width & 255, components, ...Array(3 * components).fill(1)];
  return new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x4a, 0x46, ...app14, ...sof, 0xff, 0xd9]);
}

describe("the grid", () => {
  it("fits nine Magic cards with 1 mm bleed on Letter and A4, centred", () => {
    for (const page of ["letter", "a4"] as const) {
      const s = settings({ page, pageW: page === "a4" ? 210 : 215.9, pageH: page === "a4" ? 297 : 279.4 });
      const g = grid(s);
      expect([g.cols, g.rows, g.problem]).toEqual([3, 3, null]);
      const first = frontCell(g, s, 0);
      const last = frontCell(g, s, 8);
      expect(first.x).toBeCloseTo(g.pageW - (last.x + last.w), 6);
      expect(first.y).toBeCloseTo(g.pageH - (last.y + last.h), 6);
    }
  });

  it("turns landscape and says when a set grid doesn't fit", () => {
    const g = grid(settings({ landscape: true }));
    expect([g.pageW, g.pageH, g.cols, g.rows]).toEqual([279.4, 215.9, 4, 2]);
    expect(grid(settings({ columns: 4, rows: 3 })).problem).toMatch(/more than the page/);
    expect(grid(settings({ skip: [0, 1, 2, 3, 4, 5, 6, 7, 8] })).problem).toMatch(/empty/);
  });

  it("puts each back behind its front: columns mirrored on a portrait page's long edge, rows on its short edge", () => {
    const s = settings({ offsetX: 2, offsetY: 1 });
    const g = grid(s);
    expect(g.mirrorColumns).toBe(true);
    const f = frontCell(g, s, 0);
    const b = backCell(g, s, 0);
    expect(b.x).toBeCloseTo(g.pageW - f.x - f.w, 6);
    expect(b.y).toBeCloseTo(f.y, 6);
    const short = settings({ flip: "short" });
    const gs = grid(short);
    expect(gs.mirrorColumns).toBe(false);
    expect(backCell(gs, short, 0).y).toBeCloseTo(gs.pageH - frontCell(gs, short, 0).y - gs.cellH, 6);
    // A landscape page turned on its long edge flips top to bottom.
    expect(grid(settings({ landscape: true })).mirrorColumns).toBe(false);
    // The back offset moves the backs alone.
    const moved = settings({ backOffsetX: 1.5, backOffsetY: -0.5 });
    expect(backCell(grid(moved), moved, 3).x - backCell(g, settings(), 3).x).toBeCloseTo(1.5, 6);
    expect(frontCell(grid(moved), moved, 3)).toEqual(frontCell(g, settings(), 3));
  });

  it("says when moving the grid or the backs takes cards off the page", () => {
    expect(grid(settings({ offsetX: 30 })).problem).toMatch(/run off the page/);
    expect(grid(settings({ offsetX: 4 })).problem).toBeNull();
    expect(grid(settings({ backOffsetY: -10 })).problem).toBeNull();
    expect(grid(settings({ backOffsetY: -10 })).backProblem).toMatch(/backs run off/);
    // Brand-new projects default to two two-sided cards ("pair") on their own sheets;
    // legacy saved settings omitting dfcBacks or dfcOwnSheet keep the historical ("behind", false) fallback.
    expect(newProject("Fresh").settings).toMatchObject({ dfcBacks: "pair", dfcOwnSheet: true });
    expect(cleanProject({ settings: { page: "a4" } }).settings).toMatchObject({ dfcBacks: "behind", dfcOwnSheet: false });
    expect(cleanProject({}).settings).toMatchObject({ dfcBacks: "behind", dfcOwnSheet: false });
    expect(cleanProject({ settings: { dfcBacks: "beside" } }).settings).toMatchObject({ dfcBacks: "beside", dfcOwnSheet: false });
    expect(cleanProject({ settings: { dfcBacks: "behind" } }).settings).toMatchObject({ dfcBacks: "behind", dfcOwnSheet: false });
    expect(cleanProject({ settings: { dfcBacks: "both" } }).settings).toMatchObject({ dfcBacks: "both", dfcOwnSheet: false });
    expect(cleanProject({ settings: { dfcBacks: "pair" } }).settings).toMatchObject({ dfcBacks: "pair", dfcOwnSheet: false });
    expect(cleanProject({ settings: { dfcBacks: "both", dfcOwnSheet: true } }).settings).toMatchObject({ dfcBacks: "both", dfcOwnSheet: true });
    // A profile's id (32 letters and digits) survives, so the print log names the profile used.
    expect(cleanProject({ settings: { profileId: "0123456789abcdef0123456789abcdef" } }).settings.profileId).toBe("0123456789abcdef0123456789abcdef");
  });

  it("pages the copies in print order past the empty slots", () => {
    const s = settings({ skip: [4], sort: "name" });
    const pages = paginate([card("Zap", 3), card("Ant", 7)], s);
    expect(pages.map((p) => p.length)).toEqual([8, 2]);
    expect(pages[0]!.map((p) => p.slot)).toEqual([0, 1, 2, 3, 5, 6, 7, 8]);
    expect(pages[0]![0]!.card.name).toBe("Ant");
    expect(pages[1]!.map((p) => [p.card.name, p.copy])).toEqual([["Zap", 1], ["Zap", 2]]);
  });

  it("sorts by type, colour and mana value", () => {
    const cs = [card("Forest", 1, { type: "Basic Land — Forest", colors: "" }), card("Bear", 1, { type: "Creature — Bear", colors: "G", mv: 2 }), card("Bolt", 1, { type: "Instant", colors: "R", mv: 1 })];
    expect(sorted(cs, "type").map((c) => c.name)).toEqual(["Bear", "Bolt", "Forest"]);
    expect(sorted(cs, "color").map((c) => c.name)).toEqual(["Bolt", "Bear", "Forest"]);
    expect(sorted(cs, "mv").map((c) => c.name)).toEqual(["Forest", "Bolt", "Bear"]);
    expect(sorted(cs, "added")).toBe(cs);
  });
});

describe("sheet slots", () => {
  // The same cases as server/src/print/tests.rs, which works out a sheet's slots for the MCP.
  it("counts a sheet's slots and where double-faced backs go as the server does", () => {
    const slots = (o: Record<string, unknown>) => {
      const s = cleanSettings(o);
      const g = grid(s);
      return [g.cols, g.rows, g.perPage - s.skip.filter((i) => i < g.perPage).length, s.dfcBacks, s.dfcOwnSheet];
    };
    expect(slots({})).toEqual([3, 3, 9, "behind", false]);
    expect(slots({ page: "a4", bleed: 1.5, skip: [4, 4, 40] })).toEqual([3, 3, 8, "behind", false]);
    expect(slots({ page: "letter", landscape: true, bleed: 0, dfcBacks: "beside" })).toEqual([4, 2, 8, "beside", false]);
    expect(slots({ page: "letter", landscape: true, bleed: 0, dfcBacks: "both" })).toEqual([4, 2, 8, "both", false]);
    expect(slots({ page: "letter", landscape: true, bleed: 0, dfcBacks: "both", dfcOwnSheet: true })).toEqual([4, 2, 8, "both", true]);
    expect(slots({ page: "letter", landscape: true, bleed: 0, dfcBacks: "pair", dfcOwnSheet: true })).toEqual([4, 2, 8, "pair", true]);
    expect(slots({ columns: 2, rows: 5, dfcBacks: "behind", dfcOwnSheet: true })).toEqual([2, 5, 10, "behind", true]);
    expect(slots({ page: "custom", pageW: 100, pageH: 100, dfcBacks: "nonsense" })).toEqual([1, 1, 1, "behind", false]);
  });
});

describe("cut guides", () => {
  const inside = (x: number, y: number, r: { x: number; y: number; w: number; h: number }) => x > r.x + 1e-6 && x < r.x + r.w - 1e-6 && y > r.y + 1e-6 && y < r.y + r.h - 1e-6;
  for (const guides of ["corners", "lines"] as const) {
    for (const over of [{}, { bleed: 0 }, { gapX: 3, gapY: 3 }, { bleed: 3, columns: 3, rows: 2 }]) {
      it(`never runs over a card (${guides}, ${JSON.stringify(over)})`, () => {
        const s = settings({ guides, ...over });
        const g = grid(s);
        const slots = Array.from({ length: g.perPage }, (_, i) => i);
        const faces = slots.map((i) => trimOf(frontCell(g, s, i), s));
        const lines = guideLines(g, s, slots, "front");
        expect(lines.length).toBeGreaterThan(0);
        for (const l of lines) {
          for (let k = 0; k <= 20; k++) {
            const x = l.x1 + ((l.x2 - l.x1) * k) / 20;
            const y = l.y1 + ((l.y2 - l.y1) * k) / 20;
            expect(faces.some((f) => inside(x, y, f))).toBe(false);
          }
        }
      });
    }
  }

  it("keeps a line's width off the cards and off the registration marks, even with no bleed or gap", () => {
    for (const over of [{ bleed: 0, guides: "lines" as const }, { guides: "lines" as const, registration: "silhouette" as const, landscape: true, columns: 3, rows: 2, registrationInset: 5, skip: [0] }, { registration: "silhouette" as const, landscape: true, columns: 3, rows: 2, registrationInset: 5, skip: [0] }]) {
      const s = settings({ guideWidth: 2, ...over });
      const g = grid(s);
      const slots = Array.from({ length: g.perPage }, (_, i) => i).filter((i) => !s.skip.includes(i));
      const half = (2 * 25.4) / 72 / 2;
      const keep = [...slots.map((i) => trimOf(frontCell(g, s, i), s)), ...registrationMarks(g, s).clear];
      for (const l of guideLines(g, s, slots, "front")) {
        const box = { x: Math.min(l.x1, l.x2) - (l.x1 === l.x2 ? half : 0), y: Math.min(l.y1, l.y2) - (l.y1 === l.y2 ? half : 0), x2: Math.max(l.x1, l.x2) + (l.x1 === l.x2 ? half : 0), y2: Math.max(l.y1, l.y2) + (l.y1 === l.y2 ? half : 0) };
        for (const r of keep) {
          const hits = box.x < r.x + r.w - 0.01 && box.x2 > r.x + 0.01 && box.y < r.y + r.h - 0.01 && box.y2 > r.y + 0.01;
          expect(hits, `${JSON.stringify(l)} over ${JSON.stringify(r)} (${JSON.stringify(over)})`).toBe(false);
        }
      }
    }
  });

  it("leaves the backs bare unless asked", () => {
    const s = settings();
    expect(guideLines(grid(s), s, [0, 1], "back")).toEqual([]);
    expect(guideLines(grid(settings({ guidesOnBacks: true })), settings({ guidesOnBacks: true }), [0, 1], "back").length).toBeGreaterThan(0);
  });

  it("draws Silhouette marks, warns when a card covers one or leaves the cut border, and keeps marks out of cut SVG", () => {
    const s = settings({ registration: "silhouette" });
    expect(layoutWarnings(grid(s), s)[0]).toMatch(/registration mark/);
    expect(layoutWarnings(grid(s), s).some((w) => /cut border/.test(w))).toBe(true);
    const roomy = settings({ registration: "silhouette", landscape: true, columns: 3, rows: 2, registrationInset: 5 });
    expect(layoutWarnings(grid(roomy), roomy)).toEqual([]);
    const svg = cutTemplateSvg(grid(roomy), roomy, [0, 1]);
    // Cut outlines only — no registration marks (Studio would cut out marks embedded in a cut file).
    expect(svg.match(/<rect /g)?.length).toBe(2);
    expect(svg).toContain('width="279.4mm"');
    expect(svg).toContain('rx="3.2"');
    // Cut offset shifts the SVG cut lines by (-cutShiftX, -cutShiftY).
    const shifted = cutTemplateSvg(grid(roomy), { ...roomy, cutShiftX: 1, cutShiftY: -0.5 }, [0]);
    const [, x0, y0] = /<rect x="([^"]+)" y="([^"]+)"/.exec(svg)!;
    const [, x1, y1] = /<rect x="([^"]+)" y="([^"]+)"/.exec(shifted)!;
    expect(Number(x1) - Number(x0)).toBeCloseTo(-1, 3);
    expect(Number(y1) - Number(y0)).toBeCloseTo(0.5, 3);
  });
});

describe("bleed", () => {
  it("finds MPC Autofill's 3 mm and none on a Scryfall picture", () => {
    expect(detectBleedPx(816, 1110, 63, 88)).toBeCloseTo(37.56, 1);
    expect(bleedMm(2176, 2960, 63, 88)).toBeCloseTo(3.18, 1);
    expect(detectBleedPx(745, 1040, 63, 88)).toBe(0);
    expect(detectBleedPx(488, 680, 63, 88)).toBe(0);
  });
});

describe("JPEG headers", () => {
  it("reads a baseline and a progressive frame, and refuses what a PDF can't hold", () => {
    expect(jpegInfo(jpegHeader(2176, 2960))).toEqual({ width: 2176, height: 2960, components: 3, adobeInverted: false });
    expect(jpegInfo(jpegHeader(10, 20, 1, 0xc2))?.components).toBe(1);
    expect(jpegInfo(jpegHeader(10, 20, 4, 0xc0, true))?.adobeInverted).toBe(true);
    expect(jpegInfo(jpegHeader(10, 20, 3, 0xc3))).toBeNull();
    expect(jpegInfo(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBeNull();
  });
});

describe("the PDF", () => {
  const p = (() => {
    const proj = newProject("Ink & Paper");
    proj.cards = [card("Sol Ring", 2), card("Delver of Secrets", 1, { backName: "Insectile Aberration", back: { src: "mpc", id: "b".repeat(25) } })];
    proj.back = { src: "mpc", id: "c".repeat(25) };
    // These print a double-faced card's back face behind it inline; "beside" and "both" are tested below.
    proj.settings = { ...proj.settings, dfcBacks: "behind", dfcOwnSheet: false };
    return proj;
  })();

  it("prints a double-faced card's back face beside its front, the card back behind both", () => {
    const beside = { ...p, settings: { ...p.settings, dfcBacks: "beside" as const } };
    const placed = paginate(beside.cards, beside.settings).flat();
    expect(placed.map((pl) => [pl.card.name, pl.face])).toEqual([["Sol Ring", "front"], ["Sol Ring", "front"], ["Delver of Secrets", "front"], ["Delver of Secrets", "back"]]);
    expect(imagesNeeded(beside, "fronts").some((r) => r.src === "mpc" && r.id === "b".repeat(25))).toBe(true);
    const fronts = sheetPages(beside, "duplex", (ref) => ({ key: JSON.stringify(ref), extent: { l: 0, t: 0, r: 0, b: 0 } }));
    const images = (i: number) => fronts[i]!.ops.flatMap((o) => (o.op === "image" ? [JSON.parse(o.image).id[0]] : []));
    expect(images(0).filter((k) => k === "b")).toHaveLength(1);
    expect(images(1)).toEqual(["c", "c", "c", "c"]);
    expect(missingFaces({ ...beside, cards: [card("Delver", 1, { backName: "Insectile Aberration" })] }, "fronts")).toEqual(["Insectile Aberration"]);
  });

  it("supports one-time opposite-face back pairing for already-printed split DFC sheets without shifting slots", () => {
    const pathway = card("Clearwater Pathway // Murkwater Pathway", 1, {
      id: "pw1",
      front: { src: "mpc", id: "f".repeat(25) },
      backName: "Murkwater Pathway",
      back: { src: "mpc", id: "m".repeat(25) },
    });
    const proj: PrintProject = {
      ...p,
      cards: [card("Gitaxian Probe", 1, { id: "gp1", front: { src: "mpc", id: "g".repeat(25) } }), pathway],
      settings: { ...p.settings, dfcBacks: "beside" },
    };
    const placed = paginate(proj.cards, proj.settings).flat();
    expect(placed.map((pl) => [pl.slot, pl.card.id, pl.face])).toEqual([
      [0, "gp1", "front"],
      [1, "pw1", "front"],
      [2, "pw1", "back"],
    ]);
    expect(frontFaceName(pathway)).toBe("Clearwater Pathway");
    expect(frontFaceName(card("Fire // Ice", 1))).toBe("Fire // Ice");

    // Pairing all split slots puts Murkwater behind Clearwater and Clearwater behind Murkwater, keeping card back on regular slots.
    const allPaired = { pairSplitBacks: true as const };
    expect(placed.map((pl) => pictureAt(proj, pl, "back", allPaired)?.src === "mpc" && (pictureAt(proj, pl, "back", allPaired) as { id: string }).id[0])).toEqual(["c", "m", "f"]);
    expect(placed.map((pl) => nameAt(proj, pl, "back", allPaired))).toEqual(["Gitaxian Probe", "Murkwater Pathway", "Clearwater Pathway"]);
    expect(imagesNeeded(proj, "backs", undefined, allPaired).map((r) => (r as { id: string }).id[0])).toEqual(["c", "m", "f"]);
    const backsAll = sheetPages(proj, "backs", (ref) => ({ key: (ref as { id: string }).id[0]!, extent: { l: 0, t: 0, r: 0, b: 0 } }), undefined, undefined, allPaired);
    expect(backsAll[0]!.ops.flatMap((o) => (o.op === "image" ? [o.image] : []))).toEqual(["c", "m", "f"]);

    // Pairing only the front slot puts Murkwater behind Clearwater while leaving the split Murkwater slot with the card back.
    const frontOnly = { pairSplitBacks: new Set([placedKey(placed[1]!)]) };
    expect(placed.map((pl) => (pictureAt(proj, pl, "back", frontOnly) as { id: string }).id[0])).toEqual(["c", "m", "c"]);
    const backsOne = sheetPages(proj, "backs", (ref) => ({ key: (ref as { id: string }).id[0]!, extent: { l: 0, t: 0, r: 0, b: 0 } }), undefined, undefined, frontOnly);
    expect(backsOne[0]!.ops.flatMap((o) => (o.op === "image" ? [o.image] : []))).toEqual(["c", "m", "c"]);

    // Missing opposite-face images are caught only for paired slots.
    const missingBack = { ...proj, cards: [{ ...pathway, back: null }] };
    expect(missingFaces(missingBack, "backs", undefined, allPaired)).toEqual(["Murkwater Pathway"]);
    expect(missingFaces(missingBack, "backs", undefined, { pairSplitBacks: new Set([placedKey(placed[2]!)]) })).toEqual([]);
    const missingFront = { ...proj, cards: [{ ...pathway, front: null }] };
    expect(missingFaces(missingFront, "backs", undefined, allPaired)).toEqual(["Clearwater Pathway"]);

    // Landscape long-edge duplex turns paired opposite backs 180° just like regular backs.
    const turnedProj: PrintProject = { ...proj, settings: { ...proj.settings, landscape: true, flip: "long" } };
    const turnedBacks = sheetPages(turnedProj, "backs", (ref) => ({ key: (ref as { id: string }).id[0]!, extent: { l: 1, t: 2, r: 3, b: 4 } }), undefined, undefined, allPaired);
    expect(turnedBacks[0]!.ops.filter((o) => o.op === "image").every((o) => o.op === "image" && o.turn)).toBe(true);
  });

  it("prints Sleeve + two-sided (dfcBacks: both) and moves double-faced cards to their own sheets (dfcOwnSheet)", () => {
    const pathway = card("Clearwater Pathway // Murkwater Pathway", 1, {
      id: "pw1",
      front: { src: "mpc", id: "f".repeat(25) },
      backName: "Murkwater Pathway",
      back: { src: "mpc", id: "m".repeat(25) },
    });
    const ring = card("Sol Ring", 2, { id: "sr1", front: { src: "mpc", id: "s".repeat(25) } });

    // `both` without dfcOwnSheet: sleeve copy (normal card back) + two-sided copy (back face) stay inline in print order.
    const bothInline: PrintProject = { ...p, cards: [ring, pathway], settings: { ...p.settings, dfcBacks: "both", dfcOwnSheet: false } };
    const inlinePages = paginate(bothInline.cards, bothInline.settings);
    expect(inlinePages).toHaveLength(1);
    expect(inlinePages[0]!.map((pl) => [pl.card.id, !!pl.sleeveCopy, isTwoSidedDfc(pl, bothInline.settings)])).toEqual([
      ["sr1", false, false],
      ["sr1", false, false],
      ["pw1", true, false],
      ["pw1", false, true],
    ]);
    // Unique placedKey distinguishes sleeve copy from two-sided copy.
    expect(new Set(inlinePages[0]!.map(placedKey)).size).toBe(4);
    expect(inlinePages[0]!.map((pl) => (pictureAt(bothInline, pl, "back") as { id: string }).id[0])).toEqual(["c", "c", "c", "m"]);
    expect(inlinePages[0]!.map((pl) => nameAt(bothInline, pl, "back"))).toEqual(["Sol Ring", "Sol Ring", "Clearwater Pathway // Murkwater Pathway", "Murkwater Pathway"]);

    // `both` WITH dfcOwnSheet: Sheet 1 gets single-faced + sleeve copy (all uniform regular backs); Sheet 2 gets two-sided copy alone.
    const bothOwn: PrintProject = { ...bothInline, settings: { ...bothInline.settings, dfcOwnSheet: true } };
    const bothOwnPages = paginate(bothOwn.cards, bothOwn.settings);
    expect(bothOwnPages).toHaveLength(2);
    expect(bothOwnPages[0]!.map((pl) => [pl.card.id, !!pl.sleeveCopy])).toEqual([
      ["sr1", false],
      ["sr1", false],
      ["pw1", true],
    ]);
    expect(bothOwnPages[0]!.every((pl) => (pictureAt(bothOwn, pl, "back") as { id: string }).id[0] === "c")).toBe(true);
    expect(bothOwnPages[1]!.map((pl) => [pl.card.id, isTwoSidedDfc(pl, bothOwn.settings)])).toEqual([["pw1", true]]);
    expect((pictureAt(bothOwn, bothOwnPages[1]![0]!, "back") as { id: string }).id[0]).toBe("m");
    // Missing DFC back face blocks Sheet 2 backs, not Sheet 1 regular backs.
    const missingBackBoth: PrintProject = { ...bothOwn, cards: [ring, { ...pathway, back: null }] };
    expect(missingFaces(missingBackBoth, "backs", [0])).toEqual([]);
    expect(missingFaces(missingBackBoth, "backs", [1])).toEqual(["Murkwater Pathway"]);
    // Dedicated two-sided sheet label carries "(two-sided)".
    const renderedOwn = sheetPages(bothOwn, "duplex", (ref) => ({ key: (ref as { id: string }).id[0]!, extent: { l: 0, t: 0, r: 0, b: 0 } }), undefined, "2026-12-17");
    const sheet2FrontLabel = renderedOwn[2]!.ops.find((o) => o.op === "text" && o.text.includes("sheet 2 of 2"));
    const sheet2BackLabel = renderedOwn[3]!.ops.find((o) => o.op === "text" && o.text.includes("sheet 2 of 2"));
    expect(sheet2FrontLabel && sheet2FrontLabel.op === "text" && sheet2FrontLabel.text).toContain("fronts (two-sided)");
    expect(sheet2BackLabel && sheet2BackLabel.op === "text" && sheet2BackLabel.text).toContain("backs (two-sided)");

    // `pair`: each copy is two of the same two-sided card, side by side, each with its own key.
    const pairInline: PrintProject = { ...bothInline, settings: { ...bothInline.settings, dfcBacks: "pair" } };
    const pairPlaced = paginate(pairInline.cards, pairInline.settings)[0]!;
    expect(pairPlaced.map((pl) => (pictureAt(pairInline, pl, "back") as { id: string }).id[0])).toEqual(["c", "c", "m", "m"]);
    expect(pairPlaced.map((pl) => isTwoSidedDfc(pl, pairInline.settings))).toEqual([false, false, true, true]);
    expect(new Set(pairPlaced.map(placedKey)).size).toBe(4);
    // On their own sheet, the regular sheet has none of them.
    const pairOwn: PrintProject = { ...pairInline, settings: { ...pairInline.settings, dfcOwnSheet: true } };
    expect(paginate(pairOwn.cards, pairOwn.settings).map((pg) => pg.map((pl) => pl.card.id))).toEqual([[ring.id, ring.id], ["pw1", "pw1"]]);
    expect(missingFaces({ ...pairOwn, cards: [ring, { ...pathway, back: null }] }, "backs")).toEqual(["Murkwater Pathway"]);

    // `behind` WITH dfcOwnSheet: single-faced on Sheet 1, two-sided DFCs on Sheet 2.
    const behindOwnPages = paginate([ring, pathway], { ...p.settings, dfcBacks: "behind", dfcOwnSheet: true });
    expect(behindOwnPages.map((pg) => pg.map((pl) => pl.card.id))).toEqual([["sr1", "sr1"], ["pw1"]]);

    // Edge cases: DFC-only project with `behind` + dfcOwnSheet produces no empty Sheet 1; exact full regular sheet produces no blank sheet between.
    expect(paginate([pathway], { ...p.settings, dfcBacks: "behind", dfcOwnSheet: true })).toHaveLength(1);
    expect(paginate([card("Sol Ring", 9), pathway], { ...p.settings, dfcBacks: "behind", dfcOwnSheet: true })).toHaveLength(2);
    expect(paginate([ring], { ...p.settings, dfcBacks: "behind", dfcOwnSheet: true })).toHaveLength(1);

    // Compact page range formatting helper.
    expect(formatPageRange([0, 1, 2, 4, 6, 7])).toBe("1-3, 5, 7-8");
    expect(formatPageRange([8])).toBe("9");
  });

  it("turns the backs half way round when the printer mirrors rows", () => {
    const flat = { ...p, settings: { ...p.settings, landscape: true } };
    const pages = sheetPages(flat, "duplex", (ref) => ({ key: JSON.stringify(ref), extent: { l: 1, t: 2, r: 3, b: 4 } }));
    expect(pages[0]!.ops.some((o) => o.op === "image" && o.turn)).toBe(false);
    expect(pages[1]!.ops.every((o) => o.op !== "image" || o.turn)).toBe(true);
    const upright = sheetPages(p, "duplex", (ref) => ({ key: JSON.stringify(ref), extent: { l: 1, t: 2, r: 3, b: 4 } }));
    expect(upright[1]!.ops.some((o) => o.op === "image" && o.turn)).toBe(false);
  });

  it("writes a file whose cross-reference table points at every object", () => {
    const keys = imagesNeeded(p, "duplex");
    expect(keys.length).toBe(4);
    const img = jpegHeader(100, 140);
    const images = new Map(keys.map((k, i) => [`k${i}`, { ...jpegInfo(img)!, length: img.length, data: img }] as const));
    const byRef = new Map(keys.map((k, i) => [JSON.stringify(k), `k${i}`]));
    const pages = sheetPages(p, "duplex", (ref) => ({ key: byRef.get(JSON.stringify(ref))!, extent: { l: 3, t: 3, r: 3, b: 3 } }));
    expect(pages.length).toBe(2);
    expect(pages[0]!.ops.filter((o) => o.op === "image").length).toBe(3);
    expect(pages[1]!.ops.filter((o) => o.op === "image").length).toBe(3);
    const bytes = join(writePdf(pages, images, { title: "Ink & Paper" }) as Uint8Array[]);
    const text = latin(bytes);
    expect(text.startsWith("%PDF-1.7\n")).toBe(true);
    const xref = Number(/startxref\n(\d+)\n%%EOF\n$/.exec(text)![1]);
    expect(text.slice(xref, xref + 4)).toBe("xref");
    const entries = [...text.slice(xref).matchAll(/^(\d{10}) 00000 n $/gm)].map((m) => Number(m[1]));
    expect(entries.length).toBe(4 + 4 + 2 * 2);
    entries.forEach((off, i) => expect(text.slice(off).startsWith(`${i + 1} 0 obj\n`)).toBe(true));
    expect(text).toContain("/Filter /DCTDecode");
    expect(text).toContain("re W n");
    expect(text).toContain("/Title <FEFF0049006E006B");
    // Each page says which sheet and side it is, small in the margin.
    expect(text).toContain("(Ink & Paper, sheet 1 of 1, fronts, 3 \\327 3) Tj");
    expect(text).toContain("(Ink & Paper, sheet 1 of 1, backs, 3 \\327 3) Tj");
    expect(text).toContain("/BaseFont /Helvetica");
  });

  it("clips each card to its bleed and leaves out a face with no picture", () => {
    const one = newProject();
    one.cards = [card("Sol Ring", 1, { bleed: 0 }), card("Island", 1, { front: null })];
    one.settings = settings({ bleed: 2 });
    expect(missingFaces(one, "fronts")).toEqual(["Island"]);
    const [page] = sheetPages(one, "fronts", (ref) => ({ key: ref.src, extent: { l: 3, t: 3, r: 3, b: 3 } }));
    const images = page!.ops.filter((o) => o.op === "image");
    expect(images.length).toBe(1);
    const im = images[0]!;
    if (im.op !== "image") throw new Error();
    // No bleed on this card: the clip is the card itself, the picture reaches 3 mm past it.
    expect(im.clip!.w).toBeCloseTo((63 * 72) / 25.4, 3);
    expect(im.w).toBeCloseTo((69 * 72) / 25.4, 3);
  });

  it("writes any name as Helvetica can show it", () => {
    expect(pdfString("Jötun (Grunt) \\ ✓")).toBe("(J\\366tun \\(Grunt\\) \\\\ ?)");
  });

  it("refuses a page that draws an image it wasn't given", () => {
    expect(() => writePdf([{ width: 10, height: 10, ops: [{ op: "image", image: "nope", x: 0, y: 0, w: 1, h: 1 }] }], new Map())).toThrow(/No image/);
  });

  it("makes a two-page calibration sheet", () => {
    const pages = calibrationPages(settings());
    expect(pages.length).toBe(2);
    // The front has the 50 mm ruler (its line and 11 ticks) and the note saying how to turn it.
    expect(pages[0]!.ops.some((o) => o.op === "text" && o.text.startsWith("PAGE 2: "))).toBe(true);
    expect(pages[0]!.ops.filter((o) => o.op === "line" && Math.abs(o.x2 - o.x1 - (50 * 72) / 25.4) < 1e-6)).toHaveLength(1);
  });

  it("asks for pictures only on the sheets being printed", () => {
    const two = newProject();
    two.cards = [card("Island", 9), card("Mountain", 1, { front: null })];
    expect(missingFaces(two, "fronts")).toEqual(["Mountain"]);
    expect(missingFaces(two, "fronts", [0])).toEqual([]);
    expect(missingFaces(two, "fronts", [1])).toEqual(["Mountain"]);
  });

  it("asks only for the backs a print shows", () => {
    expect(imagesNeeded(p, "fronts").length).toBe(2);
    expect(missingFaces({ ...p, cards: [card("Delver", 1, { backName: "Insectile Aberration" })] }, "duplex")).toEqual(["Insectile Aberration"]);
  });
});

describe("lists", () => {
  it("reads the common list shapes and skips what isn't printed", () => {
    const text = [
      "Commander",
      "1 Atraxa, Praetors' Voice",
      "",
      "Deck (99)",
      "1x Sol Ring (C19) 221 *F*",
      "Island x4",
      "2 Delver of Secrets // Insectile Aberration",
      "3 Lightning Bolt [mpc:1O6s0C_XyLXsrGQEhg04kSPnWhjqMMBCE]",
      "// Considering",
      "1 Black Lotus",
      "Sideboard:",
      "1 Abrade",
    ].join("\n");
    expect(parsePrintList(text)).toEqual([
      { count: 1, name: "Atraxa, Praetors' Voice" },
      { count: 1, name: "Sol Ring", set: "c19", number: "221" },
      { count: 4, name: "Island" },
      { count: 2, name: "Delver of Secrets // Insectile Aberration" },
      { count: 3, name: "Lightning Bolt", mpc: "1O6s0C_XyLXsrGQEhg04kSPnWhjqMMBCE" },
      { count: 1, name: "Abrade" },
    ]);
  });

  it("writes the project back as a list that reads the same", () => {
    const cards = [card("Sol Ring", 2, { front: { src: "scryfall", id: "6ad8011d-3471-4369-9d68-b264cc027487", set: "c19", number: "221" } }), card("Bolt", 1, { front: { src: "mpc", id: "1O6s0C_XyLXsrGQEhg04kSPnWhjqMMBCE" } })];
    const text = printListText({ cards }, { images: true });
    expect(text).toBe("2 Sol Ring (C19) 221\n1 Bolt [mpc:1O6s0C_XyLXsrGQEhg04kSPnWhjqMMBCE]");
    expect(parsePrintList(text)).toEqual([
      { count: 2, name: "Sol Ring", set: "c19", number: "221" },
      { count: 1, name: "Bolt", mpc: "1O6s0C_XyLXsrGQEhg04kSPnWhjqMMBCE" },
    ]);
  });

  it("reads MPC Autofill's order.xml back into card lines", () => {
    const img = (id: string): MpcImage => ({ id, name: "x.png", source: "s", dpi: 1200, size: null, ext: "png" });
    const ids: Record<string, string> = { "Sol Ring": "S".repeat(25), "Delver of Secrets": "D".repeat(25), "Insectile Aberration": "I".repeat(25) };
    const built = mpcOrder(
      [{ card: "Sol Ring", back: null }, { card: "Sol Ring", back: null }, { card: "Delver of Secrets", back: "Insectile Aberration" }],
      (c) => img(ids[c]!),
      { stock: "(S30) Standard Smooth", foil: false, cardback: img("B".repeat(25)), name: "x" },
    );
    const order = parseMpcXml(mpcXml(built.order!))!;
    expect(order.cardback).toBe("B".repeat(25));
    let n = 0;
    const cards = cardsFromMpcXml(order, () => `c${n++}`);
    expect(cards.map((c) => [c.name, c.count, c.front?.src === "mpc" && c.front.id, c.back?.src === "mpc" ? c.back.id : null])).toEqual([
      ["Sol Ring", 2, "S".repeat(25), null],
      ["Delver Of Secrets", 1, "D".repeat(25), "I".repeat(25)],
    ]);
    expect(parseMpcXml("<html></html>")).toBeNull();
  });
});

describe("storage", () => {
  it("keeps only what a project may hold", () => {
    const clean = cleanProject({
      name: "  ",
      cards: [
        { id: "a", name: "Sol Ring", count: 500, front: { src: "mpc", id: "short" } },
        { id: "a", name: "Duplicate id", count: 1 },
        { id: "b", name: "", count: 1 },
        { id: "c", name: "Island", count: 2, front: { src: "scryfall", id: "6ad8011d-3471-4369-9d68-b264cc027487", face: "sideways" }, colors: "Gx<U" },
      ],
      back: { src: "upload", key: "not-a-hash" },
      settings: { page: "a4", pageW: 1, dpi: 999, guideColor: "red", columns: 0, skip: [3, 3, -1, 2.5, 1] },
      extra: true,
    });
    expect(clean.name).toBe("Untitled proxies");
    expect(clean.cards.map((c) => [c.id, c.count, c.front])).toEqual([
      ["a", 100, null],
      ["c", 2, { src: "scryfall", id: "6ad8011d-3471-4369-9d68-b264cc027487", face: "front", set: undefined, number: undefined }],
    ]);
    expect(clean.cards[1]!.colors).toBe("GU");
    expect(clean.back).toBeNull();
    expect([clean.settings.pageW, clean.settings.dpi, clean.settings.guideColor, clean.settings.columns, clean.settings.skip]).toEqual([210, 1200, "#808080", null, [1, 3]]);
    expect("extra" in clean).toBe(false);
  });

  it("drops legacy backGauges from saved projects and never draws white gauge patches on back bleed", () => {
    const clean = cleanProject({
      name: "Legacy Gauges",
      cards: [{ id: "a", name: "Sol Ring", count: 8, front: { src: "yama", id: "proxy-back" } }],
      back: { src: "yama", id: "proxy-back" },
      settings: { ...DEFAULT_SETTINGS, backGauges: true },
    });
    expect("backGauges" in clean.settings).toBe(false);
    const pages = sheetPages(clean, "duplex", () => ({ key: "k", extent: { l: 3, r: 3, t: 3, b: 3 } }));
    const back = pages[1]!;
    const whiteRects = back.ops.filter((o) => o.op === "rect" && o.color[0] === 1 && o.color[1] === 1 && o.color[2] === 1);
    expect(whiteRects).toHaveLength(0);
  });

  it("tiles seamless sheet-pattern backs continuously in sheet coordinates across neighbouring slots", () => {
    const tileMm = 25.4;
    const tilePadMm = (25.4 * 4) / 1200;
    const proj = newProject("Seamless Backs");
    proj.cards = [card("Sol Ring", 2)];
    proj.back = { src: "yama", id: "arcane-filigree-tile", picked: true };
    proj.settings = { ...DEFAULT_SETTINGS, bleed: 1, backOuterBleed: 3 };
    const pages = sheetPages(proj, "backs", (ref) =>
      ref.src === "yama" && ref.id === "arcane-filigree-tile"
        ? { key: "yama:arcane-filigree-tile", extent: { l: 4, t: 4, r: 4, b: 4 }, tileMm, tilePadMm }
        : { key: "front", extent: { l: 1, t: 1, r: 1, b: 1 } },
    );
    const backOps = pages[0]!.ops.filter((o): o is Extract<typeof o, { op: "image" }> => o.op === "image");
    // 2 slots × ~3×4 tiles each -> multiple tiled placements, all anchored to the exact same sheet-centre grid!
    expect(backOps.length).toBeGreaterThanOrEqual(20);
    const g = grid(proj.settings);
    const ptPerMm = 72 / 25.4;
    const oxPt = (g.pageW / 2) * ptPerMm;
    const oyPt = (g.pageH / 2) * ptPerMm;
    const stepPt = tileMm * ptPerMm;
    const padPt = tilePadMm * ptPerMm;
    for (const op of backOps) {
      expect(op.w).toBeCloseTo(stepPt + 2 * padPt, 3);
      expect(op.h).toBeCloseTo(stepPt + 2 * padPt, 3);
      // Every tile's inner origin (x + padPt, y + padPt) lies on an exact integer multiple of stepPt from page centre.
      const col = (op.x + padPt - oxPt) / stepPt;
      const row = (op.y + padPt - oyPt) / stepPt;
      expect(Math.abs(col - Math.round(col))).toBeLessThan(1e-4);
      expect(Math.abs(row - Math.round(row))).toBeLessThan(1e-4);
    }
    // When rows mirror (landscape long-edge), tiled back ops keep turn: true.
    const turnedPages = sheetPages({ ...proj, settings: { ...proj.settings, landscape: true, flip: "long" } }, "backs", () => ({
      key: "yama:arcane-filigree-tile",
      extent: { l: 4, t: 4, r: 4, b: 4 },
      tileMm,
      tilePadMm,
    }));
    const turnedImgs = turnedPages[0]!.ops.filter((o) => o.op === "image");
    expect(turnedImgs.length).toBeGreaterThan(0);
    expect(turnedImgs.every((o) => o.op === "image" && o.turn === true)).toBe(true);
    // Abutting same-back slots underlap by 0.2 mm underneath the later slot (preventing rotated-clip
    // anti-aliasing hairlines in PDFKit / printers) while never expanding outer edges or fronts.
    const sameBackProj = newProject("Underlap Check");
    sameBackProj.cards = [card("Sol Ring", 2)];
    sameBackProj.back = { src: "yama", id: "proxy-back-bleed", picked: true };
    sameBackProj.settings = { ...DEFAULT_SETTINGS, bleed: 1, backOuterBleed: 3, gapX: 0, gapY: 0 };
    const duplex = sheetPages(sameBackProj, "duplex", (ref) => ({
      key: ref.src === "yama" ? "yama:proxy-back-bleed" : "front",
      extent: { l: 6, t: 6, r: 6, b: 6 },
    }));
    const backClips = duplex[1]!.ops.filter((o): o is Extract<typeof o, { op: "image" }> => o.op === "image").map((o) => o.clip!);
    // Slot 0 (drawn first, on the right after column mirroring) extends 0.2 mm leftward under slot 1.
    const pt = (mm: number) => (mm * 72) / 25.4;
    expect(backClips[0]!.x).toBeCloseTo(backClips[1]!.x + backClips[1]!.w - pt(0.2), 2);
    // Slot 1's outer left edge and slot 0's outer right edge remain unchanged.
    const frontClips = duplex[0]!.ops.filter((o): o is Extract<typeof o, { op: "image" }> => o.op === "image").map((o) => o.clip!);
    expect(frontClips[0]!.x + frontClips[0]!.w).toBeCloseTo(frontClips[1]!.x, 3);

    // Skipped-slot partial shared vertical edge (3-column sheet, slot 3 skipped, slot 4 occupied, rotated backs):
    // slot 0 gets extra bottom outer bleed while slot 1 does not, so the shared seam emits a bounded overlap
    // strip strictly inside [y0, y1] without spilling into the exposed bottom outer strip.
    const skippedProj = newProject("Skipped Seam");
    skippedProj.cards = [card("Sol Ring", 4)];
    skippedProj.back = { src: "yama", id: "proxy-back-bleed", picked: true };
    skippedProj.settings = { ...DEFAULT_SETTINGS, columns: 3, rows: 2, bleed: 1, backOuterBleed: 2, gapX: 0, gapY: 0, skip: [3], backRotate: 0.4 };
    const skippedPage = sheetPages(skippedProj, "backs", () => ({ key: "yama:proxy-back-bleed", extent: { l: 6, t: 6, r: 6, b: 6 } }))[0]!;
    const skippedClips = skippedPage.ops.filter((o): o is Extract<typeof o, { op: "image" }> => o.op === "image").map((o) => o.clip!);
    // 4 main slot clips + 1 bounded vertical overlap strip between slot 0 (taller bottom) and slot 1.
    expect(skippedClips.length).toBeGreaterThan(4);
    const stripClip = skippedClips.find((c) => c.w < pt(1))!;
    expect(stripClip).toBeDefined();
    // Bounded strip spans strictly slot 1's unexpanded printedArea height (slot 1 has slot 4 below it,
    // so no bottom outer bleed), not slot 0's extra 2 mm bottom outer bleed.
    const sg = grid(skippedProj.settings);
    const slot0Clip = skippedClips[0]!;
    const slot1Area = printedArea(sg, skippedProj.settings, 1, "back", 1, new Set([0, 1, 2, 4]));
    expect(stripClip.y).toBeCloseTo(pt(sg.pageH - (slot1Area.y + slot1Area.h)), 2);
    expect(stripClip.h).toBeCloseTo(pt(slot1Area.h), 2);
    expect(stripClip.y).toBeGreaterThan(slot0Clip.y + pt(1.5));

    // 2×2 grid with 3 tiled cards, 0 outer bleed, and empty 4th slot: two-axis underlap never spills a
    // 0.2 × 0.2 mm corner square into the empty diagonal slot!
    const threeProj = newProject("Three of Four");
    threeProj.cards = [card("Sol Ring", 3)];
    threeProj.back = { src: "yama", id: "arcane-filigree-tile", picked: true };
    threeProj.settings = { ...DEFAULT_SETTINGS, columns: 2, rows: 2, bleed: 1, backOuterBleed: 0, gapX: 0, gapY: 0, backRotate: 0.4 };
    const g2 = grid(threeProj.settings);
    const threePage = sheetPages(threeProj, "backs", () => ({ key: "yama:arcane-filigree-tile", extent: { l: 1, t: 1, r: 1, b: 1 }, tileMm, tilePadMm }))[0]!;
    // Empty slot is front slot 3 (row 1, col 1) -> back row 1, col 0.
    const emptyBackCell = cellOf(g2, threeProj.settings, 3, "back");
    const emptyPdf = { x: pt(emptyBackCell.x), y: pt(g2.pageH - (emptyBackCell.y + emptyBackCell.h)), w: pt(emptyBackCell.w), h: pt(emptyBackCell.h) };
    const uniqueClips = [...new Map(threePage.ops.filter((o): o is Extract<typeof o, { op: "image" }> => o.op === "image").map((o) => [JSON.stringify(o.clip), o.clip!])).values()];
    for (const c of uniqueClips) {
      const overlapsEmpty =
        c.x < emptyPdf.x + emptyPdf.w - 0.05 &&
        emptyPdf.x < c.x + c.w - 0.05 &&
        c.y < emptyPdf.y + emptyPdf.h - 0.05 &&
        emptyPdf.y < c.y + c.h - 0.05;
      expect(overlapsEmpty).toBe(false);
    }
    // Confirm the horizontal seam strip between back (row 0, col 1) and back (row 1, col 1) was emitted.
    expect(uniqueClips.some((c) => c.h < pt(1))).toBe(true);
  });

  it("zips files a reader can find again", () => {
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
    const bytes = join(zipStore([{ name: "001 Sol Ring.jpg", data: new Uint8Array([1, 2, 3]) }], new Date(2026, 11, 6, 12, 0, 0)));
    const view = new DataView(bytes.buffer);
    expect(view.getUint32(0, true)).toBe(0x04034b50);
    const end = bytes.length - 22;
    expect(view.getUint32(end, true)).toBe(0x06054b50);
    expect(view.getUint16(end + 10, true)).toBe(1);
    expect(view.getUint32(view.getUint32(end + 16, true), true)).toBe(0x02014b50);
  });
});
