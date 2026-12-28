import { newProject, type PrintCard } from "@yama/core/print";
import { describe, expect, it, vi } from "vitest";

vi.mock("./api", () => ({
  resolveCards: vi.fn(async (cards: { name: string }[]) => ({
    cards: cards.map((c) =>
      c.name === "Delver of Secrets"
        ? { name: c.name, found: true, oracle_id: "o-delver", card: "Delver of Secrets // Insectile Aberration", type: "Creature", mv: 1, colors: "U", token: false, back_name: "Insectile Aberration", printing: { id: "11111111-1111-4111-8111-111111111111", set: "isd", number: "51" } }
        : c.name === "Treasure"
          ? { name: c.name, found: true, oracle_id: "o-treasure", card: "Treasure", type: "Token Artifact", mv: 0, colors: "", token: true, back_name: null, printing: null }
          : { name: c.name, found: false },
    ),
  })),
  searchMpc: vi.fn(async (cards: string[], tokens: string[]) => ({
    cards: Object.fromEntries(cards.map((n) => [n, n === "Insectile Aberration" ? [] : [{ id: `${"m".repeat(20)}${n.length}`, name: `${n}.png`, source: "Chilli", dpi: 1200, size: null, ext: "png" }]])),
    tokens: Object.fromEntries(tokens.map((n) => [n, [{ id: "t".repeat(25), name: "Treasure.png", source: "Tokens", dpi: 800, size: null, ext: "png" }]])),
    cardbacks: [{ id: "b".repeat(25), name: "Back.png", source: "Backs", dpi: 800, size: null, ext: "png" }],
    source: "MPC Autofill",
    fetched_at: "2026-12-06T00:00:00Z",
  })),
}));

// Holo stamps, as stamps.ts would find them: by image id.
const stamps = vi.hoisted(() => new Map<string, boolean>());
vi.mock("./stamps", () => ({
  checkStamp: vi.fn(async (id: string) => stamps.get(id) ?? false),
  knownStamp: (id: string) => stamps.get(id),
}));

const { mpcOrderOf, readRange } = await import("./ExportDialog");
const { addLines, fillPictures, linesFromText, stampPass, swappedFaces, withStampPass } = await import("./fill");
const { asIsBleed, asIsYamaBleed, coversStamp, jpegQuality, tileCardLayout, uploadCrop, upscaleMethod } = await import("./render");
const api = await import("./api");
const settingsOf = (prefer: "mpc" | "scryfall") => ({ prefer, imageOrder: "quality" as const, avoidStamp: true });

describe("sheet ranges", () => {
  it("reads 1-3, 5 and refuses what isn't a sheet", () => {
    expect(readRange("", 4)).toEqual([0, 1, 2, 3]);
    expect(readRange("1-2, 4", 4)).toEqual([0, 1, 3]);
    expect(readRange("2 2", 4)).toEqual([1]);
    expect(readRange("0", 4)).toBeNull();
    expect(readRange("3-1", 4)).toBeNull();
    expect(readRange("5", 4)).toBeNull();
    expect(readRange("a", 4)).toBeNull();
  });
});

