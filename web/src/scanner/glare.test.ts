import { describe, expect, it } from "vitest";
import { artGlare, artGlareRead, EXPOSE_GLARE_MS, ExposureOnGlare, GLARE_ART, GLARE_EV, GLARE_HINT_MS, GLARE_STEPS, GlareWatch, TORCH_ON_MS, TorchOnStruggle } from "./glare";
import { rectQuad } from "./image";
import type { Quad, RgbaImage } from "./types";

/** A grey frame with a card at (x, y), w × h, and `paint` over it in card shares (0 to 1). */
function frame(paint: (u: number, v: number) => number, card = { x: 40, y: 60, w: 300, h: 419 }, size = { w: 380, h: 560 }): { img: RgbaImage; quad: Quad } {
  const data = new Uint8ClampedArray(size.w * size.h * 4);
  for (let y = 0; y < size.h; y += 1)
    for (let x = 0; x < size.w; x += 1) {
      const u = (x - card.x) / card.w;
      const v = (y - card.y) / card.h;
      const inside = u >= 0 && u < 1 && v >= 0 && v < 1;
      const l = inside ? paint(u, v) : 40;
      const k = (y * size.w + x) * 4;
      data[k] = data[k + 1] = data[k + 2] = l;
      data[k + 3] = 255;
    }
  return { img: { width: size.w, height: size.h, data }, quad: rectQuad(card.x, card.y, card.w, card.h) };
}

/** A card: mid-grey art, a white text box below it (bright, but not glare), dark frame. */
const card = (u: number, v: number) => (v > 0.6 && v < 0.9 && u > 0.06 && u < 0.94 ? 245 : v > 0.11 && v < 0.56 ? 120 : 60);

describe("glare on the art (glare.ts)", () => {
  it("counts blown-out points in the art box only, not the card's white text box", () => {
    const plain = frame(card);
    expect(artGlare(plain.img, plain.quad)).toBe(0);
    // A flash's reflection: a round blown-out spot left of the art's middle (where his flashlight's landed).
    const spot = frame((u, v) => (Math.hypot(u - 0.36, (v - 0.33) * 1.4) < 0.12 ? 255 : card(u, v)));
    const g = artGlare(spot.img, spot.quad);
    expect(g).toBeGreaterThan(2 * GLARE_ART);
    expect(g).toBeLessThan(0.2);
    // The whole art washed out.
    const washed = frame((u, v) => (v > 0.1 && v < 0.6 ? 250 : card(u, v)));
    expect(artGlare(washed.img, washed.quad)).toBe(1);
  });

  it("follows the card's corners (turned or tilted) and stays inside the frame at its edges", () => {
    const { img } = frame(card);
    // The same card, its corners given from the bottom right (upside down): its art box is then the
    // text box's end of the card, which is white.
    const q = rectQuad(40, 60, 300, 419);
    const upsideDown = [q[2], q[3], q[0], q[1]] as Quad;
    expect(artGlare(img, upsideDown)).toBeGreaterThan(0.3);
    // Corners off the frame are clamped, not read out of bounds.
    expect(() => artGlare(img, rectQuad(-200, -300, 900, 1200))).not.toThrow();
  });
});

/** As `frame`, but `paint` gives a colour. */
function rgbFrame(paint: (u: number, v: number) => [number, number, number], card = { x: 40, y: 60, w: 300, h: 419 }, size = { w: 380, h: 560 }): { img: RgbaImage; quad: Quad } {
  const data = new Uint8ClampedArray(size.w * size.h * 4);
  for (let y = 0; y < size.h; y += 1)
    for (let x = 0; x < size.w; x += 1) {
      const u = (x - card.x) / card.w;
      const v = (y - card.y) / card.h;
      const inside = u >= 0 && u < 1 && v >= 0 && v < 1;
      const [r, g, b] = inside ? paint(u, v) : [40, 40, 40];
      const k = (y * size.w + x) * 4;
      data[k] = r;
      data[k + 1] = g;
      data[k + 2] = b;
      data[k + 3] = 255;
    }
  return { img: { width: size.w, height: size.h, data }, quad: rectQuad(card.x, card.y, card.w, card.h) };
}

