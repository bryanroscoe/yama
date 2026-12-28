import { describe, expect, it } from "vitest";
import {
  CUT_BEND,
  CUT_MISFIT,
  CUT_OUTLIER,
  cleanCutLog,
  cutRadius,
  cutRecordFits,
  cutScaleKey,
  cutSummary,
  cutTestGauges,
  cutTestPages,
  cutTestRecord,
  cutTestScales,
  DEFAULT_SETTINGS,
  fitCut,
  frontCell,
  grid,
  PAPER_GAP,
  readCutTest,
  readCutTestGauges,
  readPaperGauges,
  scmSettings,
  trimOf,
  type CutRecord,
  type CutTestScale,
  type PdfOp,
  type PrintSettings,
} from "./index";

// Bryan's Thin glossy layout: SCM Letter landscape, 4 × 2, hand-flipped, Electrostatic mat.
const hellsing: PrintSettings = scmSettings({ ...DEFAULT_SETTINGS, registration: "scm", landscape: true, flip: "hand", cutMat: "electrostatic", cutShiftY: -0.6 });

/** What a cut moved (tx, ty), turned `deg` clockwise about the page's middle and stretched (kx, ky, fractions) reads on each scale. */
function cutReads(s: PrintSettings, scales: CutTestScale[], t: { x: number; y: number }, deg = 0, k = { x: 0, y: 0 }) {
  const g = grid(s);
  const a = (deg * Math.PI) / 180;
  return scales.map((sc) => {
    const [rx, ry] = [sc.at.x - g.pageW / 2, sc.at.y - g.pageH / 2];
    return sc.reads === "x" ? t.x - a * ry + k.x * rx : t.y + a * rx + k.y * ry;
  });
}