describe("adding cards", () => {
  it("looks names up, gives each face MPC Autofill's best scan, else Scryfall's printing, and tokens their own", async () => {
    const lines = await linesFromText("2 Delver of Secrets\n1 Treasure\nMy Custom Card");
    expect(lines.map((l) => [l.name, l.count, l.backName ?? null, !!l.token])).toEqual([
      ["Delver of Secrets // Insectile Aberration", 2, "Insectile Aberration", false],
      ["Treasure", 1, null, true],
      ["My Custom Card", 1, null, false],
    ]);
    const { cards, mpc } = await fillPictures(lines, settingsOf("mpc"), true);
    expect(cards[0]!.front).toMatchObject({ src: "mpc", source: "Chilli", dpi: 1200 });
    // MPC Autofill has no scan of the back face: Scryfall's printing's back.
    expect(cards[0]!.back).toEqual({ src: "scryfall", id: "11111111-1111-4111-8111-111111111111", face: "back", set: "isd", number: "51" });
    expect(cards[1]!.front).toMatchObject({ src: "mpc", id: "t".repeat(25) });
    expect(cards[2]!.front).toMatchObject({ src: "mpc" });
    expect(mpc?.cardbacks.length).toBe(1);
    expect(cards.some((c) => "printing" in c)).toBe(false);

    const scry = await fillPictures(await linesFromText("Delver of Secrets"), settingsOf("scryfall"));
    expect(scry.cards[0]!.front).toMatchObject({ src: "scryfall", face: "front" });
    expect(scry.mpc).toBeNull();
    // Scryfall first, but it has no printing of a custom card: MPC Autofill fills it.
    const custom = await fillPictures(await linesFromText("Delver of Secrets\nMy Custom Card"), settingsOf("scryfall"));
    expect(custom.cards.map((c) => c.front?.src)).toEqual(["scryfall", "mpc"]);
  });

  it("keeps a back named on a line, on any card", async () => {
    const [line] = await linesFromText("1 My Custom Card [mpc:aaaaaaaaaaaaaaaaaaaaaaaaa] [mpc-back:bbbbbbbbbbbbbbbbbbbbbbbbb]");
    // Named on the line: the person's choice, which the holo stamp pass leaves alone.
    expect(line!.front).toEqual({ src: "mpc", id: "a".repeat(25), picked: true });
    expect(line!.back).toEqual({ src: "mpc", id: "b".repeat(25), picked: true });
  });

  it("adds a card already there with the same pictures to its count, and past 100 copies makes another line", () => {
    const sol = (id: string, count: number): PrintCard => ({ id, name: "Sol Ring", count, front: { src: "mpc", id: "s".repeat(25) } });
    const p = { ...newProject(), cards: [sol("a", 1)] };
    const next = addLines(p, [sol("b", 2), { ...sol("c", 1), front: { src: "mpc", id: "x".repeat(25) } }]);
    expect(next.cards.map((c) => [c.id, c.count])).toEqual([
      ["a", 3],
      ["c", 1],
    ]);
    expect(next.added).toBe(3);
    const many = addLines(p, [sol("b", 60), sol("c", 60)]);
    expect(many.cards.map((c) => c.count)).toEqual([100, 21]);
    expect(many.added).toBe(120);
  });

  it("keeps the person's pick when a line adds to one Yama picked the same picture for", () => {
    const ref = { src: "mpc" as const, id: "s".repeat(25) };
    const p = { ...newProject(), cards: [{ id: "a", name: "Sol Ring", count: 1, front: { ...ref, auto: true, stamp: false } }] };
    const next = addLines(p, [{ id: "b", name: "Sol Ring", count: 1, front: { ...ref, picked: true } }]);
    expect(next.cards).toHaveLength(1);
    expect(next.cards[0]!.front).toEqual({ ...ref, picked: true, stamp: false });
    // Yama's own pick added to the person's: still theirs.
    const theirs = { ...newProject(), cards: [{ id: "a", name: "Sol Ring", count: 1, front: { ...ref, picked: true } }] };
    expect(addLines(theirs, [{ id: "b", name: "Sol Ring", count: 1, front: { ...ref, auto: true } }]).cards[0]!.front).toEqual({ ...ref, picked: true });
  });

  it("gives a card MPC Autofill's sharpest image of the card as printed, not its first", async () => {
    vi.mocked(api.searchMpc).mockResolvedValueOnce({
      cards: {
        "Sol Ring": [
          { id: "1".repeat(25), name: "a.png", source: "First maker", dpi: 800, size: 9, ext: "png" },
          { id: "2".repeat(25), name: "b.png", source: "Alt art", dpi: 1200, size: 9, ext: "png", tags: ["Custom Art"] },
          { id: "3".repeat(25), name: "c.png", source: "Sharp", dpi: 1200, size: 5, ext: "png" },
        ],
      },
      tokens: {},
      cardbacks: [],
      source: "MPC Autofill",
      fetched_at: "2026-12-07T00:00:00Z",
    });
    const { cards } = await fillPictures([{ id: "x", name: "Sol Ring", count: 1, front: null }], settingsOf("mpc"));
    expect(cards[0]!.front).toMatchObject({ src: "mpc", id: "3".repeat(25), source: "Sharp" });
  });

  it("still adds the cards with Scryfall's pictures when MPC Autofill doesn't answer", async () => {
    vi.mocked(api.searchMpc).mockRejectedValueOnce(new Error("MPC Autofill (mpcfill.com) didn't answer"));
    const { cards, mpcError } = await fillPictures(await linesFromText("Delver of Secrets\nMy Custom Card"), settingsOf("mpc"), true);
    expect(mpcError).toBeTruthy();
    expect(cards.map((c) => c.front?.src ?? null)).toEqual(["scryfall", null]);
  });
});