describe("glare the luminance rule missed (Dec 2026 audit)", () => {
  const grey = (l: number): [number, number, number] => [l, l, l];
  const base = (u: number, v: number): [number, number, number] => grey(card(u, v));
  const inSpot = (u: number, v: number) => Math.hypot(u - 0.7, (v - 0.45) * 1.4) < 0.1;

  it("counts a foil's glare that clips one channel while the luminance stays under 235", () => {
    // A cyan-white sheen: blue and green clipped, luminance about 228.
    const foil = rgbFrame((u, v) => (inSpot(u, v) ? [200, 240, 252] : base(u, v)));
    const g = artGlareRead(foil.img, foil.quad);
    expect(g.clip).toBeGreaterThan(GLARE_ART);
    // Bottom right of the art: the card's bottom-right corner.
    expect(g.corner).toBe(2);
  });

  it("doesn't count saturated colour in the art as clipped", () => {
    const red = rgbFrame((u, v) => (v > 0.11 && v < 0.56 ? [255, 30, 20] : base(u, v)));
    expect(artGlare(red.img, red.quad)).toBe(0);
    const blue = rgbFrame((u, v) => (v > 0.11 && v < 0.56 ? [30, 60, 255] : base(u, v)));
    expect(artGlare(blue.img, blue.quad)).toBe(0);
    // Fire and sky: saturated yellow (luminance 226) and cyan (179) aren't glare either.
    const yellow = rgbFrame((u, v) => (v > 0.11 && v < 0.56 ? [255, 250, 10] : base(u, v)));
    expect(artGlare(yellow.img, yellow.quad)).toBe(0);
    const cyan = rgbFrame((u, v) => (v > 0.11 && v < 0.56 ? [20, 255, 250] : base(u, v)));
    expect(artGlare(cyan.img, cyan.quad)).toBe(0);
  });

  it("counts a sleeve's flat milky haze over dark art, but not detail in it or haze on light art", () => {
    // Dark art (35) with a flat haze patch (170) over its top left.
    const dark = (u: number, v: number): [number, number, number] => (v > 0.11 && v < 0.56 ? grey(35) : base(u, v));
    const hazed = rgbFrame((u, v) => (v > 0.11 && v < 0.3 && u < 0.45 ? grey(170) : dark(u, v)));
    const h = artGlareRead(hazed.img, hazed.quad);
    expect(h.haze).toBeGreaterThan(GLARE_ART);
    expect(h.clip).toBe(0);
    expect(h.corner).toBe(0);
    // The same brightness with detail in it (a striped highlight in the art) is the art, not haze.
    const striped = rgbFrame((u, v) => (v > 0.11 && v < 0.3 && u < 0.45 ? grey(Math.floor(u * 60) % 2 ? 200 : 140) : dark(u, v)));
    expect(artGlareRead(striped.img, striped.quad).haze).toBe(0);
    // A flat white in dark art (a moon, a robe) brighter than haze is the art's own.
    const moon = rgbFrame((u, v) => (v > 0.11 && v < 0.3 && u < 0.45 ? grey(228) : dark(u, v)));
    expect(artGlareRead(moon.img, moon.quad).share).toBe(0);
    // Light art: a flat bright patch is sky, not haze.
    const light = rgbFrame((u, v) => (v > 0.11 && v < 0.3 && u < 0.45 ? grey(220) : v > 0.11 && v < 0.56 ? grey(150) : base(u, v)));
    expect(artGlareRead(light.img, light.quad).haze).toBe(0);
    // No glare at all: no corner.
    const plain = rgbFrame(dark);
    expect(artGlareRead(plain.img, plain.quad)).toEqual({ share: 0, clip: 0, haze: 0, corner: null });
  });
});

