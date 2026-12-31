// A4 Studio files against the sheets Yama prints for the same settings (29 Dec 2026).
import { describe, expect, it } from "vitest";
import {
  backCutLayout,
  backMarkProblem,
  backCell,
  sheetPages,
  trimOf,
  calibrationPages,
  CARD_SIZES,
  CUT_MATS,
  cutBorderProblem,
  cutRadius,
  cutTemplateDxf,
  cutTemplateStudio3,
  cutTestPages,
  cutTrims,
  DEFAULT_SETTINGS,
  grid,
  layoutWarnings,
  PAGE_SIZES,
  scmFor,
  scmSettings,
  sheetTrims,
  studio3CornerRadius,
  studio3MarkLength,
  studio3Problem,
  studioPaper,
  type CutMat,
  type PdfOp,
  type PdfPage,
  type PrintSettings,
  type Rect,
} from "./index";

const A4 = { ...DEFAULT_SETTINGS, page: "a4" as const, pageW: PAGE_SIZES.a4.w, pageH: PAGE_SIZES.a4.h };
const cards = (card: "standard" | "poker" | "japanese") => ({ card, cardW: CARD_SIZES[card].w, cardH: CARD_SIZES[card].h });
/** The room each mat gives a page, mm: Studio's `12x12` and `electrostatic_12x12`. */
const ROOM: Record<CutMat, { w: number; h: number }> = { sticky: { w: 304.8, h: 304.8 }, electrostatic: { w: 304.8, h: 297 } };
/** Studio's 0.394 in: where it takes the 10 mm marks to be. */
const INSET = 10.0076;

const LAYOUTS: Record<string, PrintSettings> = {
  "8 Magic cards, landscape": scmSettings({ ...A4, ...cards("standard") }),
  "8 poker cards, landscape": scmSettings({ ...A4, ...cards("poker") }),
  "9 Japanese cards, portrait": scmSettings({ ...A4, ...cards("japanese") }),
  "6 Magic cards, custom portrait": { ...A4, registration: "silhouette", registrationInset: 10, registrationLength: 12, columns: 2, rows: 3, roundCorners: true },
};

interface Point {
  x: number;
  y: number;
}