describe("the holo stamp pass", () => {
  const img = (n: string, dpi: number) => ({ id: n.repeat(25), name: `${n}.png`, source: n, dpi, size: 1, ext: "png" });
  const project = () => {
    const p = newProject();
    p.cards = [
      { id: "a", name: "Sol Ring", count: 1, front: { src: "mpc", id: "s".repeat(25), dpi: 1200, auto: true } },
      { id: "b", name: "Island", count: 1, front: { src: "mpc", id: "i".repeat(25), dpi: 1200, auto: true } },
      { id: "c", name: "Arcane Signet", count: 1, front: { src: "mpc", id: "g".repeat(25), dpi: 1200, picked: true } },
    ];
    return p;
  };
  const images = (name: string) => (name === "Sol Ring" ? [img("s", 1200), img("t", 1200), img("u", 800)] : name === "Island" ? [img("i", 1200), img("j", 600)] : undefined);

  it("swaps a stamped picture for one without, as sharp or a step down, and leaves hand-picked ones alone", async () => {
    stamps.clear();
    stamps.set("s".repeat(25), true).set("t".repeat(25), true).set("u".repeat(25), false);
    stamps.set("i".repeat(25), true).set("j".repeat(25), false);
    const p = project();
    const found = await stampPass(p, images);
    // Sol Ring: both 1200s have one, the 800 hasn't: it takes the 800. Island: the only one without is 600, two steps down: it keeps its stamp.
    expect(found.get("a:front")?.pick).toMatchObject({ id: "u".repeat(25), stamp: false });
    expect(found.get("b:front")?.pick).toMatchObject({ id: "i".repeat(25), stamp: true });
    expect(found.has("c:front")).toBe(false);
    const looked = new Map([["a:front", "s".repeat(25)], ["b:front", "i".repeat(25)]]);
    const next = withStampPass(p, found, looked);
    expect(next.cards.map((c) => (c.front?.src === "mpc" ? [c.front.id[0], c.front.stamp ?? null] : null))).toEqual([["u", false], ["i", true], ["g", null]]);
    // A face changed since it was looked at keeps its new picture.
    const moved = { ...p, cards: p.cards.map((c) => (c.id === "a" ? { ...c, front: { src: "mpc" as const, id: "z".repeat(25) } } : c)) };
    expect(withStampPass(moved, found, looked).cards[0]!.front).toMatchObject({ id: "z".repeat(25) });
    // Stamps no longer avoided, or the card renamed, while the pass ran: only the stamp goes in.
    const off = { ...p, settings: { ...p.settings, avoidStamp: false } };
    expect(withStampPass(off, found, looked).cards[0]!.front).toMatchObject({ id: "s".repeat(25), stamp: true });
    const renamed = { ...p, cards: p.cards.map((c) => (c.id === "a" ? { ...c, name: "Sol Talisman" } : c)) };
    expect(withStampPass(renamed, found, looked).cards[0]!.front).toMatchObject({ id: "s".repeat(25), stamp: true });
  });

  it("never swaps a picture it didn't pick: one named on a list, an order's, or an older project's", async () => {
    stamps.clear();
    stamps.set("s".repeat(25), true).set("u".repeat(25), false);
    const p = project();
    p.cards[0]!.front = { src: "mpc", id: "s".repeat(25), dpi: 1200 };
    const found = await stampPass(p, images);
    expect(found.get("a:front")?.pick).toMatchObject({ id: "s".repeat(25), stamp: true });
  });

  it("never swaps for a picture more than a step below, even ranked by most picked", async () => {
    stamps.clear();
    stamps.set("s".repeat(25), true).set("p".repeat(25), false).set("u".repeat(25), false);
    const p = { ...project(), settings: { ...project().settings, imageOrder: "popular" as const } };
    const list = (name: string) => (name === "Sol Ring" ? [img("s", 1200), { ...img("p", 300), picks: 50 }, img("u", 800)] : undefined);
    const found = await stampPass(p, list);
    expect(found.get("a:front")?.pick).toMatchObject({ id: "u".repeat(25), stamp: false });
  });

  it("counts each face swapped", () => {
    const p = project();
    p.cards[0]!.back = { src: "mpc", id: "b".repeat(25) };
    const after = { ...p, cards: p.cards.map((c, i) => (i === 0 ? { ...c, front: { src: "mpc" as const, id: "x".repeat(25) }, back: { src: "mpc" as const, id: "y".repeat(25) } } : c)) };
    expect(swappedFaces(p, after)).toBe(2);
    expect(swappedFaces(p, p)).toBe(0);
  });

  it("only records stamps when the project doesn't avoid them", async () => {
    stamps.clear();
    stamps.set("s".repeat(25), true).set("u".repeat(25), false);
    const p = { ...project(), settings: { ...project().settings, avoidStamp: false } };
    const found = await stampPass(p, images);
    expect(found.get("a:front")?.pick).toMatchObject({ id: "s".repeat(25), stamp: true });
  });
});

