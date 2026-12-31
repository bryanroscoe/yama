import { describe, expect, it } from "vitest";
import { coverStamp, findStamp, STAMP_MIN_SCORE } from "./stamp";

// Synthetic card pictures, drawn in mm on a 63 × 88 card with an optional bleed: a black border,
// a frame band whose bottom edge runs across at 80.5 mm, and, if asked, a holo stamp at the
// bottom centre the way rendered proxies draw one.

type RGB = [number, number, number];

interface Pic {
  w: number;
  h: number;
  px: Uint8ClampedArray;
  /** Pixels per mm, and the bleed in pixels. */
  s: number;
  b: number;
}

interface Draw {
  /** Picture width in pixels; its height follows from the card plus bleed. */
  w: number;
  /** Bleed each side, mm. */
  bleed?: number;
  frame?: RGB;
  /** Art (pseudo-random texture) instead of a plain frame above the edge: a borderless card. */
  art?: boolean;
  stamp?: "triangle" | "oval" | null;
  /** Leave the notch drawn but no stamp in it. */
  stampless?: boolean;
  /** Draw the stamp this far off the centre, mm (to check where it's looked for). */
  shiftX?: number;
  shiftY?: number;
}

const EDGE = 80.5;

function rand(seed: number) {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 2 ** 32;
  };
}

function draw(o: Draw): Pic {
  const bleed = o.bleed ?? 0;
  const s = o.w / (63 + 2 * bleed);
  const h = Math.round(s * (88 + 2 * bleed));
  const b = bleed * s;
  const px = new Uint8ClampedArray(o.w * h * 4);
  const frame = o.frame ?? [205, 215, 225];
  const r = rand(7);
  const noise = new Float32Array(64 * 64).map(() => r());
  const art = (x: number, y: number): RGB => {
    // Smooth-ish texture in mm, so it looks alike at every resolution.
    const n = noise[(Math.floor(x * 1.3) & 63) * 64 + (Math.floor(y * 1.3) & 63)]!;
    return [60 + 120 * n, 90 + 60 * Math.sin(x / 3), 70 + 100 * (1 - n)];
  };
  const cx = 31.5 + (o.shiftX ?? 0);
  const dy = o.shiftY ?? 0;
  for (let py = 0; py < h; py++) {
    for (let qx = 0; qx < o.w; qx++) {
      // Card mm (pixel centre).
      const x = (qx + 0.5 - b) / s;
      const y = (py + 0.5 - b) / s;
      let c: RGB = [8, 8, 8];
      const inside = x > 2.5 && x < 60.5 && y > 2.5;
      if (inside && y < EDGE) c = o.art ? art(x, y) : frame;
      const ax = Math.abs(x - cx);
      const yy = y - dy;
      if (o.stamp === "triangle") {
        // The bracket: a black trapezoid hanging from the edge, the triangle grey inside it.
        const t = (yy - (EDGE - 0.3)) / 3.6;
        if (t >= 0 && t <= 1 && ax < 3.9 * (1 - t) + 0.4 * t) c = [10, 10, 10];
        const u = (yy - EDGE) / 3.0;
        if (!o.stampless && u >= 0 && u <= 1 && ax < 2.8 * (1 - u)) c = [118, 118, 120];
      } else if (o.stamp === "oval") {
        // The arch: a black half-ellipse rising over the edge, the silver oval across the edge in it.
        const ay = (yy - 82.2) / 2.3;
        if ((ax / 4) ** 2 + ay * ay < 1 && yy < 82.2) c = [10, 10, 10];
        if (!o.stampless && (ax / 2.8) ** 2 + ((yy - 82.2) / 1.45) ** 2 < 1) {
          const shimmer = 30 * Math.sin(x * 9) * Math.sin(y * 7);
          c = [185 + shimmer, 188 + shimmer, 192 + shimmer];
        }
      }
      const i = (py * o.w + qx) * 4;
      px[i] = c[0];
      px[i + 1] = c[1];
      px[i + 2] = c[2];
      px[i + 3] = 255;
    }
  }
  return { w: o.w, h, px, s, b };
}

/** The stamp's centre in card mm. */
const centreMm = (p: Pic, st: { cx: number; cy: number }) => ({ x: (st.cx * p.w - p.b) / p.s, y: (st.cy * p.h - p.b) / p.s });

/** Mean absolute difference per channel over a box in card mm. */
function meanDiff(a: Pic, b: Pic, x0: number, y0: number, x1: number, y1: number) {
  let d = 0;
  let n = 0;
  for (let py = Math.floor(y0 * a.s + a.b); py < y1 * a.s + a.b; py++)
    for (let qx = Math.floor(x0 * a.s + a.b); qx < x1 * a.s + a.b; qx++) {
      const i = (py * a.w + qx) * 4;
      for (let k = 0; k < 3; k++) d += Math.abs(a.px[i + k]! - b.px[i + k]!);
      n += 3;
    }
  return d / n;
}

