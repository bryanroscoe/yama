import { describe, expect, it } from "vitest";
import { mendEdges, type Pixels } from "./resample";

/** A picture coloured by `at(x, y)`, with see-through corners as Scryfall's have. */
function picture(at: (x: number, y: number) => [number, number, number], w = 120, h = 168): Pixels {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const corner = Math.min(x, w - 1 - x) + Math.min(y, h - 1 - y) < 5;
      data.set([...at(x, y), corner ? 0 : 255], (y * w + x) * 4);
    }
  return { data, width: w, height: h };
}
const rgb = (p: Pixels, x: number, y: number) => [...p.data.slice((y * p.width + x) * 4, (y * p.width + x) * 4 + 3)];

describe("mendEdges", () => {
  it("replaces a light line round a dark card, as on Scryfall's TRK #555, with the border inside it", () => {
    const p = picture((x, y) => (y === 0 ? [87, 78, 77] : x === 119 ? [90, 84, 85] : [23 + (x % 3), 17, 15 + (y % 2)]));
    expect(mendEdges(p)).toBe(true);
    for (const x of [10, 60, 110]) expect(rgb(p, x, 0)).toEqual(rgb(p, x, 1));
    for (const y of [10, 80, 160]) expect(rgb(p, 119, y)).toEqual(rgb(p, 118, y));
    // What the bleed is stretched from is the border's colour now.
    expect(Math.max(...rgb(p, 60, 0), ...rgb(p, 119, 80))).toBeLessThan(30);
    // See-through corners stay so.
    expect(p.data[3]).toBe(0);
  });

  it("replaces one two lines deep, and a dark one on a coloured card", () => {
    const p = picture((_, y) => (y >= 166 ? [19, 12, 12] : [0, 49, 42]));
    expect(mendEdges(p)).toBe(true);
    expect(rgb(p, 60, 167)).toEqual([0, 49, 42]);
    expect(rgb(p, 60, 166)).toEqual([0, 49, 42]);
  });

  it("leaves shading, art to the edge and real borders alone", () => {
    let seed = 7;
    const noise = () => (seed = (seed * 16807) % 2147483647) % 200;
    for (const at of [
      () => [22, 19, 14],
      // Lightening toward the edge.
      (_: number, y: number) => [20 + Math.max(0, 20 - y) * 9, 30, 30],
      // Busy art.
      () => [noise(), noise(), noise()],
      // A white border three lines deep is the card's own.
      (x: number, y: number) => (Math.min(x, y, 119 - x, 167 - y) < 3 ? [240, 240, 240] : [30, 30, 30]),
      // A line across only part of the top.
      (x: number, y: number) => (y === 0 && x < 50 ? [200, 200, 200] : [20, 20, 20]),
    ] as ((x: number, y: number) => [number, number, number])[]) {
      const p = picture(at);
      const before = p.data.slice();
      expect(mendEdges(p)).toBe(false);
      expect(p.data).toEqual(before);
    }
  });
});
