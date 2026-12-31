import { describe, expect, it } from "vitest";
import { besideUsual, cutReason, jobBar } from "./deckJobs";

describe("what a deck does, in words", () => {
  it("says how far a count is from the usual range, whose ends are usual", () => {
    const beside = (count: number) => besideUsual({ count, low: 9, high: 13 });
    expect([8, 9, 13, 15].map(beside)).toEqual(["1 fewer than usual", "Usual", "Usual", "2 more than usual"]);
  });

  it("keeps the count and the range on the bar", () => {
    for (const j of [{ count: 0, low: 0, high: 1 }, { count: 40, low: 7, high: 11 }, { count: 10, low: 7, high: 11 }]) {
      const bar = jobBar(j);
      for (const at of Object.values(bar)) expect(at >= 0 && at <= 100, JSON.stringify(bar)).toBe(true);
    }
  });

  it("gives one reason for a card that could come out", () => {
    const base = { little: false, shares: [], rated_above: 55, of: 60 };
    expect(cutReason({ ...base, little: true, why: { kind: "apart" } })).toBe("Shares little with this deck, and isn't ramp, card draw, removal or protection.");
    expect(cutReason({ ...base, why: { kind: "crowded", job: "wipes", count: 5, high: 4 } })).toBe("One of 5 board wipes. Decks of these colors usually run up to 4.");
    expect(cutReason({ ...base, little: true, why: { kind: "weaker" } })).toBe("Shares little with this deck, and 55 of the other 60 cards compared are rated higher.");
    expect(cutReason({ ...base, shares: [{ what: "Vampire", cards: 18 }, { what: "death triggers", cards: 16 }], why: { kind: "weaker" } })).toBe("Shares Vampire and death triggers with this deck, but 55 of the other 60 cards compared are rated higher.");
    expect(cutReason({ ...base, why: { kind: "weaker" } })).toBe("By its rating: 55 of the other 60 cards compared are rated higher.");
  });
});
