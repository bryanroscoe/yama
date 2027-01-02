import { describe, expect, it } from "vitest";
import {
  backCell,
  backEdgeScales,
  CALIBRATION_MISFIT,
  calibrationFrontGauges,
  calibrationRecord,
  calibrationSummary,
  tooFarApart,
  cleanCalibrationLog,
  fedLike,
  calibrationPages,
  calibrationScales,
  calibrationSheetSettings,
  cleanSettings,
  cutRadius,
  cutTestScales,
  DEFAULT_SETTINGS,
  frontCell,
  grid,
  PAPER_GAP,
  parseCalibrationReading,
  readBackEdges,
  readCalibration,
  readCutTest,
  registrationMarks,
  readingFits,
  scmSettings,
  textBox,
  throughSheet,
  trimOf,
  type CalibrationScale,
  type PdfOp,
  type PrintSettings,
  type Rect,
} from "./index";

const PT = 72 / 25.4;
const settings = (over: Partial<PrintSettings> = {}): PrintSettings => cleanSettings({ ...DEFAULT_SETTINGS, ...over });
/** Bryan's: Letter, 3 × 3, turned over by hand. */
const hand = (over: Partial<PrintSettings> = {}) => settings({ flip: "hand", ...over });
const texts = (ops: PdfOp[]) => ops.flatMap((o) => (o.op === "text" ? [o] : []));
const overlaps = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

type Pt = { x: number; y: number };
const turn = (p: Pt, c: Pt, deg: number): Pt => {
  const t = (deg * Math.PI) / 180;
  const [dx, dy] = [p.x - c.x, p.y - c.y];
  return { x: c.x + dx * Math.cos(t) - dy * Math.sin(t), y: c.y + dx * Math.sin(t) + dy * Math.cos(t) };
};

/**
 * What each scale reads, worked out exactly: the back page printed with `s`'s settings and then
 * `error` more (a turn about the page's middle, then a shift) by the printer, and the front's pointer
 * read where it crosses the scale's line.
 */
function readingsFor(s: PrintSettings, error: { turn: number; x: number; y: number } = { turn: 0, x: 0, y: 0 }): number[] {
  const g = grid(s);
  const c = { x: g.pageW / 2, y: g.pageH / 2 };
  const printed = (p: Pt) => {
    const q = turn(turn(p, c, calibrationSheetSettings(s).backRotate), c, error.turn);
    return { x: q.x + error.x, y: q.y + error.y };
  };
  return calibrationScales(s).map((k) => {
    const axis = k.reads === "x" ? { x: 1, y: 0 } : { x: 0, y: 1 };
    // The scale's 0 and its direction once printed; the pointer is a line through k.zero across the axis.
    const zero = printed(k.drawn);
    const one = printed({ x: k.drawn.x + axis.x, y: k.drawn.y + axis.y });
    const dir = { x: one.x - zero.x, y: one.y - zero.y };
    const dot = (a: Pt, b: Pt) => a.x * b.x + a.y * b.y;
    return (dot(k.zero, axis) - dot(zero, axis)) / dot(dir, axis);
  });
}