describe("a MakePlayingCards order from a project", () => {
  const base = () => {
    const p = newProject("Order");
    p.cards = [
      { id: "a", name: "Sol Ring", count: 2, front: { src: "mpc", id: "s".repeat(25) } },
      { id: "b", name: "Delver of Secrets", count: 1, backName: "Insectile Aberration", front: { src: "mpc", id: "d".repeat(25) }, back: { src: "mpc", id: "i".repeat(25) } },
    ];
    p.back = { src: "mpc", id: "b".repeat(25) };
    return p;
  };

  it("is the cards in print order, each picture once (defaulting DFCs to deck front + two-sided)", () => {
    const { order, problem } = mpcOrderOf(base(), "(S30) Standard Smooth", false);
    expect(problem).toBeNull();
    expect(order!.quantity).toBe(4);
    expect(order!.fronts.map((f) => [f.id, f.slots])).toEqual([
      ["s".repeat(25), [0, 1]],
      ["d".repeat(25), [2, 3]],
    ]);
    expect(order!.backs).toEqual([expect.objectContaining({ id: "i".repeat(25), slots: [3] })]);
    expect(order!.cardback).toBe("b".repeat(25));

    const behind = { ...base(), settings: { ...base().settings, dfcBacks: "behind" as const, dfcOwnSheet: false } };
    const { order: oneCard } = mpcOrderOf(behind, "(S30) Standard Smooth", false);
    expect(oneCard!.quantity).toBe(3);
    expect(oneCard!.fronts.map((f) => [f.id, f.slots])).toEqual([
      ["s".repeat(25), [0, 1]],
      ["d".repeat(25), [2]],
    ]);
    expect(oneCard!.backs).toEqual([expect.objectContaining({ id: "i".repeat(25), slots: [2] })]);
  });

  it("says why it can't be one", () => {
    const scry = base();
    scry.cards[0]!.front = { src: "scryfall", id: "11111111-1111-4111-8111-111111111111", face: "front" };
    expect(mpcOrderOf(scry, "(S30) Standard Smooth", false).problem).toMatch(/MPC Autofill picture for every face: Sol Ring/);
    const noBack = { ...base(), back: null };
    expect(mpcOrderOf(noBack, "(S30) Standard Smooth", false).problem).toMatch(/card back/);
    const delverBack = base();
    delverBack.cards[1]!.back = null;
    expect(mpcOrderOf(delverBack, "(S30) Standard Smooth", false).problem).toMatch(/Insectile Aberration has another kind of picture or none/);
  });

  it("keeps each line's own pictures: a second Sol Ring's art, a plain card's own back", () => {
    const p = base();
    p.settings = { ...p.settings, dfcBacks: "behind", dfcOwnSheet: false };
    p.cards.push({ id: "c", name: "Sol Ring", count: 1, front: { src: "mpc", id: "z".repeat(25) }, back: { src: "mpc", id: "k".repeat(25) } });
    const { order, problem } = mpcOrderOf(p, "(S30) Standard Smooth", false);
    expect(problem).toBeNull();
    expect(order!.fronts.map((f) => [f.id, f.slots])).toEqual([
      ["s".repeat(25), [0, 1]],
      ["d".repeat(25), [2]],
      ["z".repeat(25), [3]],
    ]);
    expect(order!.backs.map((b) => [b.id, b.slots])).toEqual([
      ["i".repeat(25), [2]],
      ["k".repeat(25), [3]],
    ]);
    // Every card has its own back: one of them stands as MakePlayingCards' common back.
    const own = { ...base(), back: null, cards: [{ id: "x", name: "Sol Ring", count: 1, front: { src: "mpc" as const, id: "s".repeat(25) }, back: { src: "mpc" as const, id: "k".repeat(25) } }] };
    expect(mpcOrderOf(own, "(S30) Standard Smooth", false).order?.cardback).toBe("k".repeat(25));
  });
});