describe("findStamp", () => {
  it("finds a triangle on MPC Autofill's 100 dpi preview (272 px wide, 3 mm bleed)", () => {
    const p = draw({ w: 272, bleed: 3, stamp: "triangle" });
    const st = findStamp(p.px, p.w, p.h, { cardW: 63, cardH: 88 });
    expect(st).not.toBeNull();
    expect(st!.score).toBeGreaterThanOrEqual(STAMP_MIN_SCORE);
    expect(st!.kind).toBe("triangle");
    const c = centreMm(p, st!);
    expect(Math.abs(c.x - 31.5)).toBeLessThan(0.5);
    expect(c.y).toBeGreaterThan(80.5);
    expect(c.y).toBeLessThan(83.5);
  });

  it("finds an oval in its arch on a Scryfall-sized picture (745 px, no bleed)", () => {
    const p = draw({ w: 745, stamp: "oval" });
    const st = findStamp(p.px, p.w, p.h);
    expect(st).not.toBeNull();
    expect(st!.kind).toBe("oval");
    const c = centreMm(p, st!);
    expect(Math.abs(c.x - 31.5)).toBeLessThan(0.5);
    expect(Math.abs(c.y - 82.2)).toBeLessThan(0.8);
    // About the oval's own size (5.6 × 2.9 mm), not the arch's.
    expect(st!.rx * p.w / p.s).toBeGreaterThan(2.3);
    expect(st!.rx * p.w / p.s).toBeLessThan(4);
  });

  it("puts the stamp in the same place at 100 and 800 dpi", () => {
    const small = draw({ w: 272, bleed: 3, stamp: "triangle" });
    const big = draw({ w: 2176, bleed: 3, stamp: "triangle" });
    const a = findStamp(small.px, small.w, small.h)!;
    const b = findStamp(big.px, big.w, big.h)!;
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    // Within half a millimetre of each other.
    expect(Math.abs(a.cx - b.cx) * 69).toBeLessThan(0.5);
    expect(Math.abs(a.cy - b.cy) * 94).toBeLessThan(0.5);
  });

  it("finds a stamp over borderless art", () => {
    const p = draw({ w: 272, bleed: 3, art: true, stamp: "oval" });
    expect(findStamp(p.px, p.w, p.h)).not.toBeNull();
  });

  it("answers null for pictures without one", () => {
    for (const o of [{ w: 272, bleed: 3 }, { w: 745 }, { w: 272, bleed: 3, art: true }, { w: 272, bleed: 3, frame: [30, 30, 30] as RGB }]) {
      const p = draw(o);
      expect(findStamp(p.px, p.w, p.h)).toBeNull();
    }
    // An empty notch is not a stamp.
    const notch = draw({ w: 272, bleed: 3, stamp: "triangle", stampless: true });
    expect(findStamp(notch.px, notch.w, notch.h)).toBeNull();
    // Nor is a plain picture, or one too small to read.
    const grey = new Uint8ClampedArray(272 * 370 * 4).fill(128);
    expect(findStamp(grey, 272, 370)).toBeNull();
    expect(findStamp(new Uint8ClampedArray(16 * 16 * 4), 16, 16)).toBeNull();
  });

  it("ignores a stamp-like shape away from the bottom centre", () => {
    const sideways = draw({ w: 272, bleed: 3, stamp: "triangle", shiftX: 6 });
    expect(findStamp(sideways.px, sideways.w, sideways.h)).toBeNull();
    const high = draw({ w: 272, bleed: 3, stamp: "oval", shiftY: -8 });
    expect(findStamp(high.px, high.w, high.h)).toBeNull();
  });

  it("takes a stricter threshold when asked", () => {
    const p = draw({ w: 272, bleed: 3, stamp: "triangle" });
    expect(findStamp(p.px, p.w, p.h, { minScore: 1.01 })).toBeNull();
  });

  it("is quick on a 100 dpi preview", () => {
    const p = draw({ w: 272, bleed: 3, stamp: "oval" });
    findStamp(p.px, p.w, p.h);
    // Well under 1 ms each on a laptop. The quickest of them: a busy CI machine stalls some.
    const each = Array.from({ length: 20 }, () => {
      const t = performance.now();
      findStamp(p.px, p.w, p.h);
      return performance.now() - t;
    });
    expect(Math.min(...each)).toBeLessThan(5);
  });
});

