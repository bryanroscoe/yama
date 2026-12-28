// The card found again in the cut its text is read from (refind.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Shot } from "./crops";
import { halfTurn } from "./image";
import { refindNote, REFIND_WAIT_MS, refound, sameWayUp, smallCopy } from "./refind";
import type { Quad, RgbaImage } from "./types";

const blank = (width: number, height: number): RgbaImage => ({ width, height, data: new Uint8ClampedArray(width * height * 4) });
/** A 1000 px tall card's cut, scaled by half to look at. */
const card: Quad = [[100, 100], [816, 100], [816, 1100], [100, 1100]];
const cut = (): Shot => ({ image: blank(1000, 1280), quad: card, capture: { lineAsked: true } });
const shift = (q: Quad, x: number, y: number) => q.map(([a, b]) => [a + x, b + y]) as Quad;
const half = (q: Quad) => q.map(([x, y]) => [x / 2, y / 2]) as Quad;

beforeEach(() => void vi.spyOn(console, "warn").mockImplementation(() => undefined));
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("smallCopy", () => {
  it("averages what each pixel covers, and never enlarges", () => {
    // Columns of 0 and 200, two of each: every pixel of a copy at a quarter covers both.
    const img = blank(8, 8);
    for (let i = 0; i < 64; i += 1) img.data.fill(i % 4 < 2 ? 0 : 200, i * 4, i * 4 + 4);
    const small = smallCopy(img, 2);
    expect([small.image.width, small.image.height, small.k]).toEqual([2, 2, 0.25]);
    expect([...small.image.data]).toEqual(Array(4).fill([100, 100, 100, 255]).flat());
    expect(smallCopy(img, 640)).toMatchObject({ k: 1, image: { width: 8, height: 8 } });
  });
});

describe("sameWayUp", () => {
  it("keeps the end that was up, whichever way round the finder gives the corners", () => {
    const moved = shift(card, 30, -12);
    for (const turned of [moved, halfTurn(moved), [moved[1], moved[2], moved[3], moved[0]] as Quad]) expect(sameWayUp(turned, card)).toEqual(moved);
    // A card the art read upside down stays so.
    expect(sameWayUp(moved, halfTurn(card))).toEqual(halfTurn(moved));
  });
});

describe("refound", () => {
  it("reads the card where it is in the cut, not where it was placed", async () => {
    // Slid 12% of its width right and 9% of its height down since.
    const now = shift(card, 86, 90);
    const refind = vi.fn(async (_image: RgbaImage, _was: Quad) => half(now) as Quad | null);
    const got = await refound(cut(), { refind });
    expect(refind.mock.calls[0]![0]).toMatchObject({ width: 500, height: 640 });
    expect(refind.mock.calls[0]![1]).toEqual(half(card));
    expect(got.quad).toEqual(now);
    // The cut itself and what the camera said of it stay, with what the second look did for Scanner diagnostics.
    expect(got).toMatchObject({ image: { width: 1000, height: 1280 }, capture: { lineAsked: true } });
    expect(refindNote(got)).toEqual({ refindMs: expect.any(Number), moved: 0.174 });
  });

  it("leaves the corners as they came when nothing there is this card", async () => {
    const part = half([[100, 100], [458, 100], [458, 600], [100, 600]]);
    const sliver = half([[100, 100], [160, 100], [816, 1100], [100, 1100]]);
    for (const found of [null, part, sliver]) {
      const got = await refound(cut(), { refind: async () => found });
      expect(got.quad).toEqual(card);
      expect(refindNote(got)).toEqual({ refindMs: expect.any(Number) });
    }
  });

  it("leaves them too when the finder fails, or isn't there to ask", async () => {
    expect((await refound(cut(), { refind: () => Promise.reject(new Error("The scanner is closed")) })).quad).toEqual(card);
    const as = cut();
    expect(await refound(as, null)).toBe(as);
    expect(await refound(as, {})).toBe(as);
    expect(refindNote(as)).toEqual({});
  });

  it("doesn't hold the read up for a finder that never answers", async () => {
    vi.useFakeTimers();
    const got = refound(cut(), { refind: () => new Promise(() => undefined) });
    await vi.advanceTimersByTimeAsync(REFIND_WAIT_MS);
    expect((await got).quad).toEqual(card);
  });
});
