import { describe, expect, it } from "vitest";
import {
  adjustColour,
  calibrationPages,
  DEFAULT_SETTINGS,
  grid,
  isOdd,
  lanczosResize,
  newProject,
  printProblem,
  qualityOf,
  qualitySummary,
  rankImages,
  sheetPages,
  slotsUnderMarks,
  tierOf,
  upscaleFor,
  writePdf,
  type PrintSettings,
  type RankImage,
} from "./index";

const settings = (over: Partial<PrintSettings> = {}): PrintSettings => ({ ...DEFAULT_SETTINGS, ...over });
const id = (n: string) => `1${n.padEnd(30, "x")}`;
const img = (n: string, dpi: number | null, over: Partial<RankImage> = {}): RankImage => ({ id: id(n), dpi, size: 1000, ...over });
const ids = (list: RankImage[]) => list.map((i) => i.id.slice(1).replace(/x+$/, ""));

describe("picture quality", () => {
  it("names each picture's tier from its dpi, an upscaled scan by what it began as", () => {
    expect([tierOf(1200), tierOf(800), tierOf(600), tierOf(300), tierOf(null)]).toEqual(["best", "great", "good", "low", null]);
    expect(qualityOf({ src: "mpc", id: id("a"), dpi: 1200 }).words).toBe("1200 dpi, best");
    expect(qualityOf({ src: "scryfall", id: "00000000-0000-0000-0000-000000000000" }).tier).toBe("low");
    const scan = qualityOf({ src: "mpc", id: id("b"), dpi: 1200, tags: ["Upscaled Scan"] });
    expect([scan.tier, scan.upscaledScan, scan.words]).toEqual(["good", true, "1200 dpi, an upscaled scan"]);
    expect(qualityOf({ src: "upload", key: "a".repeat(64) }).words).toBe("resolution unknown");
  });

  it("ranks the sharpest first, a holo stamp a step down when avoided, then most picked or MPC Autofill's order", () => {
    const list = [img("mid", 800), img("scan", 1200, { tags: ["Upscaled Scan"] }), img("best", 1200, { size: 10 }), img("bestbig", 1200, { size: 20 }), img("low", 300, { picks: 9 })];
    // Equally sharp: MPC Autofill's order, not the bigger file.
    expect(ids(rankImages(list, "quality"))).toEqual(["best", "bestbig", "mid", "scan", "low"]);
    const stamp = (i: string) => (i === id("bestbig") || i === id("best") ? true : i === id("mid") ? false : undefined);
    // Stamped 1200s count as 800, and tie with the stamp-free 800, which wins the tie.
    expect(ids(rankImages(list, "quality", { avoidStamp: true, stamp }))).toEqual(["mid", "best", "bestbig", "scan", "low"]);
    expect(ids(rankImages(list, "quality", { avoidStamp: false, stamp }))).toEqual(["best", "bestbig", "mid", "scan", "low"]);
    expect(ids(rankImages(list, "popular"))[0]).toBe("low");
    expect(ids(rankImages(list, "mpc", { avoidStamp: true, stamp }))).toEqual(["mid", "scan", "low", "best", "bestbig"]);
  });

  it("puts other art after the card as printed, by its tags or its file name", () => {
    const list = [img("gundam", 1210, { name: "Treasure (Gundam)" }), img("sketch", 1200, { name: "Arcane Signet (Sketch Dan Scott)" }), img("ai", 1200, { tags: ["AI Art"] }), img("plain", 1200, { name: "Treasure (Rachta Lin)" })];
    expect(ids(rankImages(list, "quality"))).toEqual(["plain", "gundam", "sketch", "ai"]);
    expect(isOdd({ name: "Sol Ring (Dom)" })).toBe(false);
    expect(isOdd({ name: "Customs Depot" })).toBe(false);
  });

  it("upscales only below the PDF's resolution: AI for small pictures, Lanczos for the rest", () => {
    const s = settings({ dpi: 1200, upscale: "ai" });
    expect([upscaleFor(1200, s), upscaleFor(800, s), upscaleFor(300, s)]).toEqual(["none", "lanczos", "ai"]);
    expect(upscaleFor(300, settings({ upscale: "bicubic" }))).toBe("bicubic");
    expect(upscaleFor(300, settings({ upscale: "off" }))).toBe("none");
    expect(upscaleFor(800, settings({ dpi: 800 }))).toBe("none");
  });

  it("sums up a project's pictures and names the low ones", () => {
    const p = newProject();
    p.cards = [
      { id: "a", name: "Sol Ring", count: 1, front: { src: "mpc", id: id("a"), dpi: 1200, stamp: true } },
      { id: "b", name: "Island", count: 1, front: { src: "scryfall", id: "00000000-0000-0000-0000-000000000000" } },
      { id: "c", name: "Delver", count: 1, backName: "Insectile Aberration", front: null },
    ];
    const q = qualitySummary(p);
    expect(q.tiers).toEqual({ best: 1, great: 0, good: 0, low: 1 });
    expect([q.missing, q.stamps, q.lowest]).toEqual([2, 1, [{ name: "Island", dpi: 300 }]]);
  });
});

