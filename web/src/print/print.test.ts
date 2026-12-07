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

const { mpcOrderOf, readRange } = await import("./ExportDialog");
const { addLines, fillPictures, linesFromText } = await import("./fill");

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
    const { cards, mpc } = await fillPictures(lines, "mpc", true);
    expect(cards[0]!.front).toMatchObject({ src: "mpc", source: "Chilli", dpi: 1200 });
    // MPC Autofill has no scan of the back face: Scryfall's printing's back.
    expect(cards[0]!.back).toEqual({ src: "scryfall", id: "11111111-1111-4111-8111-111111111111", face: "back", set: "isd", number: "51" });
    expect(cards[1]!.front).toMatchObject({ src: "mpc", id: "t".repeat(25) });
    expect(cards[2]!.front).toMatchObject({ src: "mpc" });
    expect(mpc?.cardbacks.length).toBe(1);
    expect(cards.some((c) => "printing" in c)).toBe(false);

    const scry = await fillPictures(await linesFromText("Delver of Secrets"), "scryfall");
    expect(scry.cards[0]!.front).toMatchObject({ src: "scryfall", face: "front" });
    expect(scry.mpc).toBeNull();
    // Scryfall first, but it has no printing of a custom card: MPC Autofill fills it.
    const custom = await fillPictures(await linesFromText("Delver of Secrets\nMy Custom Card"), "scryfall");
    expect(custom.cards.map((c) => c.front?.src)).toEqual(["scryfall", "mpc"]);
  });

  it("keeps a back named on a line, on any card", async () => {
    const [line] = await linesFromText("1 My Custom Card [mpc:aaaaaaaaaaaaaaaaaaaaaaaaa] [mpc-back:bbbbbbbbbbbbbbbbbbbbbbbbb]");
    expect(line!.front).toEqual({ src: "mpc", id: "a".repeat(25) });
    expect(line!.back).toEqual({ src: "mpc", id: "b".repeat(25) });
  });

  it("adds a card already there with the same pictures to its count", () => {
    const sol = (id: string, count: number): PrintCard => ({ id, name: "Sol Ring", count, front: { src: "mpc", id: "s".repeat(25) } });
    const p = { ...newProject(), cards: [sol("a", 1)] };
    const next = addLines(p, [sol("b", 2), { ...sol("c", 1), front: { src: "mpc", id: "x".repeat(25) } }]);
    expect(next.cards.map((c) => [c.id, c.count])).toEqual([
      ["a", 3],
      ["c", 1],
    ]);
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

  it("is the cards in print order, each picture once", () => {
    const { order, problem } = mpcOrderOf(base(), "(S30) Standard Smooth", false);
    expect(problem).toBeNull();
    expect(order!.quantity).toBe(3);
    expect(order!.fronts.map((f) => [f.id, f.slots])).toEqual([
      ["s".repeat(25), [0, 1]],
      ["d".repeat(25), [2]],
    ]);
    expect(order!.backs).toEqual([expect.objectContaining({ id: "i".repeat(25), slots: [2] })]);
    expect(order!.cardback).toBe("b".repeat(25));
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
