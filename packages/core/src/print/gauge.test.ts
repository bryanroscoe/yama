import { describe, expect, it } from "vitest";
import {
  backCell,
  backGauges,
  cleanSettings,
  DEFAULT_SETTINGS,
  gaugeInk,
  GAUGE_REACH,
  grid,
  helveticaWidth,
  readGauges,
  scmSettings,
  sheetPages,
  trimOf,
  type BackGauge,
  type PdfOp,
  type PrintCard,
  type PrintProject,
  type PrintSettings,
  type Rect,
} from "./index";

const PT = 72 / 25.4;
const settings = (over: Partial<PrintSettings> = {}): PrintSettings => cleanSettings({ ...DEFAULT_SETTINGS, backGauges: true, ...over });
const card = (name: string, count: number): PrintCard => ({ id: name, name, count, front: { src: "mpc", id: `${"a".repeat(20)}${name.length}` } });
const project = (s: PrintSettings, count = 9): PrintProject => ({ v: 1, name: "Gauges", cards: [card("Sol Ring", count)], back: { src: "yama", id: "magic-back" }, settings: s });
const overlaps = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/** What each gauge would read if the backs sat `shift` mm off and were turned `turn`° clockwise about the page's middle, each card also `own[slot]` off. */
function readingsFor(s: PrintSettings, gauges: BackGauge[], turn: number, shift: { x: number; y: number }, own: Record<number, { x: number; y: number }> = {}) {
  const g = grid(s);
  const a = (turn * Math.PI) / 180;
  const [ox, oy] = [g.pageW / 2, g.pageH / 2];
  return gauges.map((gauge) => {
    const extra = own[gauge.slot] ?? { x: 0, y: 0 };
    const moved = { x: shift.x + extra.x - a * (gauge.at.y - oy), y: shift.y + extra.y + a * (gauge.at.x - ox) };
    return -(moved.x * gauge.out.x + moved.y * gauge.out.y);
  });
}

