// The finish mark by its shape (mark.ts), on drawn strips: a collector block of letter-sized boxes,
// "R 0202" over "TRK ? EN" and an artist's name, with a star, a dot or nothing between set code and
// language. The real strips it was measured on are people's photos and stay on the server
// (scanner-lab/mark/README.md).
import { describe, expect, it } from "vitest";
import { readMarkGlyph } from "./mark";
import type { Gray } from "./types";

const W = 1400;
const H = 280;
/** Letters' height and width in the drawn strip (a modern card's, at this strip width). */
const CAP = 20;
const LW = 14;

interface Strip {
  img: Gray;
  ink: number;
  /** How much a point's y moves per pixel of x (a card held turned). */
  slant: number;
}

function strip(opts: { dark?: boolean; slant?: number } = {}): Strip {
  const paper = opts.dark ? 225 : 28;
  const data = new Uint8ClampedArray(W * H).fill(paper);
  return { img: { width: W, height: H, data }, ink: opts.dark ? 30 : 220, slant: opts.slant ?? 0 };
}

const put = (s: Strip, x: number, y: number) => {
  const yy = Math.round(y + s.slant * x);
  if (x >= 0 && x < W && yy >= 0 && yy < H) s.img.data[yy * W + Math.round(x)] = s.ink;
};

/** A capital: a box outline 3 px thick, `top` its top. */
function letter(s: Strip, x: number, top: number, h = CAP, w = LW) {
  for (let y = top; y < top + h; y += 1) for (let dx = 0; dx < w; dx += 1) if (y < top + 3 || y >= top + h - 3 || dx < 3 || dx >= w - 3) put(s, x + dx, y);
}

function dot(s: Strip, cx: number, cy: number, r = 4.6) {
  for (let y = Math.floor(cy - r); y <= cy + r; y += 1) for (let x = Math.floor(cx - r); x <= cx + r; x += 1) if ((x - cx) ** 2 + (y - cy) ** 2 <= r * r) put(s, x, y);
}

/** A five-pointed star, point up, centred on (cx, cy). */
function star(s: Strip, cx: number, cy: number, r = 9) {
  const pts: [number, number][] = [];
  for (let i = 0; i < 10; i += 1) {
    const a = -Math.PI / 2 + (i * Math.PI) / 5;
    const rr = i % 2 === 0 ? r : r * 0.42;
    pts.push([cx + rr * Math.cos(a), cy + rr * Math.sin(a)]);
  }
  const inside = (x: number, y: number) => {
    let c = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const [xi, yi] = pts[i]!;
      const [xj, yj] = pts[j]!;
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
    }
    return c;
  };
  for (let y = Math.floor(cy - r); y <= cy + r; y += 1) for (let x = Math.floor(cx - r); x <= cx + r; x += 1) if (inside(x + 0.5, y + 0.5)) put(s, x, y);
}

/** A collector block at x 100: "R 0202" above "TRK", the mark, "EN" and an artist's name. */
function block(s: Strip, mark: "star" | "dot" | "none" | "glued" | "E", opts: { line1?: boolean; top?: number; artist?: number } = {}) {
  const top1 = opts.top ?? 160;
  const top2 = top1 + 35;
  if (opts.line1 !== false) {
    letter(s, 100, top1);
    for (let i = 0; i < 4; i += 1) letter(s, 130 + i * 18, top1);
  }
  for (let i = 0; i < 3; i += 1) letter(s, 100 + i * 18, top2);
  const afterSet = 100 + 3 * 18 - 4;
  const mid = top2 + CAP / 2;
  // The language after the mark, then the artist.
  const lang = mark === "glued" ? afterSet + 22 : afterSet + 26;
  if (mark === "star") star(s, afterSet + 13, mid);
  if (mark === "dot") dot(s, afterSet + 13, mid);
  if (mark === "glued") star(s, afterSet + 10, mid);
  // No mark, and the language's E read short (16 px against 20), centred on the row: its top bar runs across.
  if (mark === "E") capitalE(s, afterSet + 8, mid - 8, 16);
  if (mark !== "E") letter(s, lang, top2);
  letter(s, lang + 18, top2);
  for (let i = 0; i < (opts.artist ?? 8); i += 1) letter(s, lang + 60 + i * 18, top2);
}

/** An E, `size` square, `stroke` px strokes. */
function capitalE(s: Strip, x: number, top: number, size: number, stroke = 3) {
  for (let y = top; y < top + size; y += 1)
    for (let dx = 0; dx < size; dx += 1) {
      const bar = y < top + stroke || y >= top + size - stroke || Math.abs(y - (top + size / 2)) < stroke / 2;
      if (dx < stroke || bar) put(s, x + dx, y);
    }
}