describe("GlareWatch", () => {
  it("calls glare on two of the last three frames, or one far over the line, and says it after a moment", () => {
    const w = new GlareWatch();
    expect(w.frame(GLARE_ART, true, 0)).toEqual({ glary: false, hint: false });
    expect(w.frame(0, true, 100).glary).toBe(false);
    expect(w.frame(GLARE_ART, true, 200).glary).toBe(true);
    expect(w.frame(GLARE_ART, true, 200 + GLARE_HINT_MS - 1).hint).toBe(false);
    expect(w.frame(GLARE_ART, true, 200 + GLARE_HINT_MS).hint).toBe(true);
    expect(w.peak).toBe(GLARE_ART);
    // Gone (or the card named): starts again.
    expect(w.frame(null, true, 5000)).toEqual({ glary: false, hint: false });
    expect(w.peak).toBe(0);
    expect(w.frame(2 * GLARE_ART, true, 5100).glary).toBe(true);
    expect(w.frame(2 * GLARE_ART, false, 5200)).toEqual({ glary: false, hint: false });
  });
});

describe("TorchOnStruggle", () => {
  it("turns the flashlight on once a card has struggled a moment, once a session", () => {
    const t = new TorchOnStruggle();
    expect(t.frame(true, false, 0)).toBe(false);
    expect(t.frame(true, false, TORCH_ON_MS - 1)).toBe(false);
    expect(t.frame(true, false, TORCH_ON_MS)).toBe(true);
    // On only once the camera has taken it.
    expect(t.turnedOn).toBe(false);
    t.answered(true);
    expect(t.turnedOn).toBe(true);
    // The camera's state still says off for a frame or two: not asked again meanwhile.
    expect(t.frame(true, false, TORCH_ON_MS + 30)).toBe(false);
    expect(t.frame(true, true, TORCH_ON_MS + 100)).toBe(false);
    // Off since (the person, or the camera reopened): left off, and still on the record as turned on.
    expect(t.frame(false, false, 5000)).toBe(false);
    for (let at = 5000; at < 5000 + 4 * TORCH_ON_MS; at += 100) expect(t.frame(true, false, at)).toBe(false);
    expect(t.turnedOn).toBe(true);
  });

  it("never once the person has used the flashlight, nor on a frame that may name the card", () => {
    const p = new TorchOnStruggle();
    for (let at = 0; at < 4 * TORCH_ON_MS; at += 100) expect(p.frame(true, false, at, { person: true })).toBe(false);
    const h = new TorchOnStruggle();
    h.frame(true, false, 0);
    // Due, but this frame's art may name the card: the next frame that doesn't.
    expect(h.frame(true, false, TORCH_ON_MS, { hold: true })).toBe(false);
    expect(h.frame(true, false, TORCH_ON_MS + 50)).toBe(true);
  });

  it("never once the flashlight has been on and off, and only for a struggle that lasts", () => {
    const t = new TorchOnStruggle();
    // On by the person, then off by the person: left off.
    t.frame(false, true, 0);
    t.frame(false, false, 100);
    for (let at = 200; at < 4 * TORCH_ON_MS; at += 100) expect(t.frame(true, false, at)).toBe(false);
    const u = new TorchOnStruggle();
    // A struggle that comes and goes starts the wait again.
    expect(u.frame(true, false, 10_000)).toBe(false);
    expect(u.frame(false, false, 10_000 + TORCH_ON_MS / 2)).toBe(false);
    expect(u.frame(true, false, 10_000 + TORCH_ON_MS)).toBe(false);
    expect(u.frame(true, false, 10_000 + 2 * TORCH_ON_MS)).toBe(true);
  });

  it("asks once: a camera that refused isn't asked again", () => {
    const t = new TorchOnStruggle();
    t.frame(true, false, 0);
    expect(t.frame(true, false, TORCH_ON_MS)).toBe(true);
    t.answered(false);
    expect(t.turnedOn).toBe(false);
    for (let at = TORCH_ON_MS; at < 5 * TORCH_ON_MS; at += 100) expect(t.frame(true, false, at)).toBe(false);
  });
});

