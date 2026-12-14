import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";
import { WhyBracketPanel, comboResult, gameChangersAt } from "./WhyBracket";

describe("Why this bracket", () => {
  it("strikes the Game Changers a swap bag takes out", () => {
    expect(gameChangersAt(["Demonic Tutor", "The One Ring"], new Set(["Demonic Tutor"]))).toEqual([
      { name: "Demonic Tutor", out: true },
      { name: "The One Ring", out: false },
    ]);
    expect(gameChangersAt(null, new Set())).toEqual([]);
  });

  it("counts Permanent Fast Mana Game Changers and labels each card's category", () => {
    const html = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(WhyBracketPanel, {
          deck: {
            bracket: 4,
            cards: [],
            game_changers: ["Ancient Tomb", "Mana Drain", "Mox Opal"],
            game_changers_as_of: "2026-12-14",
            reserved_list: [],
          },
          result: null,
          power: null,
          statsHref: "/decks/d1/stats",
          at: null,
          outAt: new Set<string>(),
          onCard: () => {},
        }),
      ),
    );
    expect(html).toContain("3, 2 Permanent Fast Mana");
    expect(html).toContain('aria-label="Ancient Tomb, Permanent Fast Mana"');
    expect(html).toContain('aria-label="Mana Drain, Resource Advantage"');
  });

  it("sums up what a combo does in a line", () => {
    expect(comboResult(["Infinite mana", "Infinite storm count", "Infinite ETB", "Win"])).toBe("Infinite mana, Infinite storm count, and more.");
    expect(comboResult(["Infinite mana"])).toBe("Infinite mana.");
    expect(comboResult([])).toBe("");
  });
});