describe("the cut test sheet's scales", () => {
  it("puts four numbered scales on every card, each where the sheet draws its red 0", () => {
    const scales = cutTestScales(hellsing);
    const g = grid(hellsing);
    expect(scales).toHaveLength(g.perPage * 4);
    expect(new Set(scales.map(cutScaleKey)).size).toBe(scales.length);
    expect(scales.slice(0, 4).map(cutScaleKey)).toEqual(["1-top", "1-bottom", "1-left", "1-right"]);
    const [page] = cutTestPages(hellsing, undefined, "2026-12-27");
    const reds = page!.ops.filter((o): o is Extract<PdfOp, { op: "line" }> => o.op === "line" && o.color[0] > 0.8 && o.color[1] < 0.2);
    const mm = (v: number) => (v * 25.4) / 72;
    for (const k of scales) {
      const drawn = reds.some((l) =>
        k.reads === "x"
          ? Math.abs(mm(l.x1) - k.at.x) < 1e-6 && Math.abs(mm(l.x2) - k.at.x) < 1e-6 && Math.abs(g.pageH - (mm(l.y1) + mm(l.y2)) / 2 - k.at.y) < 1e-6
          : Math.abs(g.pageH - mm(l.y1) - k.at.y) < 1e-6 && Math.abs((mm(l.x1) + mm(l.x2)) / 2 - k.at.x) < 1e-6,
      );
      expect(drawn, cutScaleKey(k)).toBe(true);
    }
    // Each card's number, in grey, and the lettered paper gauges.
    const texts = page!.ops.filter((o): o is Extract<PdfOp, { op: "text" }> => o.op === "text");
    for (let n = 1; n <= g.perPage; n++) expect(texts.some((t) => t.text === String(n) && t.size > 6)).toBe(true);
    const gauges = cutTestGauges(hellsing);
    expect(gauges.length).toBeGreaterThanOrEqual(4);
    expect(gauges.map((x) => x.label)).toEqual(gauges.map((_, i) => String.fromCharCode(65 + i)));
    for (const x of gauges) expect(texts.some((t) => t.text === x.label && t.size === 6)).toBe(true);
  });

  it("draws each card's corners as they are cut, with lines round them, and says how to read them", () => {
    const g = grid(hellsing);
    const r = cutRadius(hellsing);
    const mm = (v: number) => (v * 25.4) / 72;
    const [page] = cutTestPages(hellsing, undefined, "2026-12-27");
    const curved = (ops: PdfOp[]) =>
      ops.flatMap((o) => (o.op === "line" && Math.abs(o.x1 - o.x2) > 1e-6 && Math.abs(o.y1 - o.y2) > 1e-6 ? [{ red: o.color[0] > 0.8, x: mm(o.x1 + o.x2) / 2, y: g.pageH - mm(o.y1 + o.y2) / 2 }] : []));
    const pieces = curved(page!.ops);
    for (let slot = 0; slot < g.perPage; slot++) {
      const t = trimOf(frontCell(g, hellsing, slot), hellsing);
      for (const [x, y] of [[t.x, t.y], [t.x + t.w, t.y], [t.x, t.y + t.h], [t.x + t.w, t.y + t.h]] as const) {
        const c = { x: x === t.x ? x + r : x - r, y: y === t.y ? y + r : y - r };
        const own = pieces.filter((p) => (p.x - c.x) * (x - c.x) > 0 && (p.y - c.y) * (y - c.y) > 0 && Math.abs(p.x - c.x) < r + 0.01 && Math.abs(p.y - c.y) < r + 0.01);
        const off = own.map((p) => ({ red: p.red, by: Math.hypot(p.x - c.x, p.y - c.y) - r }));
        expect([...new Set(off.map((p) => Math.round(p.by * 2) / 2))].sort((a, b) => a - b), `card ${slot + 1}`).toEqual([-1, -0.5, 0, 0.5, 1]);
        for (const p of off) expect(p.red).toBe(Math.abs(p.by) < 0.1);
      }
    }
    const words = (s: PrintSettings) => cutTestPages(s, undefined, "2026-12-27")[0]!.ops.flatMap((o) => (o.op === "text" ? [o.text] : [])).join(" ");
    expect(words(hellsing)).toContain("the cut should follow the red curve");
    const square: PrintSettings = { ...DEFAULT_SETTINGS, registration: "silhouette", roundCorners: false };
    expect(curved(cutTestPages(square, undefined, "2026-12-27")[0]!.ops)).toEqual([]);
    expect(words(square)).not.toContain("red curve");
  });

  it("numbers a card by its place on the full sheet, whichever slots are cut, and letters the gauges the same", () => {
    const scales = cutTestScales(hellsing, [2, 5]);
    expect([...new Set(scales.map((k) => `${k.card}:${k.slot}`))]).toEqual(["3:2", "6:5"]);
    // Ten cards on a borderless SCM Letter sheet: page two holds one or two of them, and its
    // numbers and letters are the full sheet's, so the reader finds them where they were drawn.
    const borderless = scmSettings({ ...DEFAULT_SETTINGS, registration: "scm", scmBorderless: true });
    for (const s of [hellsing, borderless]) {
      const wordsOf = (slots?: number[]) => cutTestPages(s, slots, "2026-12-27")[0]!.ops.filter((o): o is Extract<PdfOp, { op: "text" }> => o.op === "text");
      const part = wordsOf([1]);
      expect(part.some((t) => t.text === "2" && t.size > 6)).toBe(true);
      expect(part.some((t) => t.text === "1" && t.size > 6)).toBe(false);
      const letters = (ops: typeof part) => ops.filter((t) => /^[A-Z]$/.test(t.text) && t.size === 6).map((t) => `${t.text}@${t.x.toFixed(3)},${t.y.toFixed(3)}`);
      expect(letters(part)).toEqual(letters(wordsOf()));
      expect(letters(part)).toHaveLength(cutTestGauges(s).length);
      expect(letters(wordsOf([0])).length).toBeGreaterThan(0);
      expect(cutTestGauges({ ...s, skip: [0] })).toEqual(cutTestGauges(s));
    }
    const plain: PrintSettings = { ...DEFAULT_SETTINGS, registration: "silhouette" };
    // A tight Letter 3 × 3 has no room at the top and bottom, but its sides take gauges.
    const gauges = cutTestGauges(plain);
    expect(gauges.length).toBeGreaterThan(0);
    expect(gauges.every((x) => x.edge === "left" || x.edge === "right")).toBe(true);
  });
});