describe("calibration sheet", () => {
  it("is two pages of thin line, text and the feed note's small arrows, with the project's marks on the front: no cards or fills", () => {
    for (const s of [hand({ backRotate: 0.4, backOffsetX: 1 }), settings(), scmSettings({ ...DEFAULT_SETTINGS, flip: "hand" })]) {
      const [front, back, ...rest] = calibrationPages(s, "2026-12-13");
      expect(rest).toEqual([]);
      for (const page of [front!, back!]) {
        expect(page.ops.every((o) => o.op === "line" || o.op === "text" || o.op === "poly" || o.op === "rect")).toBe(true);
        for (const o of page.ops) if (o.op === "line") expect(o.width).toBeLessThanOrEqual(0.3 * PT + 1e-9);
        for (const o of page.ops) if (o.op === "poly") expect(o.points.length).toBeLessThanOrEqual(4);
      }
      // The registration marks the cutter reads, on the front alone.
      expect(front!.ops.filter((o) => o.op === "rect")).toHaveLength(registrationMarks(grid(s), s).marks.length);
      expect(back!.ops.some((o) => o.op === "rect")).toBe(false);
      expect(front!.ops.filter((o) => o.op === "poly").length).toBeLessThanOrEqual(2);
      expect(back!.ops.filter((o) => o.op === "poly").length).toBeLessThanOrEqual(2);
      expect(front!.rotate).toBeUndefined();
      expect(back!.rotate).toBe(s.backRotate || undefined);
    }
  });

  it("puts four scales on every card, numbered in reading order on the back", () => {
    const s = hand();
    const scales = calibrationScales(s);
    expect(scales).toHaveLength(36);
    expect([...new Set(scales.map((k) => k.card))]).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    // Card 1 is the back page's top left.
    const g = grid(s);
    const first = trimOf(backCell(g, s, scales[0]!.slot), s);
    for (const slot of new Set(scales.map((k) => k.slot))) {
      const t = trimOf(backCell(g, s, slot), s);
      expect(t.y > first.y - 1e-9 && (t.y > first.y + 1e-9 || t.x >= first.x - 1e-9)).toBe(true);
    }
    // Each about 10 mm in from the middle of its edge.
    const card = scales.filter((k) => k.card === 1);
    expect(card.map((k) => k.edge)).toEqual(["top", "bottom", "left", "right"]);
    expect(card[0]!.zero.y - first.y).toBeCloseTo(10, 9);
    expect(first.x + first.w - card[3]!.zero.x).toBeCloseTo(10, 9);
    // A slot left empty has none.
    expect(calibrationScales(hand({ skip: [4] }))).toHaveLength(32);
    // The back says each card's number; the words' card has its number first among them.
    const back = texts(calibrationPages(s)[1]!.ops).map((t) => t.text);
    for (let n = 1; n <= 9; n++) expect(back.some((t) => t === `Card ${n}`)).toBe(true);
  });

  it("with no back settings, puts every front pointer on its scale's 0", () => {
    for (const s of [hand(), settings(), settings({ flip: "short" }), hand({ landscape: true }), settings({ offsetX: 3, offsetY: -2 })]) {
      const g = grid(s);
      for (const k of calibrationScales(s)) {
        expect(k.drawn).toEqual(k.zero);
        // Mapped back through the sheet, the pointer runs straight across the scale through its 0.
        const [a, b] = k.pointer.map((p) => throughSheet(g, p));
        const along = k.reads === "x" ? "x" : "y";
        expect(a![along]).toBeCloseTo(k.zero[along], 9);
        expect(b![along]).toBeCloseTo(k.zero[along], 9);
        // And it is on the front of the same card, where that card's back's scale is behind it.
        const t = trimOf(frontCell(g, s, k.slot), s);
        for (const p of k.pointer) expect(p.x > t.x && p.x < t.x + t.w && p.y > t.y && p.y < t.y + t.h).toBe(true);
      }
      expect(readingsFor(s).every((v) => Math.abs(v) < 1e-9)).toBe(true);
    }
  });

  it("draws the back's scales where the backs print, moved by the offsets", () => {
    const s = hand({ backOffsetX: 1.5, backOffsetY: -0.7 });
    for (const k of calibrationScales(s)) {
      expect(k.drawn.x - k.zero.x).toBeCloseTo(1.5, 9);
      expect(k.drawn.y - k.zero.y).toBeCloseTo(-0.7, 9);
    }
    // The blue 0 rung of every scale is drawn through its `drawn` point.
    const g = grid(s);
    const blue = calibrationPages(s)[1]!.ops.filter((o): o is Extract<PdfOp, { op: "line" }> => o.op === "line" && o.color[2] > 0.9 && o.color[0] === 0);
    for (const k of calibrationScales(s)) {
      const hit = blue.some((l) => Math.abs((l.x1 + l.x2) / 2 / PT - k.drawn.x) < 1e-6 && Math.abs(g.pageH - (l.y1 + l.y2) / 2 / PT - k.drawn.y) < 1e-6);
      expect(hit).toBe(true);
    }
  });

  it("reads a sheet printed with known back settings, on a perfect printer, as their exact undo", () => {
    for (const s of [hand({ backRotate: 0.6, backOffsetX: 1.2, backOffsetY: -0.8 }), hand({ backRotate: -1.5, backOffsetX: -4, backOffsetY: 3 }), settings({ backRotate: 2.5, backOffsetX: 6, backOffsetY: 5 })]) {
      const fix = readCalibration(s, readingsFor(s));
      if (typeof fix === "string") throw new Error(fix);
      expect(fix.next).toEqual({ backRotate: 0, backOffsetX: 0, backOffsetY: 0 });
      expect(fix.turn).toBeCloseTo(-s.backRotate, 2);
      // A small turn's readings fit a straight line exactly; 2.5° bends them by up to 1 − cos 2.5° of the distance from the middle.
      expect(fix.spread).toBeLessThan(0.002 + 100 * (1 - Math.cos((s.backRotate * Math.PI) / 180)));
    }
  });

  it("undoes a printer's own turn and shift from any settings, so the next sheet reads 0", () => {
    const s = hand({ backRotate: 0.2, backOffsetX: 0.4, backOffsetY: -0.2 });
    const error = { turn: -0.35, x: 0.6, y: -0.9 };
    const fix = readCalibration(s, readingsFor(s, error));
    if (typeof fix === "string") throw new Error(fix);
    // Printed again with the new settings and the same printer, every pointer is on its scale's 0 (to the settings' steps).
    const again = hand(fix.next);
    for (const v of readingsFor(again, error)) expect(Math.abs(v)).toBeLessThan(0.1);
    // The readings are the change from the settings printed with: 0.2° printed, 0.35° anticlockwise more from the printer.
    expect(fix.turn).toBeCloseTo(0.15, 2);
    expect(fix.next.backRotate).toBe(0.35);
  });

  it("carries the old offsets round by the correction's turn, not the shift with them (issue #325, item 3)", () => {
    // A big turn with big offsets is where the order matters. Turning the old offsets and the new shift
    // together, R(-a)·(o0 + t), leaves about 0.2 mm here; the right order re-prints to the fit's own 1 − cos bend.
    for (const [set, error] of [
      [{ backRotate: 2.5, backOffsetX: 5, backOffsetY: -4 }, { turn: -0.4, x: 0.8, y: -0.6 }],
      [{ backRotate: 0, backOffsetX: 5, backOffsetY: 4 }, { turn: 2.5, x: 0.5, y: 0.5 }],
      [{ backRotate: -2, backOffsetX: -5, backOffsetY: 4.5 }, { turn: -0.5, x: 0, y: 0 }],
    ] as const) {
      const s = hand(set);
      const fix = readCalibration(s, readingsFor(s, error));
      if (typeof fix === "string") throw new Error(fix);
      for (const v of readingsFor(hand(fix.says), error)) expect(Math.abs(v)).toBeLessThan(0.02);
    }
  });

  it("fits one whole-page move by least squares, with its misfit", () => {
    const s = hand();
    const g = grid(s);
    const scales = calibrationScales(s);
    const [a, tx, ty] = [(0.3 * Math.PI) / 180, -0.4, 0.25];
    // The model itself: a top or bottom scale reads tx − a·ry, a side one ty + a·rx.
    const exact = scales.map((k) => {
      const [rx, ry] = [k.zero.x - g.pageW / 2, k.zero.y - g.pageH / 2];
      return k.reads === "x" ? tx - a * ry : ty + a * rx;
    });
    const fix = readCalibration(s, exact);
    if (typeof fix === "string") throw new Error(fix);
    expect(fix.turn).toBeCloseTo(0.3, 9);
    expect(fix.x).toBeCloseTo(-0.4, 9);
    expect(fix.y).toBeCloseTo(0.25, 9);
    expect(fix.spread).toBeLessThan(1e-9);
    expect(fix.used).toBe(36);
    expect(fix.checked).toBe(true);
    expect(fix.next).toEqual({ backRotate: 0.3, backOffsetX: -0.4, backOffsetY: 0.3 });

    // Readings off by ±0.1 in turn: the RMS is 0.1 and the fit doesn't move.
    const noisy = exact.map((v, i) => v + (i % 2 ? 0.1 : -0.1) * (Math.floor(i / 4) % 2 ? 1 : -1));
    const loose = readCalibration(s, noisy);
    if (typeof loose === "string") throw new Error(loose);
    expect(loose.spread).toBeGreaterThan(0.05);
    expect(loose.spread).toBeLessThan(CALIBRATION_MISFIT);

    // One reading typed with the wrong letter stands out.
    const misread = [...exact];
    misread[5] = -misread[5]! + 2;
    const bad = readCalibration(s, misread);
    if (typeof bad === "string") throw new Error(bad);
    expect(bad.worst.index).toBe(5);
    expect(bad.spread).toBeGreaterThan(CALIBRATION_MISFIT);

    // Empty boxes are left out; a few readings still fit, three can't be checked.
    const some = exact.map((v, i) => ([0, 2, 7, 30].includes(i) ? v : null));
    const few = readCalibration(s, some);
    if (typeof few === "string") throw new Error(few);
    expect(few.used).toBe(4);
    expect(few.turn).toBeCloseTo(0.3, 6);
    const three = readCalibration(s, exact.map((v, i) => ([0, 2, 30].includes(i) ? v : null)));
    expect(typeof three !== "string" && three.checked).toBe(false);
  });

  it("says what more it needs when the readings can't pin the move down", () => {
    const s = hand();
    const scales = calibrationScales(s);
    expect(readCalibration(s, [0.1, 0.2])).toMatch(/at least three/);
    // Only top and bottom scales: nothing says how far up or down.
    expect(readCalibration(s, scales.map((k) => (k.reads === "x" ? 0.1 : null)))).toMatch(/can't tell/);
  });

  it("keeps the words on the two sides on cards that aren't behind each other, clear of the scales", () => {
    for (const s of [hand(), settings(), settings({ card: "japanese", cardW: 59, cardH: 86 }), hand({ landscape: true })]) {
      const g = grid(s);
      const [front, back] = calibrationPages(s);
      const head = (ops: PdfOp[], start: string) => texts(ops).find((t) => t.text.startsWith(start))!;
      const f = textBox(g, head(front!.ops, "CALIBRATION SHEET, PAGE 1"));
      const b = textBox(g, head(back!.ops, "CALIBRATION SHEET, PAGE 2"));
      // The back's words, through the sheet, are on another card than the front's.
      const card = (p: Pt) => Array.from({ length: g.perPage }, (_, i) => i).find((i) => {
        const t = trimOf(frontCell(g, s, i), s);
        return p.x > t.x && p.x < t.x + t.w && p.y > t.y && p.y < t.y + t.h;
      });
      expect(card({ x: f.x + f.w / 2, y: f.y })).not.toBe(card(throughSheet(g, { x: b.x + b.w / 2, y: b.y })));
      // Every instruction line keeps off every scale and pointer.
      const words = [front!, back!].map((page) => texts(page.ops).filter((t) => t.size <= 6 && t.size >= 4 && !/^\d$|^[LRUD]$/.test(t.text)));
      expect(words[0]!.length).toBeGreaterThan(4);
      expect(words[1]!.length).toBeGreaterThan(8);
      const scaleLines = (page: number) =>
        calibrationPages(s)[page]!.ops.flatMap((o) =>
          o.op === "line" ? [{ x: Math.min(o.x1, o.x2) / PT, y: g.pageH - Math.max(o.y1, o.y2) / PT, w: Math.abs(o.x2 - o.x1) / PT + 0.01, h: Math.abs(o.y2 - o.y1) / PT + 0.01 }] : [],
        );
      for (const [page, lines] of words.entries()) {
        // Lines short enough to be rungs or pointers (the outlines and the ruler are longer).
        const marks = scaleLines(page).filter((r) => Math.max(r.w, r.h) < 8);
        for (const t of lines) for (const m of marks) expect(overlaps(textBox(g, t), m)).toBe(false);
      }
    }
  });

  it("labels the back with the settings it was printed with", () => {
    const [, back] = calibrationPages(hand({ backRotate: 0.2, backOffsetX: 0.4, backOffsetY: -0.2 }), "2026-12-13");
    // In a margin, or among the words where the edge scales leave no margin for it.
    const said = (ops: PdfOp[]) => texts(ops).map((t) => t.text).join(" ");
    expect(said(back!.ops)).toContain("Back printed with corrections on: Turn the backs 0.20°, Backs right 0.40 mm, Backs down -0.20 mm");
    // The turn to 0.01°, so 0.35° doesn't print as 0.3°.
    expect(said(calibrationPages(hand({ backRotate: 0.35 }))[1]!.ops)).toContain("Turn the backs 0.35°");
    // Even when the cards' sheets go unlabelled: it is the only record of what the sheet was printed with.
    const [, bare] = calibrationPages(hand({ pageLabels: false, backOffsetX: 0.25 }));
    expect(said(bare!.ops)).toContain("Backs right 0.25 mm");
  });

  it("keeps a one-card sheet's two sides' words, ruler included, off each other through the sheet", () => {
    for (const s of [settings({ columns: 1, rows: 1 }), hand({ columns: 1, rows: 1 }), settings({ columns: 1, rows: 1, flip: "short" }), hand({ columns: 1, rows: 2, skip: [1] })]) {
      const g = grid(s);
      const [front, back] = calibrationPages(s);
      const words = (ops: PdfOp[]) => ops.filter((o) => (o.op === "text" && o.size <= 6 && o.size >= 4 && !/^\d$|^[LRUD]$/.test(o.text)) || (o.op === "line" && o.color[0] === 0 && Math.abs(o.x2 - o.x1) / PT > 40));
      const box = (o: PdfOp): Rect => (o.op === "text" ? textBox(g, o) : o.op === "line" ? { x: Math.min(o.x1, o.x2) / PT, y: g.pageH - Math.max(o.y1, o.y2) / PT - 1.5, w: Math.abs(o.x2 - o.x1) / PT, h: Math.abs(o.y2 - o.y1) / PT + 1.5 } : { x: 0, y: 0, w: 0, h: 0 });
      const f = words(front!.ops).map(box);
      // The back's, through the sheet onto the front.
      const b = words(back!.ops)
        .map(box)
        .map((r) => {
          const [p, q] = [throughSheet(g, { x: r.x, y: r.y }), throughSheet(g, { x: r.x + r.w, y: r.y + r.h })];
          return { x: Math.min(p.x, q.x), y: Math.min(p.y, q.y), w: Math.abs(q.x - p.x), h: Math.abs(q.y - p.y) };
        });
      expect(f.length).toBeGreaterThan(3);
      expect(b.length).toBeGreaterThan(3);
      // The 50 mm ruler is among the front's.
      expect(front!.ops.some((o) => o.op === "line" && o.color[0] === 0 && Math.abs(Math.abs(o.x2 - o.x1) / PT - 50) < 1e-6)).toBe(true);
      for (const r of f) for (const t of b) expect(overlaps(r, t)).toBe(false);
    }
  });

  it("still numbers every card and says how to read it on small custom cards", () => {
    for (const [w, h] of [[36, 50], [45, 60], [41, 63]] as const) {
      const s = hand({ card: "custom", cardW: w, cardH: h });
      const scales = calibrationScales(s);
      const back = texts(calibrationPages(s)[1]!.ops).map((t) => t.text);
      const cards = new Set(scales.map((k) => k.card));
      for (const n of cards) expect(back.some((t) => t === `Card ${n}` || t === String(n))).toBe(true);
      expect(back.some((t) => t.startsWith("Lines are 0.5 mm") || t.includes("Read where") || t.includes("dark line"))).toBe(true);
    }
  });

  it("puts the settings in the words when no margin holds the label", () => {
    // Letter landscape, 52 × 66 mm cards: no margin reaches 7 mm.
    const s = settings({ landscape: true, card: "custom", cardW: 52, cardH: 66, backOffsetX: 0.3 });
    const back = texts(calibrationPages(s)[1]!.ops).map((t) => t.text);
    expect(texts(calibrationPages(s)[1]!.ops).some((t) => t.size === 7)).toBe(false);
    expect(back.join(" ")).toContain("Backs right 0.30 mm");
    // A label cut short on a small page: the settings go in the words too.
    const small = settings({ page: "custom", pageW: 100, pageH: 150, columns: 1, rows: 1, flip: "hand", backOffsetY: 0.7 });
    const said = texts(calibrationPages(small, "2026-12-13")[1]!.ops).map((t) => t.text);
    expect(said.join(" ")).toContain("Backs down 0.70 mm");
  });

  it("prints with the corrections on by default, or raw with them off, and says which", () => {
    const set = { backRotate: 0.35, backOffsetX: 0.6, backOffsetY: -0.4 };
    const on = hand(set);
    expect(on.calibrationCorrected).toBe(true);
    const off = hand({ ...set, calibrationCorrected: false });
    const [frontOn, backOn] = calibrationPages(on);
    const [frontOff, backOff] = calibrationPages(off);
    expect(backOn!.rotate).toBe(0.35);
    expect(backOff!.rotate).toBeUndefined();
    // Raw: drawn where the backs print with no corrections at all.
    for (const k of calibrationScales(off)) expect(k.drawn).toEqual(k.zero);
    for (const k of calibrationScales(on)) expect(k.drawn.x - k.zero.x).toBeCloseTo(0.6, 9);
    const all = (ops: PdfOp[]) => texts(ops).map((t) => t.text).join(" ");
    expect(all(frontOn!.ops)).toContain("Calibration sheet (corrections on)");
    expect(all(frontOff!.ops)).toContain("Calibration sheet (raw, corrections off)");
    expect(all(backOn!.ops)).toContain("Back printed with corrections on: Turn the backs 0.35°, Backs right 0.60 mm, Backs down -0.40 mm");
    expect(all(backOff!.ops)).toContain("Back printed raw, corrections off (Turn the backs 0.00°, Backs right 0.00 mm, Backs down 0.00 mm)");
    // A setting kept like any other, and the sheet's pointers don't move with it.
    expect(cleanSettings({ calibrationCorrected: false }).calibrationCorrected).toBe(false);
    expect(cleanSettings({}).calibrationCorrected).toBe(true);
    expect(calibrationScales(off).map((k) => k.pointer)).toEqual(calibrationScales(on).map((k) => k.pointer));
  });

  it("reads 0 on a corrected sheet when the corrections are right, and the whole fix on a raw one", () => {
    const set = { backRotate: 0.35, backOffsetX: 0.6, backOffsetY: -0.4 };
    // A printer that needs exactly these corrections: after turning the back page by θ and moving it by o, it turns it back by θ and moves it back by o.
    const printer = { turn: -set.backRotate, x: -set.backOffsetX, y: -set.backOffsetY };

    const on = hand(set);
    const zero = readingsFor(on, printer);
    for (const v of zero) expect(Math.abs(v)).toBeLessThan(1e-9);
    const fixOn = readCalibration(on, zero);
    if (typeof fixOn === "string") throw new Error(fixOn);
    expect(fixOn.next).toEqual(set);
    expect(fixOn.spread).toBeLessThan(0.01);
    expect(Math.abs(fixOn.turn)).toBeLessThan(0.01);

    const off = hand({ ...set, calibrationCorrected: false });
    const whole = readingsFor(off, printer);
    expect(Math.max(...whole.map(Math.abs))).toBeGreaterThan(0.5);
    const fixOff = readCalibration(off, whole);
    if (typeof fixOff === "string") throw new Error(fixOff);
    // From 0, not from the settings: the whole fix.
    expect(fixOff.turn).toBeCloseTo(0.35, 2);
    expect(fixOff.next).toEqual(set);
  });

  it("says when a correction is past what the settings allow", () => {
    const s = hand({ backRotate: 2.9 });
    const fix = readCalibration(s, readingsFor(hand(), { turn: -0.5, x: 0, y: 0 }));
    if (typeof fix === "string") throw new Error(fix);
    expect(fix.clamped).toBe(true);
    expect(fix.next.backRotate).toBe(3);
  });
});

describe("the cut test on the calibration sheet", () => {
  const layouts: [string, PrintSettings][] = [
    ["Silhouette Card Maker, same end first", scmSettings({ ...DEFAULT_SETTINGS, flip: "hand-same", backRotate: 0.1, backOffsetX: 0.4, backOffsetY: -0.4 })],
    ["Silhouette Card Maker, long edge", scmSettings({ ...DEFAULT_SETTINGS, flip: "long" })],
    ["my own marks", hand({ registration: "silhouette" })],
    ["no marks", settings({ flip: "hand-same" })],
    ["A4, short edge", settings({ page: "a4", pageW: 210, pageH: 297, flip: "short" })],
  ];

  /** Across or down, or turned with the back page's gauges: a scale's line, not a piece of a corner's curve (2° or more off). */
  const straight = (o: Extract<PdfOp, { op: "line" }>) => {
    const [dx, dy] = [Math.abs(o.x1 - o.x2), Math.abs(o.y1 - o.y2)];
    return Math.min(dx, dy) < 0.02 * Math.max(dx, dy);
  };

  it("curves every card's corners as its cut file does, with lines 0.5 mm apart round the red one", () => {
    for (const [name, s] of layouts) {
      const g = grid(s);
      const r = cutRadius(s);
      expect(r).toBeGreaterThan(2);
      calibrationPages(s).forEach((page, side) => {
        const curves = page.ops.flatMap((o) => (o.op === "line" && !straight(o) ? [{ red: o.color[0] > 0.8, x: (o.x1 + o.x2) / 2 / PT, y: g.pageH - (o.y1 + o.y2) / 2 / PT }] : []));
        let used = 0;
        for (let slot = 0; slot < g.perPage; slot++) {
          const t = trimOf(side ? backCell(g, s, slot) : frontCell(g, s, slot), s);
          for (const [sx, sy] of [[-1, -1], [1, -1], [1, 1], [-1, 1]] as const) {
            const c = { x: sx < 0 ? t.x + r : t.x + t.w - r, y: sy < 0 ? t.y + r : t.y + t.h - r };
            // Inside the card's own corner square, so a neighbour's never lands on it.
            const own = curves.filter((p) => (p.x - c.x) * sx > 0 && (p.y - c.y) * sy > 0 && Math.abs(p.x - c.x) < r + 0.01 && Math.abs(p.y - c.y) < r + 0.01);
            used += own.length;
            const off = own.map((p) => ({ ...p, off: Math.hypot(p.x - c.x, p.y - c.y) - r }));
            const lines = new Set(off.map((p) => Math.round(p.off * 2) / 2));
            expect([...lines].sort((a, b) => a - b), `${name}, side ${side}, card ${slot}`).toEqual([-1, -0.5, 0, 0.5, 1]);
            for (const p of off) {
              expect(Math.abs(p.off - Math.round(p.off * 2) / 2)).toBeLessThan(0.02);
              expect(p.red).toBe(Math.abs(p.off) < 0.1);
            }
          }
        }
        expect(used).toBe(curves.length);
      });
    }
    // Square cuts have square corners.
    const square = hand({ registration: "silhouette", roundCorners: false });
    for (const page of calibrationPages(square)) expect(page.ops.filter((o) => o.op === "line" && !straight(o))).toEqual([]);
  });

  it("has a red 0 line on every card's edges, front and back, where the cut should cross it", () => {
    for (const [name, s] of layouts) {
      const g = grid(s);
      const [front, back] = calibrationPages(s);
      const reds = (ops: PdfOp[]) => ops.filter((o): o is Extract<PdfOp, { op: "line" }> => o.op === "line" && straight(o) && o.color[0] > 0.8 && o.color[1] < 0.1);
      const mids = (ops: PdfOp[]) => reds(ops).map((l) => ({ x: (l.x1 + l.x2) / 2 / PT, y: g.pageH - (l.y1 + l.y2) / 2 / PT }));
      const fronts = cutTestScales(s).filter((k) => !k.underNote);
      const backs = backEdgeScales(s);
      const at = (ps: Pt[], p: Pt) => ps.some((q) => Math.hypot(q.x - p.x, q.y - p.y) < 1e-6);
      expect(reds(front!.ops), name).toHaveLength(fronts.length);
      expect(reds(back!.ops), name).toHaveLength(backs.length);
      for (const k of fronts) expect(at(mids(front!.ops), k.at)).toBe(true);
      for (const k of backs) expect(at(mids(back!.ops), k.at)).toBe(true);
      // At least three edges of every card on each side: the turn-over note may cover one.
      for (let slot = 0; slot < g.perPage; slot++) {
        expect(fronts.filter((k) => k.slot === slot).length, `${name}, front ${slot}`).toBeGreaterThanOrEqual(3);
        expect(backs.filter((k) => k.slot === slot).length, `${name}, back ${slot}`).toBeGreaterThanOrEqual(3);
      }
      // Each on the card's own edge.
      for (const k of backs) {
        const t = trimOf(backCell(g, s, k.slot), s);
        expect(k.reads === "x" ? k.at.x : k.at.y).toBeCloseTo(k.edge === "left" ? t.x : k.edge === "right" ? t.x + t.w : k.edge === "top" ? t.y : t.y + t.h, 9);
      }
    }
  });

  it("keeps everything else off the edge scales, and off the marks", () => {
    for (const [name, s] of layouts) {
      const g = grid(s);
      const pages = calibrationPages(s, "2026-12-27", { profile: "Thin glossy", at: "18:10", build: "abc1234" });
      const own = [cutTestScales(s).filter((k) => !k.underNote), backEdgeScales(s)];
      const { marks } = registrationMarks(g, s);
      pages.forEach((page, i) => {
        const inside = (r: Rect, b: Rect) => r.x >= b.x - 0.01 && r.y >= b.y - 0.01 && r.x + r.w <= b.x + b.w + 0.01 && r.y + r.h <= b.y + b.h + 0.01;
        for (const o of page.ops) {
          if (o.op !== "text" && o.op !== "line" && o.op !== "poly") continue;
          const ps = o.op === "poly" ? o.points.map(([x, y]) => ({ x: x / PT, y: g.pageH - y / PT })) : o.op === "line" ? [{ x: o.x1 / PT, y: g.pageH - o.y1 / PT }, { x: o.x2 / PT, y: g.pageH - o.y2 / PT }] : [];
          const [xs, ys] = [ps.map((p) => p.x), ps.map((p) => p.y)];
          const r = o.op === "text" ? textBox(g, o) : { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs) + 0.001, h: Math.max(...ys) - Math.min(...ys) + 0.001 };
          const mine = own[i]!.filter((k) => inside(r, k.box));
          const said = `${name}, page ${i + 1}: ${o.op === "text" ? o.text : o.op} at ${r.x.toFixed(1)}, ${r.y.toFixed(1)}`;
          // Outlines are cut off right at a scale's box.
          const hit = (b: Rect) => overlaps(r, { x: b.x + 0.02, y: b.y + 0.02, w: b.w - 0.04, h: b.h - 0.04 });
          if (!mine.length) for (const k of own[i]!) expect(hit(k.box), said).toBe(false);
          if (i === 0) for (const m of marks) expect(overlaps(r, m), said).toBe(false);
        }
      });
    }
  });

  it("reads the back alignment off the cut sheet's back edges, whatever the cut missed by", () => {
    for (const s of [...layouts.map(([, x]) => x), scmSettings({ ...DEFAULT_SETTINGS, flip: "hand", backRotate: 0.3, backOffsetX: -0.5, calibrationCorrected: false })]) {
      const g = grid(s);
      const c = { x: g.pageW / 2, y: g.pageH / 2 };
      const error = { turn: -0.2, x: 0.5, y: -0.7 };
      const cutError = { turn: 0.15, x: 0.35, y: -0.6 };
      const printed = (p: Pt) => {
        const q = turn(turn(p, c, calibrationSheetSettings(s).backRotate), c, error.turn);
        return { x: q.x + error.x, y: q.y + error.y };
      };
      const cut = (p: Pt) => {
        const q = turn(p, c, cutError.turn);
        return { x: q.x + cutError.x, y: q.y + cutError.y };
      };
      const fronts = cutTestScales(s);
      const frontReads = fronts.map((k) => cut(k.at)[k.reads] - k.at[k.reads]);
      const fit = readCutTest(s, frontReads, fronts);
      if (typeof fit === "string") throw new Error(fit);
      const backs = backEdgeScales(s);
      const backReads = backs.map((k) => throughSheet(g, cut(throughSheet(g, k.zero)))[k.reads] - printed(k.at)[k.reads]);
      const fix = readBackEdges(s, { fit, readings: frontReads, scales: fronts }, backReads, backs);
      if (typeof fix === "string") throw new Error(fix);
      // The same settings the sheet read against a light gives.
      const light = readCalibration(s, readingsFor(s, error));
      if (typeof light === "string") throw new Error(light);
      expect(fix.says.backRotate).toBeCloseTo(light.says.backRotate, 1);
      expect(Math.abs(fix.says.backOffsetX - light.says.backOffsetX)).toBeLessThan(0.02);
      expect(Math.abs(fix.says.backOffsetY - light.says.backOffsetY)).toBeLessThan(0.02);
      expect(fix.spread).toBeLessThan(0.02);
      // From a few cards' fronts, off to one side of the page, the turn is still taken off at the right places.
      const inPart = (slot: number) => slot % g.cols < g.cols - 1 && Math.floor(slot / g.cols) < Math.max(2, g.rows - 1);
      const some = frontReads.map((v, i) => (inPart(fronts[i]!.slot) ? v : null));
      const partFit = readCutTest(s, some, fronts);
      if (typeof partFit === "string") throw new Error(partFit);
      const part = readBackEdges(s, { fit: partFit, readings: some, scales: fronts }, backReads, backs);
      if (typeof part === "string") throw new Error(part);
      expect(Math.hypot(part.says.backOffsetX - light.says.backOffsetX, part.says.backOffsetY - light.says.backOffsetY)).toBeLessThan(0.05);
      // One card's fronts can't say how the whole cut is turned: 0.1 mm misread there is most of one across the page.
      const one = frontReads.map((v, i) => (fronts[i]!.slot === 0 ? v : null));
      const oneFit = readCutTest(s, one, fronts);
      if (typeof oneFit === "string") throw new Error(oneFit);
      expect(readBackEdges(s, { fit: oneFit, readings: one, scales: fronts }, backReads, backs)).toContain("opposite corners");
      // A side of one corner's card and the top of the other's: they span the sheet, but a turn would pass for a shift.
      const pair = [fronts.findIndex((k) => k.slot === 0 && k.reads === "x"), fronts.findIndex((k) => k.slot === g.perPage - 1 && k.edge === "bottom")];
      const two = frontReads.map((v, i) => (pair.includes(i) ? v : null));
      const twoFit = readCutTest(s, two, fronts);
      if (typeof twoFit === "string") throw new Error(twoFit);
      expect(twoFit.used).toBe(2);
      expect(twoFit.covers).toBe(true);
      expect(readBackEdges(s, { fit: twoFit, readings: two, scales: fronts }, backReads, backs)).toContain("turned cut");
    }
  });

  it("reads the backs of a one-card sheet, whose scales can't tell a turn, once they're all read", () => {
    const base = settings({ ...DEFAULT_SETTINGS, flip: "hand" });
    const s = { ...base, skip: Array.from({ length: grid(base).perPage }, (_, i) => i).filter((i) => i !== 4) };
    const fronts = cutTestScales(s);
    const backs = backEdgeScales(s);
    const reads = fronts.map((k) => (k.reads === "x" ? 0.3 : -0.2));
    const say = (r: (number | null)[]) => {
      const fit = readCutTest(s, r, fronts);
      if (typeof fit === "string") throw new Error(fit);
      return readBackEdges(s, { fit, readings: r, scales: fronts }, backs.map(() => 0.1), backs);
    };
    expect(typeof say(reads)).toBe("object");
    expect(typeof say(reads.map((v, i) => (i === 0 ? null : v)))).toBe("string");
  });

  it("always says what both sides were printed with, on small cards and nearly empty sheets too", () => {
    const base = { ...DEFAULT_SETTINGS, flip: "hand" as const, backRotate: 0.2, backOffsetX: 0.4, backOffsetY: -0.3 };
    const made: [string, PrintSettings][] = [
      ["30 x 45 on A4", settings({ ...base, page: "a4", pageW: 210, pageH: 297, card: "custom", cardW: 30, cardH: 45 })],
      ["30 x 45 raw", settings({ ...base, page: "a4", pageW: 210, pageH: 297, card: "custom", cardW: 30, cardH: 45, calibrationCorrected: false })],
      ["35 x 50 landscape", settings({ ...base, landscape: true, card: "custom", cardW: 35, cardH: 50 })],
      ...[1, 2].flatMap((n): [string, PrintSettings][] =>
        (["none", "silhouette", "scm"] as const).map((registration) => {
          const s = registration === "scm" ? scmSettings({ ...base, registration, scmMarks: 4 }) : settings({ ...base, registration });
          return [`${n} left, ${registration}`, { ...s, cutShiftY: -0.6, skip: Array.from({ length: grid(s).perPage - n }, (_, i) => i + n) }];
        }),
      ),
    ];
    for (const [name, s] of made) {
      const [front, back] = calibrationPages(s, "2026-12-27").map((p) => texts(p.ops).map((t) => t.text).join(" ")) as [string, string];
      expect(front, name).toContain("Calibration sheet (");
      if (s.registration !== "none") expect(front, name).toMatch(/Cut landed (right 0.00 mm, down -0.60|R\+?0.00 D-0.60)/);
      if (s.calibrationCorrected) expect(back, name).toMatch(/0\.20?°/);
      else expect(back, name).toMatch(/orrections off/);
      // Nothing prints over a scale that is there.
      if (s.registration === "none") expect(front + back, name).not.toContain("Layout -> Cutter in a project");
    }
  });
});