describe("resizing and colour", () => {
  const solid = (w: number, h: number, v: number) => ({ data: new Uint8ClampedArray(w * h * 4).fill(v), width: w, height: h });

  it("keeps a flat colour flat whichever way it resizes", () => {
    for (const [w, h] of [[40, 60], [7, 9], [3, 3]] as const) {
      const out = lanczosResize(solid(10, 14, 200), w, h);
      expect([out.width, out.height]).toEqual([w, h]);
      expect(out.data.every((v) => v === 200)).toBe(true);
    }
  });

  it("keeps an edge sharp and in place when it doubles", () => {
    const src = solid(8, 1, 0);
    for (let x = 4; x < 8; x++) src.data.fill(255, x * 4, x * 4 + 4);
    const out = lanczosResize(src, 16, 1);
    const reds = Array.from({ length: 16 }, (_, x) => out.data[x * 4]!);
    expect(reds.slice(0, 6).every((v) => v < 20)).toBe(true);
    expect(reds.slice(10).every((v) => v > 235)).toBe(true);
    expect(reds[7]! < 128 && reds[8]! > 128).toBe(true);
  });

  it("changes colour only when asked", () => {
    const px = solid(2, 2, 100);
    adjustColour(px, { brightness: 0, contrast: 0, saturation: 0, gamma: 1 });
    expect(px.data[0]).toBe(100);
    adjustColour(px, { brightness: 20, contrast: 0, saturation: 0, gamma: 1 });
    expect(px.data[0]).toBe(120);
    const lifted = solid(1, 1, 64);
    adjustColour(lifted, { brightness: 0, contrast: 0, saturation: 0, gamma: 1.5 });
    expect(lifted.data[0]).toBeGreaterThan(90);
  });
});

describe("printing pitfalls", () => {
  const text = (parts: Uint8Array[]) => new TextDecoder("latin1").decode(Uint8Array.from(parts.flatMap((p) => [...p])));

  it("tells the print dialog actual size and the duplex edge, and turns a back page", () => {
    const pdf = text(writePdf([{ width: 100, height: 200, ops: [], rotate: 1 }], new Map(), { duplex: "short" }) as Uint8Array[]);
    expect(pdf).toContain("/ViewerPreferences << /PrintScaling /None /Duplex /DuplexFlipShortEdge >>");
    expect(pdf).toMatch(/q 0\.99\d* -0\.017\d* 0\.017\d* 0\.99\d* [-\d.]+ [-\d.]+ cm/);
  });

  it("counts a turn of the backs when it checks they stay on the page", () => {
    // Codex's case: Letter, 3 x 3, no bleed, backs 7.5 mm up and turned 3 degrees.
    expect(grid(settings({ bleed: 0, backOffsetY: -7.5 })).backProblem).toBeNull();
    expect(grid(settings({ bleed: 0, backOffsetY: -7.5, backRotate: 3 })).backProblem).toMatch(/run off/);
  });

  it("treats a dpi of 0 as unknown", () => {
    expect(qualityOf({ src: "mpc", id: id("z"), dpi: 0 }).words).toBe("resolution unknown");
  });

  it("still prints fronts when only the backs run off the page", () => {
    const g = grid(settings({ backOffsetY: -10 }));
    expect([printProblem(g, "fronts"), printProblem(g, "duplex")]).toEqual([null, expect.stringMatching(/backs run off/)]);
  });

  it("finds the cards a registration mark would print on", () => {
    const s = settings({ registration: "silhouette" });
    const g = grid(s);
    expect(slotsUnderMarks(g, s, [0, 1, 2, 3, 4, 5, 6, 7, 8]).length).toBeGreaterThan(0);
    expect(slotsUnderMarks(g, s, [4])).toEqual([]);
  });

  it("puts a 50 mm ruler on the calibration sheet and turns its back", () => {
    const [front, back] = calibrationPages(settings({ backRotate: -0.5 }));
    expect(front!.ops.some((o) => o.op === "text" && o.text.includes("50 mm"))).toBe(true);
    expect(back!.rotate).toBe(-0.5);
    const p = newProject();
    p.settings = settings({ backRotate: 1 });
    p.cards = [{ id: "a", name: "A", count: 1, front: null }];
    expect(sheetPages(p, "duplex", () => null).map((pg) => pg.rotate ?? 0)).toEqual([0, 1]);
  });
});