describe("reading a cut", () => {
  const scales = cutTestScales(hellsing);

  it("reads a plain shift as the Cut offset to add, with nothing an offset can't cancel", () => {
    const fit = readCutTest(hellsing, cutReads(hellsing, scales, { x: 0.3, y: -0.05 }), scales);
    if (typeof fit === "string") throw new Error(fit);
    expect(fit.model).toBe("full");
    expect(fit.shift.x).toBeCloseTo(0.3, 9);
    expect(fit.shift.y).toBeCloseTo(-0.05, 9);
    expect(fit.turn).toBeCloseTo(0, 9);
    expect(fit.bend).toBeCloseTo(0, 9);
    expect(fit.spread).toBeCloseTo(0, 9);
    // Added to the offset the sheet was cut with (−0.6 down already in its file).
    expect(fit.next).toEqual({ cutShiftX: 0.3, cutShiftY: -0.65 });
    expect(fit.says.cutShiftY).toBeCloseTo(-0.65, 9);
  });

  it("tells a turn and a stretch from a shift", () => {
    const turned = readCutTest(hellsing, cutReads(hellsing, scales, { x: 0, y: 0 }, 0.25), scales);
    if (typeof turned === "string") throw new Error(turned);
    expect(turned.turn).toBeCloseTo(0.25, 6);
    expect(turned.bend).toBeGreaterThan(CUT_BEND);
    expect(Math.hypot(turned.shift.x, turned.shift.y)).toBeLessThan(0.01);
    const stretched = readCutTest(hellsing, cutReads(hellsing, scales, { x: 0.1, y: 0 }, 0, { x: 0.004, y: -0.003 }), scales);
    if (typeof stretched === "string") throw new Error(stretched);
    expect(stretched.stretch.x).toBeCloseTo(0.4, 6);
    expect(stretched.stretch.y).toBeCloseTo(-0.3, 6);
    expect(stretched.turn).toBeCloseTo(0, 6);
    // What's left after the offset is the stretch's, not a misread.
    expect(stretched.spread).toBeCloseTo(0, 6);
    expect(stretched.left).toBeGreaterThan(0.1);
  });

  it("points at a misread and falls back when the readings can't pin a turn down", () => {
    const reads: (number | null)[] = cutReads(hellsing, scales, { x: 0.2, y: 0.2 });
    reads[5] = -0.8; // an L typed for an R
    const fit = readCutTest(hellsing, reads, scales);
    if (typeof fit === "string") throw new Error(fit);
    expect(fit.worst.index).toBe(5);
    // Two readings: a shift alone, unchecked.
    const two = scales.map((k, i) => (i === 0 || i === 2 ? 0.4 : null));
    const shift = readCutTest(hellsing, two, scales);
    if (typeof shift === "string") throw new Error(shift);
    expect(shift.model).toBe("shift");
    expect(shift.checked).toBe(false);
    expect(shift.next).toEqual({ cutShiftX: 0.4, cutShiftY: -0.2 });
    // Only side readings can't say where the cut landed down.
    expect(typeof readCutTest(hellsing, scales.map((k) => (k.reads === "x" ? 0.1 : null)), scales)).toBe("string");
  });

  it("never counts as checked a reading nothing else could contradict", () => {
    const read = (on: Record<string, number>) => {
      const fit = readCutTest(hellsing, scales.map((k) => on[cutScaleKey(k)] ?? null), scales);
      if (typeof fit === "string") throw new Error(fit);
      return fit;
    };
    // Card 1's left misread, with one other side reading: they'd make a stretch that fits exactly.
    const pair = read({ "1-left": 1.5, "1-right": 0, "1-top": 0, "1-bottom": 0, "8-top": 0, "8-bottom": 0 });
    expect(pair.model).toBe("rigid");
    expect(pair.stretch).toEqual({ x: 0, y: 0 });
    expect(pair.spread).toBeGreaterThan(CUT_MISFIT);
    // Alone on its axis, nothing can say it is wrong.
    const alone = read({ "1-left": 2, "1-top": 0, "1-bottom": 0, "8-bottom": 0 });
    expect([alone.model, alone.checked]).toEqual(["shift", false]);
    // One 2 mm typo among a whole sheet's readings barely moves their average miss, but stands out itself.
    const typo = read(Object.fromEntries(scales.map((k) => [cutScaleKey(k), cutScaleKey(k) === "4-left" ? 2 : 0])));
    expect(typo.spread).toBeLessThan(CUT_MISFIT);
    expect(typo.worst.by).toBeGreaterThan(CUT_OUTLIER);
  });

  it("says when only part of the sheet was read, where a turn looks like a shift", () => {
    const reads = cutReads(hellsing, scales, { x: 0, y: 0 }, 0.3, { x: 0.002, y: -0.002 });
    const of = (cards: number[]) => {
      const fit = readCutTest(hellsing, reads.map((v, i) => (cards.includes(scales[i]!.card) ? v : null)), scales);
      if (typeof fit === "string") throw new Error(fit);
      return fit;
    };
    const corner = of([1, 2]);
    expect(corner.bend).toBeLessThan(CUT_BEND);
    expect(corner.covers).toBe(false);
    const across = of([1, 8]);
    expect(across.covers).toBe(true);
    expect(across.bend).toBeGreaterThan(CUT_BEND);
  });

  it("holds the offset to what the setting allows", () => {
    const fit = fitCut({ cutShiftX: 2.9, cutShiftY: 0 }, { w: 279.4, h: 215.9 }, scales, cutReads(hellsing, scales, { x: 0.5, y: 0 }));
    if (typeof fit === "string") throw new Error(fit);
    expect(fit.clamped).toBe(true);
    expect(fit.next.cutShiftX).toBe(3);
    expect(fit.says.cutShiftX).toBeCloseTo(3.4, 9);
  });
});