describe("paper-edge gauges", () => {
  /** The gauges' own labels: 6 pt, within 8 mm of the paper's edge (the scales' L, R, U and D are on the cards). */
  const gauges = (page: PdfOp[], g = grid(hand())) =>
    texts(page).filter((t) => {
      if (t.size !== 6 || !/^([A-Z]+|\d+)$/.test(t.text)) return false;
      const r = textBox(g, t);
      return Math.min(r.x, r.y, g.pageW - r.x - r.w, g.pageH - r.y - r.h) < 8;
    });

  it("are numbered on the front and lettered on the back, 4 mm in, clear of the label, the feed note and the cards", () => {
    for (const s of [hand(), settings({ page: "a4", pageW: 210, pageH: 297 }), hand({ landscape: true }), scmSettings({ ...DEFAULT_SETTINGS, flip: "hand" })]) {
      const g = grid(s);
      const [front, back] = calibrationPages(s);
      const f = gauges(front!.ops, g);
      const b = gauges(back!.ops, g);
      expect(f.length).toBeGreaterThanOrEqual(2);
      expect(f.map((t) => t.text)).toEqual(f.map((_, i) => String(i + 1)));
      // The reader works out the very gauges the sheet prints, whatever its label says.
      const made = gauges(calibrationPages(s, "27 Dec 2026", { changedFrom: "A long profile name for a paper", at: "12:34", build: "abcdef1" })[0]!.ops, g);
      const worked = calibrationFrontGauges(s);
      expect(worked.map((x) => x.label)).toEqual(f.map((t) => t.text));
      expect(made.map((t) => [t.text, t.x, t.y])).toEqual(f.map((t) => [t.text, t.x, t.y]));
      expect(b.map((t) => t.text)).toEqual(b.map((_, i) => String.fromCharCode(65 + i)));
      // Clear of the front's label and feed note, and of every card.
      const keep = texts(front!.ops)
        .filter((t) => t.size === 7 || t.text.startsWith("PAGE 2"))
        .map((t) => textBox(g, t));
      expect(keep.length).toBeGreaterThan(0);
      // The gauges' lines (4 mm long, near the paper's edge; the cards' outlines are long and grey, their corners curved) and labels.
      const near = (x: number, y: number) => Math.min(x, y, g.pageW - x, g.pageH - y) < PAPER_GAP + 3;
      const gaugeInk = front!.ops.filter(
        (o): o is Extract<PdfOp, { op: "line" | "text" }> =>
          (o.op === "line" && (Math.abs(o.x1 - o.x2) < 1e-6 || Math.abs(o.y1 - o.y2) < 1e-6) && Math.hypot(o.x2 - o.x1, o.y2 - o.y1) / PT < 4.1 && near(o.x1 / PT, g.pageH - o.y1 / PT)) || (o.op === "text" && f.includes(o)),
      );
      expect(gaugeInk.length).toBeGreaterThan(f.length * 7);
      for (const o of gaugeInk) {
        const r = o.op === "text" ? textBox(g, o) : { x: Math.min(o.x1, o.x2) / PT, y: g.pageH - Math.max(o.y1, o.y2) / PT, w: Math.abs(o.x2 - o.x1) / PT, h: Math.abs(o.y2 - o.y1) / PT };
        for (const k of keep) expect(overlaps(r, k)).toBe(false);
        for (let slot = 0; slot < g.perPage; slot++) expect(overlaps(r, trimOf(frontCell(g, s, slot), s))).toBe(false);
      }
    }
  });

  it("print square to the paper on a turned back", () => {
    const s = hand({ backRotate: 1 });
    const g = grid(s);
    const [, back] = calibrationPages(s);
    const c = { x: g.pageW / 2, y: g.pageH / 2 };
    // The blue lines at the paper's edges: once the page turns them, they run straight along the paper 4 mm in.
    const blue = back!.ops.filter((o): o is Extract<PdfOp, { op: "line" }> => o.op === "line" && o.color[2] > 0.9 && o.color[0] === 0);
    const edgeLines = blue
      .map((l) => [turn({ x: l.x1 / PT, y: g.pageH - l.y1 / PT }, c, 1), turn({ x: l.x2 / PT, y: g.pageH - l.y2 / PT }, c, 1)] as const)
      .filter(([a]) => Math.min(a.x, a.y, g.pageW - a.x, g.pageH - a.y) < PAPER_GAP + 0.5);
    expect(edgeLines.length).toBeGreaterThanOrEqual(2);
    for (const [a, b] of edgeLines) {
      const gap = Math.min(a.x, a.y, g.pageW - a.x, g.pageH - a.y);
      expect(gap).toBeCloseTo(PAPER_GAP, 6);
      expect(Math.min(b.x, b.y, g.pageW - b.x, g.pageH - b.y)).toBeCloseTo(PAPER_GAP, 6);
    }
  });
});