describe("redrawing a picture", () => {
  const magic = { cardW: 63, cardH: 88 };
  it("paints out stamps only where one can be: never on Yama's scanned back", () => {
    const on = { coverStamp: true };
    expect(coversStamp({ src: "scryfall", id: "x" }, on)).toBe(true);
    expect(coversStamp({ src: "mpc", id: "s".repeat(25), stamp: false }, on)).toBe(false);
    expect(coversStamp({ src: "yama", id: "magic-back", picked: true }, on)).toBe(false);
    expect(coversStamp({ src: "scryfall", id: "x" }, { coverStamp: false })).toBe(false);
    expect(coversStamp({ src: "scryfall", id: "x" }, { coverStamp: "spot" })).toBe("spot");
  });
  it("never crops an upload shaped like the card, with or without its own bleed", () => {
    expect(uploadCrop({ width: 630, height: 880 }, magic, 3)).toBeNull();
    expect(uploadCrop({ width: 690, height: 940 }, magic, 0)).toBeNull();
    expect(uploadCrop({ width: 720, height: 970 }, magic, 1)).toBeNull();
  });
  it("crops a photo of another shape to the card and the bleed asked for, centred", () => {
    const c = uploadCrop({ width: 4000, height: 3000 }, magic, 3)!;
    expect(c.h).toBe(3000);
    expect(c.w / c.h).toBeCloseTo(69 / 94, 3);
    expect(c.x).toBe(Math.round((4000 - c.w) / 2));
    expect(c.y).toBe(0);
  });
  it("upscales a picture too big for the AI by Lanczos", () => {
    const s = { dpi: 1200 as const, upscale: "ai" as const };
    expect(upscaleMethod(400, 1.2e6, s)).toBe("ai");
    expect(upscaleMethod(400, 6e6, s)).toBe("lanczos");
    expect(upscaleMethod(1200, 6e6, s)).toBe("none");
  });

  it("redraws an MPC Autofill picture whose bleed falls short of what the backs' outside edges need", async () => {
    const { DEFAULT_SETTINGS } = await import("@yama/core/print");
    const s = { ...DEFAULT_SETTINGS, bleed: 2 };
    // 69 × 94 mm at 1200 dpi: a Magic card with 3 mm of bleed.
    const jpeg = { width: 3260, height: 4441 };
    expect(asIsBleed(jpeg, s, 2)).toBeCloseTo(3, 1);
    // 2 mm of sheet bleed and 2 more on the backs' outside: 4 mm, more than it has.
    expect(asIsBleed(jpeg, s, 4)).toBeNull();
  });

  it("passes bleed-tolerant Yama backs with 6 mm real bleed straight through up to 6 mm need, and redraws when smaller or tinted", async () => {
    const { CARD_SIZES, DEFAULT_SETTINGS, YAMA_PICTURES } = await import("@yama/core/print");
    const spec = YAMA_PICTURES["proxy-back-bleed"];
    // 75 × 100 mm at 1200 dpi (63 × 88 mm card + 6 mm real bleed on all four sides).
    const jpeg = { width: 3543, height: 4724 };
    expect(asIsYamaBleed(jpeg, spec, DEFAULT_SETTINGS, 3)).toBeCloseTo(6, 2);
    expect(asIsYamaBleed(jpeg, spec, DEFAULT_SETTINGS, 6)).toBeCloseTo(6, 2);
    expect(asIsYamaBleed(jpeg, spec, { ...DEFAULT_SETTINGS, dpi: 800 }, 5)).toBeCloseTo(6, 2);
    // Past 6 mm, at 300 dpi (needs downsampling), on Japanese cards (different aspect), or on 0-bleed / tiled backs -> redraw.
    expect(asIsYamaBleed(jpeg, spec, DEFAULT_SETTINGS, 7)).toBeNull();
    expect(asIsYamaBleed(jpeg, spec, { ...DEFAULT_SETTINGS, dpi: 300 }, 3)).toBeNull();
    expect(asIsYamaBleed(jpeg, spec, { ...DEFAULT_SETTINGS, card: "japanese", cardW: CARD_SIZES.japanese.w, cardH: CARD_SIZES.japanese.h }, 3)).toBeNull();
    expect(asIsYamaBleed(jpeg, YAMA_PICTURES["proxy-back"], DEFAULT_SETTINGS, 1)).toBeNull();
    expect(asIsYamaBleed({ width: 1208, height: 1208 }, YAMA_PICTURES["arcane-filigree-tile"], DEFAULT_SETTINGS, 3)).toBeNull();

    // Standalone tile ZIP cards stay full 1200 dpi for Magic size, and cap within MAX_PIXELS (24M) on giant 300 × 300 mm custom cards while preserving physical tile period.
    const tileSpec = YAMA_PICTURES["arcane-filigree-tile"];
    const stdTile = tileCardLayout(tileSpec, { dpi: 1200, cardW: 63, cardH: 88 }, 3);
    expect(stdTile.width).toBe(Math.floor((69 * 1200) / 25.4));
    expect(stdTile.tilePx).toBeCloseTo(1200, 1);
    const hugeTile = tileCardLayout(tileSpec, { dpi: 1200, cardW: 300, cardH: 300 }, 1);
    expect(hugeTile.width * hugeTile.height).toBeLessThanOrEqual(24e6);
    expect(hugeTile.tilePx / hugeTile.width).toBeCloseTo(25.4 / 302, 3);
  });

  it("saves redrawn pictures at JPEG 100 unless a smaller file is asked for", async () => {
    const { DEFAULT_SETTINGS } = await import("@yama/core/print");
    expect(jpegQuality(DEFAULT_SETTINGS)).toBe(1);
    expect(jpegQuality({ pictureQuality: "smaller" })).toBe(0.92);
  });
});