describe("ExposureOnGlare", () => {
  const range = { min: -2, max: 2, step: 1 / 3 };
  it("goes down a stop once glare has stayed on a card being read, and back once it's named or gone", () => {
    const e = new ExposureOnGlare();
    expect(e.frame(true, true, 0, 0, range)).toBeNull();
    expect(e.frame(true, true, EXPOSE_GLARE_MS - 1, 0, range)).toBeNull();
    expect(e.frame(true, true, EXPOSE_GLARE_MS, 0, range)).toBe(-GLARE_EV);
    expect(e.isDown).toBe(true);
    // Stays down while the card is read, glare or not.
    expect(e.frame(false, true, 2000, -1, range)).toBeNull();
    // Named (or gone): back to where it was, once the camera has taken it.
    expect(e.frame(false, false, 3000, -1, range)).toBe(0);
    expect(e.isDown).toBe(true);
    e.restored(true);
    expect(e.isDown).toBe(false);
  });

  it("keeps where it came from until the camera has gone back, and lowers nothing meanwhile (Codex review of #212)", () => {
    const e = new ExposureOnGlare();
    e.frame(true, true, 0, 0, range);
    e.frame(true, true, EXPOSE_GLARE_MS, 0, range);
    expect(e.frame(false, false, 2000, -1, range)).toBe(0);
    // The next glary card while that restore is on its way: not lowered from the old -1.
    expect(e.frame(true, true, 2100, -1, range)).toBeNull();
    expect(e.frame(true, true, 2100 + EXPOSE_GLARE_MS, -1, range)).toBeNull();
    // Refused: asked again, from 0, on a later frame; then taken.
    e.restored(false);
    expect(e.frame(false, false, 4000, -1, range)).toBe(0);
    e.restored(true);
    expect(e.isDown).toBe(false);
    // From there the next card starts from 0.
    e.frame(true, true, 5000, 0, range);
    expect(e.frame(true, true, 5000 + EXPOSE_GLARE_MS, 0, range)).toBe(-GLARE_EV);
    // Refused again and again: let go after a few tries; and another camera forgets it at once.
    for (let i = 0; i < 3; i += 1) {
      e.frame(false, false, 7000 + i, -1, range);
      e.restored(false);
    }
    expect(e.isDown).toBe(false);
    const f = new ExposureOnGlare();
    f.frame(true, true, 0, 0, range);
    f.frame(true, true, EXPOSE_GLARE_MS, 0, range);
    f.forget();
    expect(f.isDown).toBe(false);
    expect(f.frame(false, false, 3000, -1, range)).toBeNull();
  });

  it("steps down again while the glare stays (0, -1, -2), no further, and back to where it was in one go", () => {
    const e = new ExposureOnGlare();
    e.frame(true, true, 0, 0, range);
    expect(e.frame(true, true, EXPOSE_GLARE_MS, 0, range)).toBe(-GLARE_EV);
    e.answered(true);
    expect(e.steps).toBe(1);
    // A frame without glare starts the wait for the next step again.
    expect(e.frame(true, true, 1000, -1, range)).toBeNull();
    expect(e.frame(false, true, 1200, -1, range)).toBeNull();
    expect(e.frame(true, true, 1300, -1, range)).toBeNull();
    expect(e.frame(true, true, 1300 + EXPOSE_GLARE_MS, -1, range)).toBe(-2 * GLARE_EV);
    // Not again until that one is answered.
    expect(e.frame(true, true, 5000, -2, range)).toBeNull();
    e.answered(true);
    expect(e.steps).toBe(GLARE_STEPS);
    e.frame(true, true, 6000, -2, range);
    expect(e.frame(true, true, 6000 + 4 * EXPOSE_GLARE_MS, -2, range)).toBeNull();
    // Named: straight back to 0.
    expect(e.frame(false, false, 9000, -2, range)).toBe(0);
    e.restored(true);
    expect(e.steps).toBe(0);
  });

  it("restores when the card is named while the second step is still on its way (Codex review of #278)", () => {
    const e = new ExposureOnGlare();
    e.frame(true, true, 0, 0, range);
    e.frame(true, true, EXPOSE_GLARE_MS, 0, range);
    e.answered(true);
    e.frame(true, true, 1000, -1, range);
    expect(e.frame(true, true, 1000 + EXPOSE_GLARE_MS, -1, range)).toBe(-2);
    // Named before the camera answered: it still says -1, which is the scanner's own step, not the person's.
    expect(e.frame(false, false, 2000, -1, range)).toBe(0);
    // The late answer to the step changes nothing; the restore goes through.
    e.answered(true);
    e.restored(true);
    expect(e.isDown).toBe(false);
  });

  it("a refused second step leaves it one step down; a person's move stops the stepping", () => {
    const e = new ExposureOnGlare();
    e.frame(true, true, 0, 0, range);
    e.frame(true, true, EXPOSE_GLARE_MS, 0, range);
    e.answered(true);
    e.frame(true, true, 1000, -1, range);
    expect(e.frame(true, true, 1000 + EXPOSE_GLARE_MS, -1, range)).toBe(-2);
    e.answered(false);
    expect(e.steps).toBe(1);
    expect(e.frame(false, false, 3000, -1, range)).toBe(0);
    e.restored(true);
    // The person moved the slider while it was down: not stepped further, and left where they put it.
    const p = new ExposureOnGlare();
    p.frame(true, true, 0, 0, range);
    p.frame(true, true, EXPOSE_GLARE_MS, 0, range);
    p.answered(true);
    p.frame(true, true, 1000, 0.7, range);
    expect(p.frame(true, true, 1000 + 2 * EXPOSE_GLARE_MS, 0.7, range)).toBeNull();
    expect(p.frame(false, false, 4000, 0.7, range)).toBeNull();
    // The bottom of the range stops it: from -1.2, one step reaches -2 and no further.
    const low = new ExposureOnGlare();
    low.frame(true, true, 0, -1.2, range);
    expect(low.frame(true, true, EXPOSE_GLARE_MS, -1.2, range)).toBeCloseTo(-2, 5);
    low.answered(true);
    low.frame(true, true, 1000, -2, range);
    expect(low.frame(true, true, 1000 + EXPOSE_GLARE_MS, -2, range)).toBeNull();
  });

  it("leaves the person's own exposure: from where they set it, and as they move it while down", () => {
    const e = new ExposureOnGlare();
    e.frame(true, true, 0, 0.7, range);
    expect(e.frame(true, true, EXPOSE_GLARE_MS, 0.7, range)).toBeCloseTo(-0.3, 5);
    // The slider moved meanwhile (to +1): not put back.
    expect(e.frame(false, false, 3000, 1, range)).toBeNull();
    // Already at the bottom of the range: nothing to lower.
    const low = new ExposureOnGlare();
    low.frame(true, true, 0, -2, range);
    expect(low.frame(true, true, EXPOSE_GLARE_MS, -2, range)).toBeNull();
    // A camera that can't change it, or a refusal: never down.
    const none = new ExposureOnGlare();
    expect(none.frame(true, true, 0, 0, null)).toBeNull();
    expect(none.frame(true, true, EXPOSE_GLARE_MS, 0, null)).toBeNull();
    const refused = new ExposureOnGlare();
    refused.frame(true, true, 0, 0, range);
    refused.frame(true, true, EXPOSE_GLARE_MS, 0, range);
    refused.answered(false);
    expect(refused.isDown).toBe(false);
    expect(refused.frame(false, false, 3000, 0, range)).toBeNull();
  });
});

