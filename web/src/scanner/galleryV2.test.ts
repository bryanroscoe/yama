import { afterEach, describe, expect, it, vi } from "vitest";
import { galleryOfV2, readGalleryV2, sha256Hex } from "./galleryV2";
import { cachedFile } from "./scanCache";
import { homography, rint, wholeCard, WHOLE } from "./warp";
import type { Quad, RgbaImage } from "./types";
import { ygv2 } from "./galleryV2.fixture";

const rows = [
  ["a", "Sol Ring", "ecc", "57", "ill-a", "normal", 30],
  ["b", "Island", "fdn", "272", "ill-b", "normal", 400],
  ["c-1", "Delver of Secrets", "isd", "51", "ill-c", "transform", 3],
];

describe("the v2 gallery", () => {
  const bytes = ygv2(rows, [[1, 0, 0, 0], [0, 1, 0, 0], [0.6, 0.8, 0, 0]], [0, 0.05, 0]);

  it("reads the file's artworks and vectors", () => {
    const g = readGalleryV2(bytes);
    expect(g.count).toBe(3);
    expect(g.dim).toBe(4);
    expect(g.arts.map((a) => [a.id, a.name, a.illustrationId, a.printings])).toEqual([
      ["a", "Sol Ring", "ill-a", 30],
      ["b", "Island", "ill-b", 400],
      ["c-1", "Delver of Secrets", "ill-c", 3],
    ]);
    expect(Array.from(galleryOfV2(g).row(2)).map((x) => Math.round(x * 100) / 100)).toEqual([0.6, 0.8, 0, 0]);
  });

  it("scores a row as its cosine less its penalty, then the model's calibration", () => {
    const g = readGalleryV2(bytes);
    const e = Float32Array.from([0, 1, 0, 0]);
    const plain = galleryOfV2(g).search(e, [0, 1, 2], 3);
    expect(plain.map((m) => m.index)).toEqual([1, 2, 0]);
    expect(plain[0]!.score).toBeCloseTo(0.95, 2);
    const calibrated = galleryOfV2(g, [2, -1]).search(e, [0, 1, 2], 2);
    expect(calibrated.map((m) => m.index)).toEqual([1, 2]);
    expect(calibrated[0]!.score).toBeCloseTo(0.9, 2);
    // Only the rows asked about.
    expect(galleryOfV2(g).search(e, [0], 5).map((m) => m.index)).toEqual([0]);
    // Non-unit vectors are normalised defensively, and zero/non-finite vectors return nothing.
    expect(galleryOfV2(g).search(Float32Array.from([0, 3, 0, 0]), [0, 1, 2], 1)[0]!.score).toBeCloseTo(0.95, 2);
    expect(galleryOfV2(g).search(Float32Array.from([0, 0, 0, 0]), [0, 1, 2], 3)).toEqual([]);
  });

  it("refuses a file that isn't one or doesn't add up", () => {
    expect(() => readGalleryV2(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]))).toThrow(/v2 art gallery/);
    expect(() => readGalleryV2(bytes.subarray(0, bytes.length - 1))).toThrow(/v2 art gallery/);
    const badScale = ygv2(rows, [[1, 0, 0, 0], [0, 1, 0, 0], [0.6, 0.8, 0, 0]], [0, Number.NaN, 0]);
    expect(() => readGalleryV2(badScale)).toThrow(/v2 art gallery/);
  });

  it("evicts tampered cached bytes and refuses bad downloads before caching", async () => {
    const good = new TextEncoder().encode("good-gallery-bytes");
    const bad = new TextEncoder().encode("evil-gallery-bytes");
    const goodSha = await sha256Hex(good);
    const store = new Map<string, Uint8Array>([["https://yama.test/g.ygv2", bad]]);
    const deleted: string[] = [];
    vi.stubGlobal("self", { location: { origin: "https://yama.test" } });
    vi.stubGlobal("caches", {
      open: async () => ({
        async match(url: string) {
          const hit = store.get(url);
          return hit ? new Response(hit.slice()) : undefined;
        },
        async put(url: string, res: Response) {
          store.set(url, new Uint8Array(await res.arrayBuffer()));
        },
        async delete(url: string) {
          deleted.push(url);
          return store.delete(url);
        },
      }),
    });
    let nextFetch = good;
    vi.stubGlobal("fetch", async () => new Response(nextFetch.slice()));
    try {
      const got = await cachedFile("https://yama.test/g.ygv2", good.length, () => undefined, goodSha);
      expect(got).toEqual(good);
      expect(deleted).toEqual(["https://yama.test/g.ygv2"]);
      expect(store.get("https://yama.test/g.ygv2")).toEqual(good);

      store.clear();
      nextFetch = bad;
      await expect(cachedFile("https://yama.test/g.ygv2", good.length, () => undefined, goodSha)).rejects.toThrow(/Checksum mismatch/);
      expect(store.has("https://yama.test/g.ygv2")).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("the whole-card warp", () => {
  it("rounds half to even", () => {
    expect([0.5, 1.5, 2.5, 2.4, 2.6, 254.5].map(rint)).toEqual([0, 2, 2, 2, 3, 254]);
  });

  it("maps the unit square's corners onto the quad", () => {
    const q: Quad = [[10, 20], [300, 30], [290, 420], [5, 400]];
    const m = homography(q);
    const at = (u: number, v: number) => {
      const z = m[6]! * u + m[7]! * v + 1;
      return [(m[0]! * u + m[1]! * v + m[2]!) / z, (m[3]! * u + m[4]! * v + m[5]!) / z];
    };
    for (const [[u, v], p] of [[[0, 0], q[0]], [[1, 0], q[1]], [[1, 1], q[2]], [[0, 1], q[3]]] as const) {
      expect(at(u, v)[0]).toBeCloseTo(p[0], 6);
      expect(at(u, v)[1]).toBeCloseTo(p[1], 6);
    }
  });

  it("gives back a 224 × 224 frame's pixels at its own corners, normalised", () => {
    const w = WHOLE;
    const data = new Uint8ClampedArray(w * w * 4);
    for (let i = 0; i < w * w; i += 1) {
      data[i * 4] = i % 251;
      data[i * 4 + 1] = (i * 7) % 256;
      data[i * 4 + 2] = 200;
      data[i * 4 + 3] = 255;
    }
    const frame: RgbaImage = { width: w, height: w, data };
    const rounded = new Uint8Array(3 * w * w);
    // A pixel's value is at its centre's whole-number coordinates, so the frame's edges are half a pixel out.
    const out = wholeCard(frame, [[-0.5, -0.5], [w - 0.5, -0.5], [w - 0.5, w - 0.5], [-0.5, w - 0.5]], w, rounded);
    expect(out.length).toBe(3 * w * w);
    // Pixel centres land on pixel centres: no blur.
    for (const i of [0, 1, 777, w * w - 1]) {
      expect(rounded[i]).toBe(i % 251);
      expect(rounded[w * w + i]).toBe((i * 7) % 256);
      expect(rounded[2 * w * w + i]).toBe(200);
    }
    expect(out[0]).toBeCloseTo((0 / 255 - 0.485) / 0.229, 5);
    expect(out[2 * w * w]).toBeCloseTo((200 / 255 - 0.406) / 0.225, 5);
  });

  it("reads zeros past the frame's edge", () => {
    const frame: RgbaImage = { width: 4, height: 4, data: new Uint8ClampedArray(64).fill(255) };
    const rounded = new Uint8Array(3 * 8 * 8);
    wholeCard(frame, [[-4, -4], [8, -4], [8, 8], [-4, 8]], 8, rounded);
    expect(rounded[0]).toBe(0);
    expect(rounded[3 * 8 + 3]).toBe(255);
  });

  it("emits normalized zeros without NaN and zeroes rounded on degenerate or singular quads", () => {
    const frame: RgbaImage = { width: 8, height: 8, data: new Uint8ClampedArray(8 * 8 * 4).fill(255) };
    const quads: Quad[] = [
      [[1, 1], [1, 1], [1, 1], [1, 1]],
      [[1, 1], [1, 1], [3, 3], [1, 3]],
    ];
    for (const q of quads) {
      const rounded = new Uint8Array(3 * 64).fill(255);
      const out = wholeCard(frame, q, 8, rounded);
      expect(Array.from(out).every(Number.isFinite)).toBe(true);
      expect(Array.from(rounded).every((v) => v === 0)).toBe(true);
      expect(out[0]).toBeCloseTo(-0.485 / 0.229, 5);
      expect(out[64]).toBeCloseTo(-0.456 / 0.224, 5);
      expect(out[128]).toBeCloseTo(-0.406 / 0.225, 5);
    }
  });
});
