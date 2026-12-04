import type { PlanDeck, SheetDeck, SheetStep } from "@yama/core/plan";
import { describe, expect, it } from "vitest";
import { sheetTitle, stepsFromSheet } from "./fromSwapSheet";

const deck = (key: string, name: string) => ({ key, name, commander: [] }) as unknown as PlanDeck;
const riders = deck("riders", "Riders of Rohan");
const nine = deck("nine", "The Nine Riders");
const s = (over: Partial<SheetStep>): SheetStep => ({
  kind: "print",
  in: "Sol Ring",
  fromDeck: undefined,
  out: "Mind Stone",
  outKind: "cut",
  to: "spares",
  toDeck: undefined,
  toReplaces: null,
  bagBracket: null,
  swap: undefined,
  gameChanger: false,
  back: null,
  installed: false,
  ...over,
});

describe("a checklist from the swap sheet", () => {
  it("makes one step per swap not yet installed, with where each card comes from and goes", () => {
    const decks: SheetDeck[] = [
      {
        deck: riders,
        prints: 2,
        moves: 1,
        bagAlreadyOut: [],
        installed: 1,
        steps: [
          s({ swap: { why: "Fast mana", why_out: "Slow" } as SheetStep["swap"], gameChanger: true }),
          s({ in: "Rhystic Study", out: "Divination", to: "deck", toDeck: nine, toReplaces: "Opt" }),
          s({ in: "Anduril", kind: "moved", fromDeck: nine, out: "Forest", outKind: "fill", to: "basics" }),
          s({ installed: true }),
        ],
      },
    ];
    const steps = stepsFromSheet(decks);
    expect(steps).toHaveLength(3);
    expect(steps[0]).toEqual({
      section: "Riders of Rohan",
      why: "Why add Sol Ring: Fast mana Why cut Mind Stone: Slow Sol Ring is a Game Changer.",
      cards: [
        { role: "out", card: "Mind Stone", from: "Riders of Rohan", to: "Spares box", proxy: null },
        { role: "in", card: "Sol Ring", from: "The prints", to: "Riders of Rohan", proxy: true },
      ],
    });
    expect(steps[1]!.cards[0]!.to).toBe("The Nine Riders, in for Opt");
    expect(steps[2]!.cards.map((c) => [c.role, c.from, c.to])).toEqual([
      ["out", "Riders of Rohan", "Your basics"],
      ["in", "The Nine Riders", "Riders of Rohan"],
    ]);
    expect(steps[2]!.why).toBe("Forest is a basic holding the slot.");
  });

  it("names the decks in the title", () => {
    const one = { deck: riders } as SheetDeck;
    const two = { deck: nine } as SheetDeck;
    expect(sheetTitle([one], "2026-12-04")).toBe("Swap the prints into Riders of Rohan (2026-12-04)");
    expect(sheetTitle([one, two, one, two], "2026-12-04")).toBe("Swap the prints into 4 decks (2026-12-04)");
  });
});
