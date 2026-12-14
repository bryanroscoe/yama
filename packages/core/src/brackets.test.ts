import { describe, expect, it } from "vitest";
import {
  BRACKETS,
  GAME_CHANGER_CATEGORIES,
  bracketName,
  gameChangerBracketFloor,
  gameChangerCategory,
  gameChangerFloorText,
  isPermanentFastMana,
  permanentFastManaIn,
} from "./brackets";

describe("Commander brackets (December 14, 2026)", () => {
  it("uses the December 2026 bracket names", () => {
    expect(BRACKETS.map((b) => [b.value, b.name])).toEqual([
      [1, "Exhibition"],
      [2, "Battlecruiser"],
      [3, "Clash"],
      [4, "High-Power"],
      [5, "Unlimited"],
    ]);
    expect(bracketName(2)).toBe("Battlecruiser");
    expect(bracketName(3)).toBe("Clash");
    expect(bracketName(4)).toBe("High-Power");
    expect(bracketName(5)).toBe("Unlimited");
    expect(bracketName(9)).toBe("");
  });

  it("categorizes all 59 Game Changers across the five categories", () => {
    const entries = Object.entries(GAME_CHANGER_CATEGORIES);
    expect(entries).toHaveLength(59);
    const byCategory = (cat: string) => entries.filter(([, c]) => c === cat).length;
    expect(byCategory("Disruption")).toBe(17);
    expect(byCategory("Tutors")).toBe(15);
    expect(byCategory("Resource Advantage")).toBe(11);
    expect(byCategory("Permanent Fast Mana")).toBe(12);
    expect(byCategory("Combo Pieces")).toBe(4);
  });

  it("handles double-faced cards, case, apostrophes and removed cards", () => {
    expect(gameChangerCategory("Tergrid, God of Fright // Tergrid's Lantern")).toBe("Disruption");
    expect(gameChangerCategory("Gaea’s Cradle")).toBe("Permanent Fast Mana");
    expect(gameChangerCategory("mana drain")).toBe("Resource Advantage");
    expect(isPermanentFastMana("Mox Opal")).toBe(true);
    expect(isPermanentFastMana("Mox Amber")).toBe(true);
    expect(isPermanentFastMana("Gemstone Caverns")).toBe(true);
    expect(isPermanentFastMana("Sol Ring")).toBe(false);
    expect(gameChangerCategory("Consecrated Sphinx")).toBeNull();
    expect(gameChangerCategory("Biorhythm")).toBeNull();
    expect(gameChangerCategory("Coalition Victory")).toBeNull();
    expect(gameChangerCategory("Panoptic Mirror")).toBeNull();
  });

  it("computes Game Changer floors with Permanent Fast Mana and Bracket 4 limits", () => {
    expect(gameChangerBracketFloor([])).toBe(2);
    expect(gameChangerBracketFloor(["Mana Drain"])).toBe(3);
    expect(gameChangerBracketFloor(["Mana Drain", "Entomb", "Displacer Kitten"])).toBe(3);
    expect(gameChangerBracketFloor(["Ancient Tomb"])).toBe(4);
    expect(gameChangerBracketFloor(["Ancient Tomb", "Chrome Mox", "Mox Opal", "Demonic Tutor", "Rhystic Study", "Mana Drain"])).toBe(4);
    expect(gameChangerBracketFloor(["Ancient Tomb", "Chrome Mox", "Mox Opal", "Mox Amber"])).toBe(5);
    expect(gameChangerBracketFloor(["Demonic Tutor", "Vampiric Tutor", "Imperial Seal", "Entomb", "Rhystic Study", "Mana Drain", "The One Ring"])).toBe(5);
    expect(permanentFastManaIn(["Mana Drain", "Ancient Tomb", "Mox Opal"])).toEqual(["Ancient Tomb", "Mox Opal"]);
  });

  it("explains Game Changer limits clearly", () => {
    expect(gameChangerFloorText([])).toContain("doesn't establish a bracket");
    expect(gameChangerFloorText(["Mana Drain"])).toContain("within Bracket 3's limit");
    expect(gameChangerFloorText(["Ancient Tomb"])).toContain("Bracket 3 allows no fast-mana Game Changers");
    expect(gameChangerFloorText(["Ancient Tomb", "Demonic Tutor", "Rhystic Study", "Mana Drain"])).toContain("within Bracket 4's limit of six");
    expect(gameChangerFloorText(["Ancient Tomb", "Chrome Mox", "Mox Opal", "Mox Amber"])).toContain("Bracket 5 (Unlimited)");
  });
});