describe("coverStamp", () => {
  for (const kind of ["triangle", "oval"] as const) {
    it(`paints out a ${kind} and its notch so the edge runs straight`, () => {
      const p = draw({ w: 745, stamp: kind });
      const clean = draw({ w: 745 });
      const before = meanDiff(p, clean, 24, 77, 39, 86);
      const st = findStamp(p.px, p.w, p.h)!;
      expect(st).not.toBeNull();
      coverStamp(p.px, p.w, p.h, st);
      const after = meanDiff(p, clean, 24, 77, 39, 86);
      expect(before).toBeGreaterThan(10);
      expect(after).toBeLessThan(2);
      expect(findStamp(p.px, p.w, p.h)).toBeNull();
      // Nothing outside the bottom centre moves.
      expect(meanDiff(p, clean, 0, 0, 63, 75)).toBe(0);
    });
  }

  it("covers a stamp found on the preview, scaled to the print picture", () => {
    const small = draw({ w: 272, bleed: 3, stamp: "triangle" });
    const big = draw({ w: 1088, bleed: 3, stamp: "triangle" });
    const clean = draw({ w: 1088, bleed: 3 });
    // Fractions of the whole picture carry over between sizes of the same picture.
    coverStamp(big.px, big.w, big.h, findStamp(small.px, small.w, small.h)!);
    expect(meanDiff(big, clean, 24, 77, 39, 86)).toBeLessThan(3);
  });

  it("leaves art above the stamp mostly alone on a borderless card", () => {
    const p = draw({ w: 745, art: true, stamp: "oval" });
    const orig = draw({ w: 745, art: true, stamp: "oval" });
    const st = findStamp(p.px, p.w, p.h)!;
    coverStamp(p.px, p.w, p.h, st);
    // Art more than a stamp's height above it is untouched, and the oval itself is gone.
    expect(meanDiff(p, orig, 0, 0, 63, 77)).toBe(0);
    let lit = 0;
    for (let py = Math.round(81.5 * p.s); py < 83 * p.s; py++)
      for (let qx = Math.round(30 * p.s); qx < 33 * p.s; qx++) if (p.px[(py * p.w + qx) * 4]! > 150) lit++;
    expect(lit).toBe(0);
  });

  for (const kind of ["triangle", "oval"] as const)
    for (const [w, bleed] of [[745, 0], [1088, 3]] as const) {
      it(`empties a ${kind} and keeps its notch, for a sticker (${w} px)`, () => {
        const p = draw({ w, bleed, stamp: kind });
        const spot = draw({ w, bleed, stamp: kind, stampless: true });
        const before = p.px.slice();
        const st = findStamp(p.px, p.w, p.h)!;
        expect(coverStamp(p.px, p.w, p.h, st, { notch: false })).toBe(true);
        // Just as drawn with the notch and nothing in it: no stamp left, no frame smeared in, the notch's ends sharp.
        expect(meanDiff(p, spot, 24, 77, 39, 86)).toBeLessThan(0.5);
        let worst = 0;
        for (let i = 0; i < p.px.length; i++) worst = Math.max(worst, Math.abs(p.px[i]! - spot.px[i]!));
        expect(worst).toBeLessThan(kind === "oval" ? 30 : 60);
        expect(findStamp(p.px, p.w, p.h)).toBeNull();
        // Nothing outside the notch moves.
        expect(meanDiff(p, { ...p, px: before }, 0, 0, 63, 79)).toBe(0);
      });
    }

  it("empties a stamp whose light arch findStamp took in, without touching the arch", () => {
    const p = draw({ w: 745, stamp: "oval" });
    const st = findStamp(p.px, p.w, p.h)!;
    const spot = draw({ w: 745, stamp: "oval", stampless: true });
    coverStamp(p.px, p.w, p.h, { ...st, cy: st.cy - 0.004, rx: st.rx * 1.35, ry: st.ry * 1.35 }, { notch: false });
    expect(meanDiff(p, spot, 24, 77, 39, 86)).toBeLessThan(0.5);
  });

  it("empties the whole stamp when findStamp enclosed only part of it", () => {
    for (const stamp of ["oval", "triangle"] as const) {
      const p = draw({ w: 745, stamp });
      const st = findStamp(p.px, p.w, p.h)!;
      const spot = draw({ w: 745, stamp, stampless: true });
      expect(coverStamp(p.px, p.w, p.h, { ...st, cx: st.cx + 0.006, rx: st.rx * 0.6, ry: st.ry * 0.6 }, { notch: false })).toBe(true);
      expect(meanDiff(p, spot, 24, 77, 39, 86)).toBeLessThan(0.5);
    }
  });

  it("leaves the picture alone, and says so, where it can't make out a stamp's outline", () => {
    const p = draw({ w: 745, stamp: "oval" });
    const st = findStamp(p.px, p.w, p.h)!;
    for (const stamp of ["oval", "triangle"] as const) {
      const none = draw({ w: 745, stamp, stampless: true });
      const copy = none.px.slice();
      expect(coverStamp(none.px, none.w, none.h, { ...st, kind: stamp }, { notch: false })).toBe(false);
      expect(meanDiff(none, { ...none, px: copy }, 0, 0, 63, 88)).toBe(0);
    }
  });

  it("does nothing with an empty ellipse", () => {
    const p = draw({ w: 272, bleed: 3, stamp: "triangle" });
    const copy = p.px.slice();
    coverStamp(p.px, p.w, p.h, { cx: 0.5, cy: 0.9, rx: 0, ry: 0, score: 1 });
    expect(p.px).toEqual(copy);
  });
});