describe("back skew gauges", () => {
  it("puts two on every card edge that faces open paper, lettered across the back page", () => {
    // Letter, 3 × 3, turned over by the printer on its long edge: the back's columns mirror.
    const s = settings();
    const gauges = backGauges(s);
    expect(gauges.map((x) => x.letter).join("")).toBe("ABCDEFGHIJKLMNOPQRSTUVWX");
    // Slot 0 (front top left) is the back's top right: its top and right edges face the paper's.
    expect(gauges.filter((x) => x.slot === 0).map((x) => x.edge)).toEqual(["top", "top", "right", "right"]);
    // The middle card has no open edge; each side's middle card has one.
    expect(gauges.some((x) => x.slot === 4)).toBe(false);
    expect(gauges.filter((x) => x.slot === 1).map((x) => x.edge)).toEqual(["top", "top"]);
    // Left to right, then down the page, as the back reads.
    const first = gauges.filter((x) => x.edge === "top");
    expect(first.map((x) => x.at.x)).toEqual([...first.map((x) => x.at.x)].sort((a, b) => a - b));
  });

  it("puts gauges beside an empty slot too, and none where a card is next door", () => {
    const s = settings({ skip: [4] });
    const gauges = backGauges(s);
    // Each side card's inner edge now faces the empty middle slot.
    expect(gauges.filter((x) => x.slot === 1).map((x) => x.edge)).toEqual(["top", "top", "bottom", "bottom"]);
    expect(gauges.some((x) => x.slot === 4)).toBe(false);
  });

  it("prints nothing inside a card, nor off the paper, under the label or over another gauge", () => {
    for (const s of [
      settings(),
      settings({ flip: "hand" }),
      settings({ flip: "hand", landscape: true }),
      settings({ bleed: 0, backOuterBleed: 0, gapX: 3, gapY: 3 }),
      settings({ page: "a4", pageW: 210, pageH: 297, backRotate: 1.5 }),
      scmSettings(settings({ flip: "hand" })),
      scmSettings(settings({ flip: "hand", scmBorderless: true })),
    ]) {
      const g = grid(s);
      const gauges = backGauges(s, g);
      expect(gauges.length).toBeGreaterThan(0);
      const trims = Array.from({ length: g.perPage }, (_, i) => trimOf(backCell(g, s, i), s));
      const patches = gauges.map((x) => gaugeInk(x).patch);
      const page = sheetPages(project(s), "backs", () => ({ key: "back", extent: { l: 0, t: 0, r: 0, b: 0 } }))[0]!;
      const label = page.ops.flatMap((o) => (o.op === "text" && o.size === 7 ? [o] : []));
      for (const [i, p] of patches.entries()) {
        expect(trims.some((t) => overlaps(p, t))).toBe(false);
        expect(p.x).toBeGreaterThanOrEqual(0.99);
        expect(p.y).toBeGreaterThanOrEqual(0.99);
        expect(p.x + p.w).toBeLessThanOrEqual(g.pageW - 0.99);
        expect(p.y + p.h).toBeLessThanOrEqual(g.pageH - 0.99);
        expect(patches.some((q, j) => j !== i && overlaps(p, q))).toBe(false);
        for (const l of label) {
          if (l.op !== "text") continue;
          const w = helveticaWidth(l.text, l.size);
          const [x, y] = [l.x / PT, g.pageH - l.y / PT];
          // The label's ink, about its baseline, upright or reading up the page.
          const box = l.up ? { x: x - 1.8, y: y - w, w: 2.3, h: w } : { x, y: y - 1.8, w, h: 2.3 };
          expect(overlaps(p, box)).toBe(false);
        }
      }
      for (const x of gauges) {
        const ink = gaugeInk(x);
        // Every line is on or outside the card's edge: the blue one's inner edge exactly on it.
        for (const l of ink.lines) {
          const depth = Math.min((l.x1 - x.at.x) * x.out.x + (l.y1 - x.at.y) * x.out.y, (l.x2 - x.at.x) * x.out.x + (l.y2 - x.at.y) * x.out.y);
          expect(depth - l.width / 2).toBeGreaterThanOrEqual(-1e-9);
          expect(depth).toBeLessThanOrEqual(GAUGE_REACH + 1e-9);
        }
      }
    }
  });

  it("shortens a ruler where the paper's edge is near, and leaves it off where there's no room", () => {
    // Letter's 3 × 3 leaves 4.7 mm top and bottom: 5.7 mm from the cut to the paper's edge.
    const s = settings({ pageLabels: false });
    const gauges = backGauges(s);
    expect(gauges.filter((x) => x.edge === "top").every((x) => x.reach === GAUGE_REACH)).toBe(true);
    // Backs moved up 1.5 mm: 4.2 mm to the edge, room for lines to 2.5 mm and their numbers.
    const some = backGauges(settings({ pageLabels: false, backOffsetY: -1.5 }));
    expect(new Set(some.filter((x) => x.edge === "top").map((x) => x.reach))).toEqual(new Set([2.5]));
    // Up 3.5 mm, the top cards' cuts are 2.2 mm from the paper's edge: too near for a ruler.
    const up = backGauges(settings({ pageLabels: false, backOffsetY: -3.5 }));
    expect(up.filter((x) => x.edge === "top")).toEqual([]);
    expect(up.filter((x) => x.edge === "bottom").length).toBe(6);
  });

  it("prints them on the back pages only, only when asked, with the same letters on a short sheet", () => {
    const prepared = () => ({ key: "k", extent: { l: 0, t: 0, r: 0, b: 0 } });
    const letters = (o: PdfOp) => (o.op === "text" && o.size === 6 ? [o.text] : []);
    const pages = sheetPages(project(settings(), 12), "duplex", prepared);
    expect(pages.map((p) => p.ops.flatMap(letters).length)).toEqual([0, 24, 0, expect.any(Number)]);
    // Sheet 2 holds slots 0 to 2 (the fronts' top row): their gauges keep sheet 1's letters.
    const all = backGauges(settings());
    expect(pages[3]!.ops.flatMap(letters)).toEqual(all.filter((x) => x.slot < 3).map((x) => x.letter));
    const off = sheetPages(project(settings({ backGauges: false })), "duplex", prepared);
    expect(off.flatMap((p) => p.ops.flatMap(letters))).toEqual([]);
    expect(cleanSettings({}).backGauges).toBe(false);
    expect(cleanSettings({ backGauges: "yes" }).backGauges).toBe(false);
  });

  it("works out the turn and shift, and the settings that cancel them (round trip)", () => {
    for (const s of [settings({ backRotate: 0.4, backOffsetX: 0.3, backOffsetY: -0.2 }), settings({ flip: "hand", landscape: true, backRotate: -0.3 }), scmSettings(settings({ flip: "hand" }))]) {
      const g = grid(s);
      const gauges = backGauges(s, g);
      const truth = { turn: 0.35, shift: { x: -0.7, y: 1.1 } };
      const readings = readingsFor(s, gauges, truth.turn, truth.shift);
      const fix = readGauges(s, gauges, readings);
      if (typeof fix === "string") throw new Error(fix);
      expect(fix.turn).toBeCloseTo(truth.turn, 6);
      expect(fix.shift.x).toBeCloseTo(truth.shift.x, 6);
      expect(fix.shift.y).toBeCloseTo(truth.shift.y, 6);
      expect(fix.spread).toBeLessThan(1e-9);
      expect(fix.apart).toBeLessThan(1e-9);
      expect(fix.checked).toBe(true);

      // Printed again with the new settings, each back moves by the change in the offsets and in the
      // turn about the page's middle; every reading should come out about 0.
      const n = cleanSettings({ ...s, ...fix.next });
      expect(n.backRotate).toBe(fix.next.backRotate);
      const da = ((n.backRotate - s.backRotate) * Math.PI) / 180;
      const [ox, oy] = [g.pageW / 2, g.pageH / 2];
      gauges.forEach((gauge, i) => {
        const [was, now] = [backCell(g, s, gauge.slot), backCell(grid(n), n, gauge.slot)];
        const move = { x: now.x - was.x - da * (gauge.at.y - oy), y: now.y - was.y + da * (gauge.at.x - ox) };
        const after = readings[i]! - (move.x * gauge.out.x + move.y * gauge.out.y);
        // Within the settings' own steps (0.05°, 0.1 mm).
        expect(Math.abs(after)).toBeLessThan(0.15);
      });
    }
  });

  it("reads a turn the right way round: a top edge cut further out at its right end is a clockwise turn", () => {
    const s = settings();
    const gauges = backGauges(s);
    const [a, b] = gauges.filter((x) => x.edge === "top" && x.slot === 2);
    const readings = gauges.map((x) => (x === a ? 0.5 : x === b ? 1 : null));
    const fix = readGauges(s, gauges, readings);
    if (typeof fix === "string") throw new Error(fix);
    // 0.5 mm over the gauges' 44.1 mm apart is 0.65°.
    expect(fix.turn).toBeCloseTo((Math.atan(0.5 / (b!.at.x - a!.at.x)) * 180) / Math.PI, 3);
    expect(fix.next.backRotate).toBe(-0.65);
    expect(fix.shift.x).toBeNull();
    expect(fix.next.backOffsetX).toBe(s.backOffsetX);
    // Cut 0.75 mm out on average, with the turn taken out about the page's middle: the backs sat low.
    expect(fix.next.backOffsetY).toBeLessThan(0);
    expect(fix.checked).toBe(false);
  });

  it("averages cards that sat apart, and says how far apart", () => {
    const s = settings();
    const gauges = backGauges(s);
    const readings = readingsFor(s, gauges, -0.2, { x: 0.5, y: 0 }, { 0: { x: 0.4, y: 0 }, 8: { x: -0.4, y: 0 } });
    const fix = readGauges(s, gauges, readings);
    if (typeof fix === "string") throw new Error(fix);
    expect(fix.turn).toBeCloseTo(-0.2, 6);
    expect(fix.apart).toBeGreaterThan(0.3);
    expect(fix.spread).toBeLessThan(1e-9);
  });

  it("copes with gauges left unread, and says when there's too little to go on", () => {
    const s = settings();
    const gauges = backGauges(s);
    const readings = readingsFor(s, gauges, -0.3, { x: 0.8, y: -0.4 });
    // Only one card's two right-edge gauges.
    const right = gauges.filter((x) => x.slot === 0 && x.edge === "right");
    const some = gauges.map((x, i) => (right.includes(x) ? readings[i]! : null));
    const fix = readGauges(s, gauges, some);
    if (typeof fix === "string") throw new Error(fix);
    expect(fix.turn).toBeCloseTo(-0.3, 6);
    expect(fix.cards).toEqual([{ slot: 0, x: expect.any(Number), y: null }]);
    expect(fix.shift.x).toBeCloseTo(0.8, 6);
    expect(readGauges(s, gauges, readings.map((r, i) => (i === 0 ? r : null)))).toMatch(/at least two/);
    // One gauge on each of two cards' edges can't tell a turn from their shifts.
    const two = [gauges.findIndex((x) => x.slot === 0), gauges.findIndex((x) => x.slot === 8)];
    expect(readGauges(s, gauges, readings.map((r, i) => (two.includes(i) ? r : null)))).toMatch(/can't tell/);
  });

  it("flags readings that don't fit together", () => {
    const s = settings();
    const gauges = backGauges(s);
    const readings = readingsFor(s, gauges, 0.2, { x: 0, y: 0 });
    readings[3] = readings[3]! + 1.5;
    const fix = readGauges(s, gauges, readings);
    if (typeof fix === "string") throw new Error(fix);
    expect(fix.worst.letters).toContain(gauges[3]!.letter);
    expect(fix.worst.letters.length).toBeLessThanOrEqual(2);
    expect(fix.worst.by).toBeGreaterThan(0.5);
  });

  it("keeps Turn the backs in its range", () => {
    const s = settings({ backRotate: -2.9 });
    const gauges = backGauges(s);
    const fix = readGauges(s, gauges, readingsFor(s, gauges, 0.5, { x: 0, y: 0 }));
    if (typeof fix === "string") throw new Error(fix);
    expect(fix.next.backRotate).toBe(-3);
  });
});