describe("the paper gauges", () => {
  it("read where the print sits on the paper, its size and its turn", () => {
    const g = grid(hellsing);
    const gauges = cutTestGauges(hellsing);
    // A print 0.5 mm right, 0.3 mm up and 1% too big: every line 1% further from the middle.
    const reads = gauges.map((x) => {
      const p = { x: (x.at.x - g.pageW / 2) * 1.01 + g.pageW / 2 + 0.5, y: (x.at.y - g.pageH / 2) * 1.01 + g.pageH / 2 - 0.3 };
      return x.edge === "left" ? p.x : x.edge === "right" ? g.pageW - p.x : x.edge === "top" ? p.y : g.pageH - p.y;
    });
    const read = readCutTestGauges(hellsing, gauges, reads)!;
    const sides = gauges.some((x) => x.edge === "left") && gauges.some((x) => x.edge === "right");
    const ends = gauges.some((x) => x.edge === "top") && gauges.some((x) => x.edge === "bottom");
    expect(sides || ends).toBe(true);
    if (sides) {
      expect(read.x).toBeCloseTo(0.5, 9);
      expect(read.scaleX).toBeCloseTo(1, 9);
    }
    if (ends) {
      expect(read.y).toBeCloseTo(-0.3, 9);
      expect(read.scaleY).toBeCloseTo(1, 9);
    }
    // Turned: the top edge's right-hand gauge reads more, the left side's lower gauge less.
    const turned = readPaperGauges(
      { w: 279.4, h: 215.9 },
      PAPER_GAP,
      [
        { edge: "top", along: 40 },
        { edge: "top", along: 240 },
      ],
      [4, 4 + 200 * Math.tan((0.3 * Math.PI) / 180)],
    )!;
    expect(turned.turn).toBeCloseTo(0.3, 9);
    expect(turned.x).toBeNull();
    expect(readPaperGauges({ w: 279.4, h: 215.9 }, PAPER_GAP, [{ edge: "left", along: 50 }], [null])).toBeNull();
  });

  it("doesn't take a turn for a shift or a scaling when a gauge is unread", () => {
    const g = grid(hellsing);
    const gauges = cutTestGauges(hellsing);
    const t = Math.tan((0.5 * Math.PI) / 180);
    // Turned 0.5° clockwise and nothing else.
    const reads = gauges.map((x) => {
      const [rx, ry] = [x.at.x - g.pageW / 2, x.at.y - g.pageH / 2];
      return PAPER_GAP + (x.edge === "top" ? t * rx : x.edge === "bottom" ? -t * rx : x.edge === "left" ? -t * ry : t * ry);
    });
    for (let missing = -1; missing < gauges.length; missing++) {
      const read = readCutTestGauges(hellsing, gauges, reads.map((v, i) => (i === missing ? null : v)))!;
      expect(read.turn).toBeCloseTo(0.5, 6);
      for (const v of [read.x, read.y, read.scaleX, read.scaleY]) expect(v ?? 0).toBeCloseTo(0, 6);
    }
    // One gauge on each side, not across from each other: no turn to take off, so no size either.
    const spots = [{ edge: "left" as const, along: 30 }, { edge: "right" as const, along: 180 }];
    const corner = readPaperGauges({ w: 279.4, h: 215.9 }, PAPER_GAP, spots, [4.7, 4.6])!;
    expect([corner.turn, corner.scaleX]).toEqual([null, null]);
    expect(corner.x).toBeCloseTo(0.05, 9);
  });
});