describe("calibration readings as typed", () => {
  it("takes R/L/D/U with a number, or a signed number", () => {
    const p = (t: string) => parseCalibrationReading(t)?.value ?? null;
    expect(["R 0.5", "l0.3", "D0.2", "U .1", "0.4 R", "−0.3", "-0.3", "+0.2", "0,4", "0.5 mm", "0", ""].map(p)).toEqual([0.5, -0.3, 0.2, -0.1, 0.4, -0.3, -0.3, 0.2, 0.4, 0.5, 0, null]);
    for (const bad of ["R L 1", "x", "R -0.5", "1.2.3", "R", "-"]) expect(parseCalibrationReading(bad)).toBeNull();
    const top: Pick<CalibrationScale, "reads"> = { reads: "x" };
    const side: Pick<CalibrationScale, "reads"> = { reads: "y" };
    expect(readingFits(top, parseCalibrationReading("R 0.5")!)).toBe(true);
    expect(readingFits(top, parseCalibrationReading("D 0.5")!)).toBe(false);
    expect(readingFits(side, parseCalibrationReading("U 0.5")!)).toBe(true);
    expect(readingFits(side, parseCalibrationReading("L 0.5")!)).toBe(false);
    expect(readingFits(side, parseCalibrationReading("-0.5")!)).toBe(true);
  });
});

