// Different pictures on one card's copies (Bryan, 1 Jan 2027).
import { describe, expect, it } from "vitest";
import { applyMix, mixAdd, mixLines, mixRemove, mixStep, mixTotal, mixWithTotal, type MixRow } from "./mix";
import { MAX_CARDS, MAX_COPIES, newProject, type ImageRef, type PrintCard } from "./types";

const art = (n: number): ImageRef => ({ src: "upload", key: String(n).repeat(64).slice(0, 64) });
const rows = (...counts: number[]): MixRow[] => counts.map((count, i) => ({ id: `r${i}`, front: art(i), count }));
const counts = (r: MixRow[]) => r.map((x) => x.count);
const card = (id: string, more: Partial<PrintCard> = {}): PrintCard => ({ id, name: "Forest", count: 1, front: art(0), ...more });

describe("sharing copies out among pictures", () => {
  it("gives each new picture an even share", () => {
    let r = rows(12);
    const seen = [1, 2, 3].map((i) => counts((r = mixAdd(r, { id: `n${i}`, front: art(i) }, 12))));
    expect(seen).toEqual([[6, 6], [4, 4, 4], [3, 3, 3, 3]]);
    expect(counts(mixAdd(rows(5), { id: "n", front: art(1) }, 5))).toEqual([3, 2]);
    expect(counts(mixAdd(rows(5, 1), { id: "n", front: art(2) }, 6))).toEqual([3, 1, 2]);
  });

  it("adds a copy when there are more pictures than copies, and takes it back with the picture", () => {
    const two = mixAdd(rows(1), { id: "n", front: art(1) }, 1);
    expect(counts(two)).toEqual([1, 1]);
    expect(counts(mixRemove(two, "r0", 1))).toEqual([1]);
    expect(mixRemove(rows(3), "r0", 3)).toEqual(rows(3));
  });

  it("hands a removed picture's copies to the others", () => {
    expect(counts(mixRemove(rows(3, 3, 3, 3), "r1", 12))).toEqual([4, 4, 4]);
    // No more than a line holds.
    expect(counts(mixRemove(rows(MAX_COPIES, 50), "r1", 150))).toEqual([MAX_COPIES]);
  });

  it("moves one copy between pictures and keeps the total", () => {
    const up = mixStep(rows(2, 2), "r0", 1);
    expect(counts(up)).toEqual([3, 1]);
    expect(counts(mixStep(up, "r0", 1))).toEqual([3, 1]);
    expect(counts(mixStep(up, "r0", -1))).toEqual([2, 2]);
    expect(counts(mixStep(up, "r1", -1))).toEqual([3, 1]);
    expect(counts(mixStep(rows(4), "r0", -1))).toEqual([4]);
  });

  it("changes the total, each picture keeping one", () => {
    expect(counts(mixWithTotal(rows(3, 1), 5))).toEqual([3, 2]);
    expect(counts(mixWithTotal(rows(3, 1), 3))).toEqual([2, 1]);
    expect(counts(mixWithTotal(rows(3, 1), 1))).toEqual([1, 1]);
  });
});

describe("the lines a card's copies are on", () => {
  it("are the same card's with the same back, bleed and source", () => {
    const own = card("a");
    const cards = [own, card("b", { front: art(1) }), card("c", { name: "Island" }), card("d", { back: art(9) }), card("e", { bleed: 0 }), card("f", { from: "Elves" }), card("g", { token: true })];
    expect(mixLines(cards, own).map((c) => c.id)).toEqual(["a", "b"]);
    const dfc = card("h", { backName: "Other side", back: art(7) });
    expect(mixLines([dfc, card("i", { backName: "Other side", back: art(8) })], dfc).map((c) => c.id)).toEqual(["h", "i"]);
  });

  it("go in beside each other, like the card in everything else", () => {
    const p = { ...newProject(), cards: [card("x", { name: "Sol Ring" }), card("a", { count: 4, bleed: 0, reprints: ["0", "3"] }), card("y", { name: "Plains" })] };
    const next = applyMix(p, "a", [
      { id: "a", front: art(0), count: 2 },
      { id: "n", front: art(1), count: 2 },
    ]);
    expect(next.cards.map((c) => [c.id, c.count])).toEqual([["x", 1], ["a", 2], ["n", 2], ["y", 1]]);
    expect(next.cards[2]).toEqual({ id: "n", name: "Forest", count: 2, bleed: 0, front: art(1) });
    // Both marks still fit on the two copies left.
    expect(next.cards[1]!.reprints).toEqual(["0", "1"]);
    expect(mixTotal(next.cards)).toBe(mixTotal(p.cards));
  });

  it("go when their picture was taken out, and the rest of the project stays as it was", () => {
    const p = { ...newProject(), cards: [card("a"), card("x", { name: "Sol Ring" }), card("b", { front: art(1) })] };
    const next = applyMix(p, "a", [{ id: "n", front: art(2), count: 2 }]);
    expect(next.cards.map((c) => c.id)).toEqual(["n", "x"]);
    expect(next.cards[1]).toBe(p.cards[1]);
    expect(applyMix(p, "gone", rows(1))).toBe(p);
    const full = { ...p, cards: [card("a", { count: 2 }), ...Array.from({ length: MAX_CARDS - 1 }, (_, i) => card(`z${i}`, { name: "Plains" }))] };
    expect(applyMix(full, "a", [{ id: "a", front: art(0), count: 1 }, { id: "n", front: art(1), count: 1 }])).toBe(full);
  });
});