/** What a .studio3 file says, read back out of its bytes: positions in mm from the sheet's top left. */
function readBack(bytes: Uint8Array) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sections: Uint8Array[] = [];
  let at = 0x400;
  for (let i = 0; i < 14; i++) {
    const size = dv.getUint32(0x10 + 8 * i, true);
    sections.push(bytes.subarray(at, at + size));
    at += size;
  }
  expect(at).toBe(bytes.length);
  const doc = sections[0]!;
  const d = new DataView(doc.buffer, doc.byteOffset, doc.byteLength);
  const latin = new TextDecoder("latin1").decode(doc);
  const f = (o: number, n: number) => Array.from({ length: n }, (_, i) => d.getFloat32(o + 4 * i, true));
  const word = (o: number) => latin.slice(o + 4, o + 4 + d.getUint32(o, true));

  // The mat's record: 01, its length, then the mat's name; the page setup starts 0x56 before it.
  const setups = [...latin.matchAll(/\x01[\s\S]\0\0\0(?:\x05\0\0\x0012x12|\x13\0\0\0electrostatic_12x12)/g)].map(({ index: mat }) => {
    const ps = mat - 0x56;
    const media = latin.indexOf("\x05\0\0\0media", mat);
    const paperAt = mat + 5 + d.getUint32(mat + 1, true) + 42;
    expect(doc[ps]).toBe(1);
    return {
      mat: word(mat + 5),
      length: d.getUint32(ps + 1, true),
      insets: f(ps + 0x0a, 4),
      markLength: [f(ps + 0x22, 1)[0]!, f(media - 0x20, 1)[0]!],
      page: f(ps + 0x2e, 2),
      at: f(ps + 0x4a, 2),
      paper: word(paperAt),
      cutBorder: f(media - 8, 2),
      markInsets: f(media + 0x38, 4),
      portrait: doc[media + 0xe2],
      media: media - ps,
    };
  });

  // Each shape: its corner curves' ends, in inches (with the file's own matrix) and in mm.
  const shapes: { inch: Point[]; mm: Point[] }[] = [];
  const first = 0x66c + (setups[0]!.length - 523);
  const count = d.getUint32(0x3ca + (setups[0]!.length - 523), true) - 1;
  for (let i = 0; i < count; i++) {
    const rec = first + i * 0x4d1;
    const [sx, , , , sy, ty] = f(rec + 0x325, 9);
    const inch: Point[] = [];
    let o = rec + 0x1cd;
    for (let k = 0; k < 12; k++) {
      expect(doc[o]).toBe(1);
      const [x, y] = f(o + 5, 2);
      inch.push({ x: x! * sx!, y: y! * sy! + ty! });
      o += 1 + d.getUint32(o + 1, true);
    }
    expect(o).toBe(rec + 0x325);
    const mm: Point[] = [];
    o = rec + 0x378;
    for (let k = 0; k < 12; k++) {
      const [x, y] = f(o, 2);
      mm.push({ x: x!, y: y! });
      o += 8;
      for (let h = 0; h < 2; h++) o += doc[o] ? 9 : 1;
    }
    shapes.push({ inch, mm });
  }

  // The cutter's own job: 20 steps a mm down and across from the marks' corner.
  const job = new TextDecoder("latin1").decode(sections[6]!.map((v) => v ^ 0xa9)).split("\x03");
  const marks = job.find((c) => c.startsWith("TB123,"))!.split(",").map(Number);
  const cut = job.filter((c) => c.startsWith("BZ")).map((c) => c.split(",").slice(1, 9).map(Number)).map((p) => [{ x: p[1]! / 20 + INSET, y: p[0]! / 20 + INSET }, { x: p[7]! / 20 + INSET, y: p[6]! / 20 + INSET }]);
  return {
    size: doc.length,
    documentLength: d.getUint32(0x0e, true),
    setups,
    shapes,
    job: { start: job[0], marks: { h: marks[1]! / 20, w: marks[2]! / 20 }, markLength: Number(job.find((c) => c.startsWith("TB51,"))!.slice(5)) / 20, ends: cut.flat() },
  };
}

const file = (s: PrintSettings, slots?: number[]) => {
  const { pageW, pageH, trims } = sheetTrims(s, slots);
  return cutTemplateStudio3(pageW, pageH, cutTrims(trims, s), studio3CornerRadius(s), studio3MarkLength(s), s.cutMat);
};