describe("the cut log", () => {
  const scales = cutTestScales(hellsing);
  const record = (id: string, shift: { x: number; y: number }, mat: PrintSettings["cutMat"] = "electrostatic"): CutRecord => {
    const s = { ...hellsing, cutMat: mat };
    const fit = readCutTest(s, cutReads(s, scales, shift), scales);
    if (typeof fit === "string") throw new Error(fit);
    return cutTestRecord(s, scales, cutReads(s, scales, shift), fit, "2026-12-27", id, { paper: " Plain paper ", gauges: { A: 4.1 } });
  };

  it("keeps what a sheet said, by mat, and averages only that mat's sheets", () => {
    const a = record("a", { x: 0.1, y: 0 });
    expect(a.mat).toBe("electrostatic");
    expect(a.cutWith).toEqual({ cutShiftX: 0, cutShiftY: -0.6 });
    expect(a.readings["1-left"]).toBeCloseTo(0.1, 9);
    expect(a.paper).toBe("Plain paper");
    expect(cutRecordFits(a)).toBe(true);
    const log = cleanCutLog(JSON.parse(JSON.stringify([a, record("b", { x: 0.3, y: -0.1 }), record("c", { x: 2, y: 2 }, "sticky"), { date: "nope" }])));
    expect(log).toHaveLength(3);
    expect(log[0]).toEqual(a);
    const summary = cutSummary(log, "electrostatic")!;
    expect(summary.sheets).toBe(2);
    expect(summary.average).toEqual({ cutShiftX: 0.2, cutShiftY: -0.65 });
    expect(summary.agree).toBe(true);
    expect(cutSummary(log, "sticky")!.average).toEqual({ cutShiftX: 2, cutShiftY: 1.4 });
    expect(cutSummary([{ ...a, skip: true }], "electrostatic")).toBeNull();
  });

  it("keeps a misread sheet out", () => {
    const far = { ...record("d", { x: 0, y: 0 }), readings: { "1-left": 4 } };
    expect(cutRecordFits(far)).toBe(false);
    expect(cutRecordFits({ ...record("e", { x: 0, y: 0 }), turn: 5 })).toBe(false);
  });
});