describe("the finish mark by its shape", () => {
  it("reads a star between set code and language as foil", () => {
    const s = strip();
    block(s, "star");
    expect(readMarkGlyph(s.img).mark).toBe("foil");
  });

  it("reads a dot there as regular", () => {
    const s = strip();
    block(s, "dot");
    const r = readMarkGlyph(s.img);
    expect(r.mark).toBe("nonfoil");
    expect(r.h).toBeLessThan(0.6);
  });

  it("reads a star set close, joined to the row of letters", () => {
    const s = strip();
    block(s, "glued");
    expect(readMarkGlyph(s.img).mark).toBe("foil");
  });

  it("says nothing of a line with neither", () => {
    const s = strip();
    block(s, "none");
    expect(readMarkGlyph(s.img).mark).toBeNull();
  });

  it("reads dark print on a light border", () => {
    const s = strip({ dark: true });
    block(s, "star");
    expect(readMarkGlyph(s.img).mark).toBe("foil");
    const d = strip({ dark: true });
    block(d, "dot");
    expect(readMarkGlyph(d.img).mark).toBe("nonfoil");
  });

  it("follows a line slanted by a card held turned", () => {
    for (const slant of [0.06, -0.06]) {
      const s = strip({ slant });
      block(s, "star");
      expect(readMarkGlyph(s.img).mark).toBe("foil");
      const d = strip({ slant });
      block(d, "dot");
      expect(readMarkGlyph(d.img).mark).toBe("nonfoil");
    }
  });

  it("keeps to the set code's length: a mark after two letters isn't one after a three-letter code", () => {
    const s = strip();
    block(s, "star");
    expect(readMarkGlyph(s.img, { setLength: 3 }).mark).toBe("foil");
    expect(readMarkGlyph(s.img, { setLength: 5 }).mark).toBeNull();
  });

  it("says nothing without the rarity and number above it (rules text, a line of another card)", () => {
    const s = strip();
    block(s, "star", { line1: false });
    expect(readMarkGlyph(s.img).mark).toBeNull();
  });

  it("doesn't take a capital read short for a star: a star comes to a point at its top (Codex review of #318)", () => {
    const s = strip();
    block(s, "E");
    expect(readMarkGlyph(s.img).mark).toBeNull();
    // Its top bar runs the whole width however thin: averaged over the top fifth, a 2 px bar didn't
    // show (an 18 px E with 2 px strokes among 22 px capitals; Codex re-check of #318).
    const W2 = W;
    const thin = { img: { width: W2, height: H, data: new Uint8ClampedArray(W2 * H).fill(28) }, ink: 220, slant: 0 };
    const cap = 22;
    const lw = 15;
    const step = lw + 4;
    const box = (x: number, top: number) => letter(thin, x, top, cap, lw);
    box(100, 160);
    for (let i = 0; i < 4; i += 1) box(100 + lw + 2 + i * step, 160);
    const top2 = 197;
    for (let i = 0; i < 3; i += 1) box(100 + i * step, top2);
    const after = 100 + 3 * step - 4;
    capitalE(thin, after + 8, top2 + 2, 18, 2);
    box(after + 34, top2);
    for (let i = 0; i < 8; i += 1) box(after + 74 + i * step, top2);
    const r = readMarkGlyph(thin.img);
    expect(r.mark).toBeNull();
  });

  it("says nothing where two collector blocks disagree (a card's line and one under it)", () => {
    const s = strip();
    block(s, "dot", { top: 40 });
    block(s, "star", { top: 160, artist: 14 });
    expect(readMarkGlyph(s.img).mark).toBeNull();
    const same = strip();
    block(same, "dot", { top: 40 });
    block(same, "dot", { top: 160 });
    expect(readMarkGlyph(same.img).mark).toBe("nonfoil");
  });

  it("says nothing of a blank strip", () => {
    expect(readMarkGlyph(strip().img).mark).toBeNull();
  });

  it("takes an RGBA strip as the scanner cuts it", () => {
    const s = strip();
    block(s, "star");
    const rgba = new Uint8ClampedArray(W * H * 4);
    for (let i = 0; i < W * H; i += 1) {
      rgba[i * 4] = s.img.data[i]!;
      rgba[i * 4 + 1] = s.img.data[i]!;
      rgba[i * 4 + 2] = s.img.data[i]!;
      rgba[i * 4 + 3] = 255;
    }
    expect(readMarkGlyph({ width: W, height: H, data: rgba }).mark).toBe("foil");
  });

  it("reads a strip in well under a frame's OCR time", () => {
    const s = strip();
    block(s, "dot");
    const t0 = performance.now();
    for (let i = 0; i < 5; i += 1) readMarkGlyph(s.img);
    // One read on a laptop is a few milliseconds; a phone several times that (an OCR crop is 150 ms or more).
    const ms = (performance.now() - t0) / 5;
    expect(ms).toBeLessThan(150);
  });

  it("reads a strip dense with letters about as fast", () => {
    const s = strip();
    for (let top = 6; top + CAP < H; top += 28) for (let x = 10; x + LW < W * 0.55; x += 18) letter(s, x, top);
    const t0 = performance.now();
    for (let i = 0; i < 3; i += 1) readMarkGlyph(s.img);
    expect((performance.now() - t0) / 3).toBeLessThan(150);
  });
});