describe("calibration log", () => {
  const rec = (r: number, x: number, y: number) => ({
    date: "2026-12-14",
    printedWith: { backRotate: 0.35, backOffsetX: 0, backOffsetY: -0.9, corrected: true },
    readings: { "1-top": 0.2 },
    says: { backRotate: r, backOffsetX: x, backOffsetY: y },
    spread: 0.05,
  });

  it("keeps good records, drops broken ones and keeps the newest hundred", () => {
    const log = cleanCalibrationLog([rec(0.3, 0.1, -1), { date: "x" }, "junk", null, { ...rec(0.2, 0, 0), readings: { "0-top": 0.3, bad: 1, "1-left": "2", "2-right": 0.4 }, note: "  ok  ", skip: true, id: "a b" }]);
    expect(log).toHaveLength(2);
    expect(log[1]).toEqual({ ...rec(0.2, 0, 0), readings: { "0-top": 0.3, "2-right": 0.4 }, note: "ok", skip: true });
    expect(cleanCalibrationLog(undefined)).toEqual([]);
    const many = cleanCalibrationLog(Array.from({ length: 130 }, (_, i) => ({ ...rec(0, 0, i), id: `r${i}` })));
    expect(many).toHaveLength(100);
    expect(many[0]!.id).toBe("r30");
  });

  it("averages the sheets it uses, rounded as the settings are, and says whether they agree", () => {
    expect(calibrationSummary([])).toBeNull();
    const close = calibrationSummary([rec(0.3, 0.2, -1.4), rec(0.28, 0.25, -1.35)])!;
    expect(close.agree).toBe(true);
    expect(close.average).toEqual({ backRotate: 0.3, backOffsetX: 0.2, backOffsetY: -1.4 });
    expect(calibrationSummary([rec(0, 0.4, 0), rec(0, 0.1, 0)])!.agree).toBe(true);
    // Card Maker's four Christmas-card sheets (13 and 14 Dec 2026): they don't agree, and their average is what printed right.
    const four = [rec(0.35976888104623544, -0.25, -0.325), rec(0.3429539901067711, 0.23253689282152962, -1.3625368928215296), rec(0.222106696048238, 0.16450894332069094, -1.4375), rec(0.40117886843235184, -0.15247226614262044, -0.6503531808775173)];
    const all = calibrationSummary(four)!;
    expect(all.sheets).toBe(4);
    expect(all.agree).toBe(false);
    expect(all.average).toEqual({ backRotate: 0.35, backOffsetX: 0, backOffsetY: -0.9 });
    expect(all.range.backOffsetY).toBeCloseTo(1.1125, 4);
    expect(tooFarApart(all)).toBe(false);
    const skipped = calibrationSummary([{ ...four[0]!, skip: true }, ...four.slice(1)])!;
    expect(skipped.sheets).toBe(3);
    expect(calibrationSummary([{ ...four[0]!, skip: true }])).toBeNull();
  });

  it("says when two sheets sat in different places in the feeder, so their average fits neither", () => {
    const apart = (x: number, y: number) => tooFarApart(calibrationSummary([rec(0, 0, -1.93), rec(0, x, -1.93 + y)])!);
    expect(apart(0, 1.75)).toBe(true);
    expect(apart(-1.6, 0)).toBe(true);
    expect(apart(1.5, 1.5)).toBe(false);
    expect(tooFarApart(calibrationSummary([rec(0, 0, -1.93)])!)).toBe(false);
  });

  it("records a sheet with what it was printed with and what it says", () => {
    const s = cleanSettings({ ...DEFAULT_SETTINGS, flip: "hand", backRotate: 0.2, backOffsetX: 0.4 });
    const scales = calibrationScales(s);
    const readings = scales.map((k) => (k.reads === "x" ? 0.5 : 0));
    const fix = readCalibration(s, readings, scales);
    if (typeof fix === "string") throw new Error(fix);
    const r = calibrationRecord(s, readings, fix, "2026-12-14", "sheet-1", scales);
    expect(r.printedWith).toEqual({ backRotate: 0.2, backOffsetX: 0.4, backOffsetY: 0, corrected: true });
    expect(r.says.backOffsetX).toBeCloseTo(0.9, 6);
    expect(r.says.backRotate).toBeCloseTo(0.2, 6);
    expect(Object.keys(r.readings)).toHaveLength(scales.length);
    expect(r.readings[`${scales[0]!.card}-${scales[0]!.edge}`]).toBe(readings[0]);
    // A raw sheet was printed with nothing: what it says is the whole fix.
    const raw = calibrationRecord({ ...s, calibrationCorrected: false }, readings, fix, "2026-12-14", "sheet-2", scales, "Koala DS Matte 250g");
    expect(raw.printedWith).toEqual({ backRotate: 0, backOffsetX: 0, backOffsetY: 0, corrected: false });
    expect(raw.paper).toBe("Koala DS Matte 250g");
    expect(cleanCalibrationLog([r, raw])).toEqual([r, raw]);
    expect(r.fed).toEqual({ flip: "hand", landscape: false });
  });

  it("matches a sheet to the way the settings feed, and an old one to every way but same end first", () => {
    const portrait = { ...rec(0, 0, 0), fed: { flip: "hand" as const, landscape: false } };
    expect(fedLike(portrait, { flip: "hand", landscape: false })).toBe(true);
    expect(fedLike(portrait, { flip: "hand", landscape: true })).toBe(false);
    expect(fedLike(portrait, { flip: "hand-same", landscape: false })).toBe(false);
    expect(fedLike(rec(0, 0, 0), { flip: "hand", landscape: true })).toBe(true);
    expect(fedLike(rec(0, 0, 0), { flip: "hand-same", landscape: false })).toBe(false);
    expect(cleanCalibrationLog([{ ...portrait, fed: { flip: "sideways", landscape: false } }])[0]!.fed).toBeUndefined();
  });
});