const box = (ps: Point[]): Rect => {
  const xs = ps.map((p) => p.x);
  const ys = ps.map((p) => p.y);
  return { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
};
const near = (a: Rect, b: Rect, within: number) => {
  for (const k of ["x", "y", "w", "h"] as const) expect(Math.abs(a[k] - b[k]), `${k}: ${a[k]} and ${b[k]}`).toBeLessThanOrEqual(within);
};

/** What a printed page draws, mm from its top left: its marks, and the red curve on each card's corners. */
const printed = (page: PdfPage) => {
  const mm = (v: number) => (v * 25.4) / 72;
  const h = mm(page.height);
  const isRed = (c: readonly number[]) => c[0]! > 0.8 && c[1]! < 0.1;
  const marks = page.ops
    .filter((o): o is Extract<PdfOp, { op: "rect" }> => o.op === "rect" && o.color.every((v) => v === 0))
    .map((o) => ({ x: mm(o.x), y: h - mm(o.y) - mm(o.h), w: mm(o.w), h: mm(o.h) }));
  const red = page.ops
    .filter((o): o is Extract<PdfOp, { op: "line" }> => o.op === "line" && isRed(o.color))
    .flatMap((o) => [{ x: mm(o.x1), y: h - mm(o.y1) }, { x: mm(o.x2), y: h - mm(o.y2) }]);
  return { w: mm(page.width), h, marks, red };
};

describe("A4 Studio files", () => {
  it("knows A4 and Letter either way up, and nothing else", () => {
    expect(studioPaper(210, 297)).toBe("a4");
    expect(studioPaper(297, 210)).toBe("a4");
    expect(studioPaper(279.4, 215.9)).toBe("letter");
    for (const [w, h] of [[215.9, 355.6], [297, 420], [297, 297], [210, 279.4], [304.8, 457.2]]) expect(studioPaper(w!, h!)).toBeNull();
    // Never taller than the Electrostatic Mat, whichever way up.
    expect(studioPaper(210.04, 296.96)).toBe("a4");
    for (const landscape of [false, true]) {
      const over = { ...LAYOUTS["6 Magic cards, custom portrait"]!, page: "custom" as const, pageW: 210, pageH: 297.04, landscape, cutMat: "electrostatic" as const };
      expect(studio3Problem(over)).toContain("US Letter and A4 paper only");
      expect(studio3Problem({ ...over, pageH: 297 })).toBeNull();
    }
  });

  it("are offered for Card Maker's 3-mark layouts and a custom 10 mm inset, and say why not for the rest", () => {
    for (const s of Object.values(LAYOUTS)) expect(studio3Problem(s)).toBeNull();
    const eight = LAYOUTS["8 Magic cards, landscape"]!;
    expect(studio3Problem({ ...eight, scmMarks: 4 })).toMatch(/3-corner/);
    expect(studio3Problem(scmSettings({ ...eight, scmBorderless: true }))).toMatch(/borderless/);
    expect(studio3Problem({ ...LAYOUTS["6 Magic cards, custom portrait"]!, registrationInset: 12 })).toMatch(/10 mm/);
    expect(studio3Problem({ ...eight, registration: "none" })).toMatch(/Turn on/);
    for (const page of ["a3", "legal"] as const) {
      const other = scmSettings({ ...eight, page, pageW: PAGE_SIZES[page].w, pageH: PAGE_SIZES[page].h });
      expect(studio3Problem(other)).toMatch(/US Letter and A4 paper only \(use DXF/);
      const { pageW, pageH, trims } = sheetTrims(other);
      expect(cutTemplateDxf(pageW, pageH, trims, cutRadius(other))).toContain("POLYLINE");
    }
  });

  it("lays 8 Magic cards out 4 × 2 on landscape A4, 20.6 mm in from the sides and 16.4 mm from the top and bottom", () => {
    const s = LAYOUTS["8 Magic cards, landscape"]!;
    expect(scmFor(s)).toMatchObject({ layout: { landscape: true, cols: 4, rows: 2, length: 9.4 }, template: "a4-standard-v5.studio3" });
    const { pageW, pageH, trims } = sheetTrims(s);
    expect([pageW, pageH, trims.length]).toEqual([297, 210, 8]);
    near(box(trims.flatMap((t) => [t, { x: t.x + t.w, y: t.y + t.h }])), { x: 20.625, y: 16.375, w: 255.75, h: 177.25 }, 1e-9);
    expect(layoutWarnings(grid(s), s)).toEqual([]);
  });

  it("names the paper, page and mat as Studio's own A4 documents do", () => {
    const s = LAYOUTS["8 Magic cards, landscape"]!;
    const portrait = LAYOUTS["6 Magic cards, custom portrait"]!;
    // Portrait, sticky: the fields of the A4 font template inside Silhouette Studio 5.
    const sticky = readBack(file(portrait)).setups;
    expect(sticky[0]!.portrait).toBe(1);
    for (const p of sticky.slice(0, 2)) {
      expect(p).toMatchObject({ mat: "12x12", paper: "constant:a4", length: 523 - 4, media: 270 - 4 });
      [210, 297, 47.4, 3.9, 200, 287].forEach((v, i) => expect([...p.page, ...p.at, ...p.cutBorder][i]).toBeCloseTo(v, 3));
    }
    const [land] = readBack(file(s)).setups;
    expect(land).toMatchObject({ mat: "12x12", paper: "constant:a4", portrait: 0 });
    [297, 210, 3.9, 47.4, 287, 200].forEach((v, i) => expect([...land!.page, ...land!.at, ...land!.cutBorder][i]).toBeCloseTo(v, 3));
    for (const v of land!.insets) expect(v).toBeCloseTo(INSET, 3);

    // Landscape, Electrostatic: a square page the sheet fills the top of, the bottom marks brought up by the rest.
    const es = readBack(file({ ...s, cutMat: "electrostatic" }));
    expect(es.job.start).toBe("TG12");
    for (const p of es.setups.slice(0, 2)) {
      expect(p).toMatchObject({ mat: "electrostatic_12x12", paper: "custom", portrait: 1, length: 523 + 28 - 9 });
      [297, 297, 3.9, 0, 287, 200].forEach((v, i) => expect([...p.page, ...p.at, ...p.cutBorder][i]).toBeCloseTo(v, 3));
      [INSET, INSET, INSET, 87 + INSET].forEach((v, i) => expect([p.insets[i], p.markInsets[i]].map((x) => x!.toFixed(3))).toEqual([v.toFixed(3), v.toFixed(3)]));
    }
    const esPortrait = readBack(file({ ...portrait, cutMat: "electrostatic" }));
    expect(esPortrait.setups[0]!.portrait).toBe(1);
    for (const p of esPortrait.setups.slice(0, 2)) {
      expect(p).toMatchObject({ mat: "electrostatic_12x12", paper: "constant:a4" });
      [210, 297, 47.4, 0].forEach((v, i) => expect([...p.page, ...p.at][i]).toBeCloseTo(v, 3));
    }
    // The third copy is Studio's empty next page: no paper of its own.
    for (const b of [es, esPortrait]) expect(b.setups.map((p) => p.paper)[2]).toBe("auto:auto");
  });

  it("matches the cutter job in Silhouette Card Maker's a4-standard-v5.studio3 on its own page size", () => {
    // That template's page is 11.69 × 8.27 in (Studio's inches), 0.07 mm off a true A4.
    const [w, h] = [11.69 * 25.4, 8.27 * 25.4];
    const { trims } = sheetTrims({ ...LAYOUTS["8 Magic cards, landscape"]!, page: "custom", pageW: h, pageH: w });
    const { job } = readBack(cutTemplateStudio3(w, h, trims, 3, 9.4, "sticky"));
    expect(job.start).toBe("TG1");
    expect(job.markLength * 20).toBe(188);
    expect([job.marks.h * 20, job.marks.w * 20]).toEqual([3801, 5538]);
    // That file names no paper; ours is 11 bytes longer in each of the two setups, for "constant:a4".
    const ours = readBack(file(LAYOUTS["8 Magic cards, landscape"]!));
    expect(ours.setups.map((p) => p.length)).toEqual([508 + 11, 508 + 11, 517]);
    expect(ours.documentLength).toBe(17245 + 11);
    expect(ours.size).toBe(19741 + 2 * 11);
    // Its first curve starts at 146,229 and ends at 128,271; one step is 0.05 mm.
    const steps = job.ends.slice(0, 2).flatMap((p) => [(p.y - INSET) * 20, (p.x - INSET) * 20]);
    [146, 229, 128, 271].forEach((v, i) => expect(Math.abs(steps[i]! - v)).toBeLessThanOrEqual(1.001));
  });

  for (const [name, layout] of Object.entries(LAYOUTS)) {
    for (const cutMat of CUT_MATS) {
      it(`cuts where the sheet prints: ${name}, ${cutMat}`, () => {
        const s: PrintSettings = { ...layout, cutMat };
        const f = readBack(file(s));
        const { pageW, pageH, trims } = sheetTrims(s);
        expect(cutBorderProblem(pageW, pageH, trims, s)).toBeNull();
        expect(f.shapes).toHaveLength(trims.length);

        // The file's three records of each cut (inches, mm, the cutter's job) are the card's trim.
        trims.forEach((t, i) => {
          near(box(f.shapes[i]!.mm), t, 0.001);
          near(box(f.shapes[i]!.inch), t, 0.001);
          near(box(f.job.ends.slice(i * 16, i * 16 + 16)), t, 0.11);
        });

        // Both test sheets print those cuts in red where the file cuts them, on the same page.
        for (const page of [calibrationPages(s)[0]!, cutTestPages(s)[0]!]) {
          const p = printed(page);
          expect([p.w, p.h].map((v) => v.toFixed(2))).toEqual([pageW.toFixed(2), pageH.toFixed(2)]);
          let seen = 0;
          for (const n of f.shapes.flatMap((x) => x.mm)) {
            const off = Math.min(...p.red.map((r) => Math.hypot(r.x - n.x, r.y - n.y)));
            if (off < 0.01) seen++;
          }
          // A few curves stop short of a mark or a scale.
          expect(seen).toBeGreaterThan(0.75 * 12 * trims.length);

          // The marks: the file's corners are 0.008 mm in from the printed lines' middles (Studio's 0.394 in).
          const [left, top, right, bottom] = f.setups[0]!.insets;
          const [filePageW, filePageH] = f.setups[0]!.page;
          const corner = { x0: left!, y0: top!, x1: filePageW! - right!, y1: filePageH! - bottom! };
          const ink = box(p.marks.flatMap((m) => [m, { x: m.x + m.w, y: m.y + m.h }]));
          near({ x: corner.x0, y: corner.y0, w: corner.x1 - corner.x0, h: corner.y1 - corner.y0 }, { x: ink.x + 0.5, y: ink.y + 0.5, w: ink.w - 1, h: ink.h - 1 }, 0.02);
          near({ x: 0, y: 0, ...f.job.marks }, { x: 0, y: 0, w: ink.w - 1, h: ink.h - 1 }, 0.05);
          // Their arms: a line 1 mm thick, half of it outside the corner.
          const arm = Math.max(...p.marks.map((m) => m.w)) - 0.5;
          for (const v of [...f.setups[0]!.markLength, f.job.markLength]) expect(Math.abs(v - arm)).toBeLessThan(0.03);
          // Every mark is on the paper, and clear of every cut.
          for (const m of p.marks) {
            expect(m.x >= 9.4 && m.y >= 9.4 && m.x + m.w <= pageW - 9.4 && m.y + m.h <= pageH - 9.4).toBe(true);
            for (const t of trims) expect(m.x < t.x + t.w && t.x < m.x + m.w && m.y < t.y + t.h && t.y < m.y + m.h).toBe(false);
          }
        }

        // The whole page, and so the sheet, its marks and every cut, is on the mat.
        for (const setup of f.setups.slice(0, 2)) {
          const [x, y] = setup.at;
          expect(x!).toBeGreaterThanOrEqual(0);
          expect(y!).toBeGreaterThanOrEqual(0);
          expect(x! + setup.page[0]!).toBeLessThanOrEqual(ROOM[cutMat].w + 1e-4);
          expect(y! + setup.page[1]!).toBeLessThanOrEqual(ROOM[cutMat].h + 1e-4);
          // Studio won't keep a page wider than it is tall on the Electrostatic Mat.
          if (cutMat === "electrostatic") expect(setup.page[0]!).toBeLessThanOrEqual(setup.page[1]!);
        }
      });
    }
  }

  it("moves every cut back by the Cut offset, by the same amount as Letter", () => {
    const letter = scmSettings({ ...DEFAULT_SETTINGS, page: "letter", pageW: PAGE_SIZES.letter.w, pageH: PAGE_SIZES.letter.h });
    for (const layout of [letter, LAYOUTS["8 Magic cards, landscape"]!]) {
      for (const cutMat of CUT_MATS) {
        const s = { ...layout, cutMat };
        const base = readBack(file(s));
        // Landed 0.1 mm left and 0.2 mm high: cut that much further right and down.
        const moved = readBack(file({ ...s, cutShiftX: -0.1, cutShiftY: -0.2 }));
        base.shapes.forEach((shape, i) => {
          for (const k of ["mm", "inch"] as const) {
            const [a, b] = [box(shape[k]), box(moved.shapes[i]![k])];
            near(b, { ...a, x: a.x + 0.1, y: a.y + 0.2 }, 0.001);
          }
        });
        moved.job.ends.forEach((p, i) => {
          expect(p.x - base.job.ends[i]!.x).toBeCloseTo(0.1, 6);
          expect(p.y - base.job.ends[i]!.y).toBeCloseTo(0.2, 6);
        });
        // The page and marks stay put: only the cuts move.
        expect(moved.setups).toEqual(base.setups);
        expect(moved.job.marks).toEqual(base.job.marks);
      }
    }
  });

  it("cuts only the places a sheet fills", () => {
    const s: PrintSettings = { ...LAYOUTS["8 Magic cards, landscape"]!, cutMat: "electrostatic" };
    const f = readBack(file(s, [1, 6]));
    expect(f.shapes).toHaveLength(2);
    sheetTrims(s, [1, 6]).trims.forEach((t, i) => near(box(f.shapes[i]!.mm), t, 0.001));
  });
});

it("registers a partial A4 back with the artwork, applying cutter error in mat coordinates once", () => {
  const s: PrintSettings = {
    ...LAYOUTS["8 Magic cards, landscape"]!, cutMat: "electrostatic", flip: "hand-same",
    offsetX: 0.3, offsetY: 0.4, backRotate: 0.35, backOffsetX: 0.6, backOffsetY: -0.8,
    cutShiftX: -0.2, cutShiftY: 0.1, skip: [1], scmClearCorners: false,
  };
  const ref = { src: "upload" as const, key: "art" };
  const project = { v: 1 as const, settings: s, name: "Test", cards: [{ id: "a", name: "A", count: 2, front: ref }], back: ref };
  const prepare = () => ({ key: "art", extent: { l: 0, r: 0, t: 0, b: 0 } });
  const usual = sheetPages(project, "duplex", prepare);
  const [front, back] = sheetPages(project, "duplex", prepare, undefined, undefined, { cutMarks: "back" });
  const both = sheetPages(project, "duplex", prepare, undefined, undefined, { cutMarks: "both" });
  expect(both).toEqual([usual[0], back]);
  expect(printed(both[0]!).marks).toHaveLength(5);
  expect(sheetPages(project, "backs", prepare, undefined, undefined, { cutMarks: "back" })).toEqual([back]);
  expect(() => sheetPages({ ...project, settings: { ...s, backOffsetX: -9 } }, "duplex", prepare, undefined, undefined, { cutMarks: "both" })).toThrow(/paper edge/);
  expect(printed(usual[1]!).marks).toHaveLength(0);
  expect(printed(front!).marks).toHaveLength(0);
  expect(back!.portrait).toBe(true);
  expect(back!.rotate).toBe(s.backRotate);
  expect(back!.ops.some(o => o.op === "fillAround")).toBe(true);
  const marks = printed(back!).marks;
  expect(marks).toHaveLength(5);
  printed(usual[0]!).marks.forEach((m, i) => near(marks[i]!, { ...m, x: m.x + s.backOffsetX, y: m.y + s.backOffsetY }, 0.001));
  const { settings, slots } = backCutLayout(s, [0, 2]);
  expect(slots).toEqual([4, 6]);
  expect(settings.skip).toEqual([5]);
  const proof = cutTestPages(settings, slots, undefined, undefined, true)[0]!;
  const instructions = proof.ops.flatMap(o => o.op === "text" ? [o.text] : []).join(" ");
  expect(instructions).toContain("BACK CUT TEST SHEET");
  expect(instructions).toContain("Skip the front reader");
  expect(instructions).not.toContain("Read the cut test sheet");
  const f = readBack(file(settings, slots));
  expect(f.shapes).toHaveLength(2);
  const images = back!.ops.filter(o => o.op === "image");
  expect(images).toEqual(usual[1]!.ops.filter(o => o.op === "image"));
  expect(images).toHaveLength(2);
  [0, 2].forEach((slot, i) => {
    const t = trimOf(backCell(grid(s), s, slot), s);
    const expected = { ...t, x: t.x - s.backOffsetX - s.cutShiftX, y: t.y - s.backOffsetY - s.cutShiftY };
    near(box(f.shapes[i]!.mm), expected, 0.001);
    near(box(f.shapes[i]!.inch), expected, 0.001);
    near(box(f.job.ends.slice(16 * i, 16 * i + 16)), expected, 0.11);
  });
  expect(backMarkProblem({ ...s, backOffsetX: -9 })).toMatch(/paper edge/);
});
