import { describe, expect, it } from "vitest";
import type { DeckCheck } from "../api";
import { checkStatus, commanderAsPiece, estimateExplanation, estimateValue, gameChangerFloor, pollAfter } from "./deckCheck";


const NOW = new Date("2026-10-19T15:00:00Z");

const check = (over: Partial<DeckCheck> = {}): DeckCheck => ({
  enabled: true,
  version_id: "v1",
  source: "Commander Spellbook",
  source_url: "https://commanderspellbook.com/",
  pending: false,
  retrying: false,
  next_try_at: null,
  error: null,
  gave_up: false,
  archived: false,
  requested_at: "2026-10-19T14:00:00.000Z",
  result: null,
  ...over,
});

const answer = {
  checked_at: "2026-10-19T02:30:00.000Z",
  bracket_tag: "R",
  bracket_label: "Ruthless",
  bracket: 4,
  game_changers: [],
  mld: [],
  extra_turns: [],
  combos: [],
  unrecognized: [],
};

describe("check status", () => {
  it("shows a failed try with when it's tried again, not 'checking'", () => {
    const retry = check({ retrying: true, next_try_at: "2026-10-19T15:05:00.000Z", error: "Commander Spellbook answered 503 Service Unavailable" });
    const s = checkStatus(retry, NOW)!;
    expect(s).toMatch(/^Couldn't check: Commander Spellbook answered 503 Service Unavailable\. Trying again at /);
    expect(s).not.toMatch(/Checking/);
    expect(checkStatus({ ...retry, result: answer }, NOW)).toMatch(/^The last re-check failed: .*503/);
    expect(checkStatus(check({ pending: true, error: "no connection" }), NOW)).toBe("Couldn't check: no connection. Trying again now.");
    expect(checkStatus(check({ gave_up: true, error: "no connection" }), NOW)).toBe("Couldn't check: no connection. Stopped trying until you ask again.");
  });

  it("says checking only while a try is due, and nothing once answered", () => {
    expect(checkStatus(check({ pending: true }), NOW)).toMatch(/^Checking with Commander Spellbook/);
    expect(checkStatus(check({ pending: true, result: answer }), NOW)).toBe("Checking again with Commander Spellbook.");
    expect(checkStatus(check({ result: answer }), NOW)).toBeNull();
    expect(checkStatus(check({ enabled: false }), NOW)).toBe("Outside checks are off on this server.");
    expect(checkStatus(check({ archived: true, result: answer }), NOW)).toMatch(/archived/);
  });
});

describe("polling", () => {
  it("polls fast only while a try is due, then at the next try, else stops", () => {
    expect(pollAfter(check({ pending: true }), NOW.getTime())).toBe(3000);
    // Next try in five minutes: ask just after it.
    expect(pollAfter(check({ retrying: true, next_try_at: "2026-10-19T15:05:00.000Z" }), NOW.getTime())).toBe(5 * 60_000 + 2000);
    // Twelve hours away: look in now and then, not every three seconds.
    expect(pollAfter(check({ retrying: true, next_try_at: "2026-10-20T03:00:00.000Z" }), NOW.getTime())).toBe(15 * 60_000);
    expect(pollAfter(check({ gave_up: true, error: "x" }), NOW.getTime())).toBe(false);
    expect(pollAfter(check({ result: answer }), NOW.getTime())).toBe(false);
    expect(pollAfter(undefined)).toBe(false);
  });
});

describe("estimate value", () => {
  it("treats Spellbook's E fallback as provisional Battlecruiser, including old cached E/1 results", () => {
    for (const bracket of [1, 2, null]) {
      const shown = estimateValue("E", bracket);
      expect(shown.value).toBe("2");
      expect(shown.sub("Exhibition")).toContain("Battlecruiser starting point");
    }
    expect(estimateExplanation("E")).toContain("never assigns it automatically");
    expect(estimateExplanation("E")).toContain("may still belong above Battlecruiser");
  });

  it("supports Bracket 5 (Unlimited) under December 2026 rules and calls only B banned", () => {
    expect(estimateValue("R", 4).value).toBe("4");
    expect(estimateValue("R", 4).sub("Ruthless")).toBe('From Commander Spellbook\'s "Ruthless" signals');
    expect(estimateValue("R", 5).value).toBe("5");
    expect(estimateValue("R", 5).sub("Ruthless")).toContain("December 2026 rules");
    expect(estimateValue("P", 4).value).toBe("4");
    expect(estimateValue("P", 4).sub("Powerful")).toContain("December 2026 rules");
    expect(estimateValue("B", null).value).toBe("Banned");
    const unknown = estimateValue("X", null);
    expect(unknown.value).toBe("Unknown");
    expect(unknown.sub("Unknown tag")).toContain('"X"');
    expect(estimateValue("X", 1).value).toBe("Unknown");
    expect(estimateValue("R", 6).value).toBe("Unknown");
    expect(estimateValue("B", 4).value).toBe("Banned");
  });
});

describe("estimate value from Spellbook's verdicts (since 30 Dec 2026)", () => {
  it("reads 3, 4 and 5 without quoting a tag Spellbook no longer sends", () => {
    expect(estimateValue("3", 3)).toMatchObject({ value: "3" });
    expect(estimateValue("3", 3).sub("Clash")).toBe("From Commander Spellbook's signals");
    expect(estimateValue("3", 4).sub("Clash")).toBe("From Commander Spellbook's signals and December 2026 rules");
    expect(estimateValue("5", 5).value).toBe("5");
    expect(estimateExplanation("4", 4)).toContain("starting suggestion");
    expect(estimateValue("unknown", null).value).toBe("Unknown");
    expect(estimateExplanation("unknown")).toContain("can't interpret");
  });
});

describe("the commander as a combo piece", () => {
  it("says what Spellbook did when the check was made", () => {
    expect(commanderAsPiece("2026-12-29T10:00:00.000Z")).toContain("isn't counted as a combo piece");
    expect(commanderAsPiece("2026-12-31T18:00:00.000Z")).toContain("counts as a combo piece");
  });
});

describe("Game Changer limits", () => {
  it("checks Permanent Fast Mana and Bracket 4 limits without treating counts as a power rating", () => {
    expect(gameChangerFloor([])).toContain("doesn't establish a bracket");
    expect(gameChangerFloor(["Mana Drain"])).toContain("1 Game Changer, none from Permanent Fast Mana: within Bracket 3's limit");
    expect(gameChangerFloor(["Ancient Tomb"])).toContain("Bracket 3 allows no fast-mana Game Changers");
    expect(gameChangerFloor(["Ancient Tomb", "Demonic Tutor", "Rhystic Study", "Mana Drain"])).toContain("within Bracket 4's limit of six");
    expect(gameChangerFloor(["Ancient Tomb", "Chrome Mox", "Mox Opal", "Mox Amber"])).toContain("Bracket 5 (Unlimited)");
    expect(gameChangerFloor(0)).toContain("doesn't establish a bracket");
    expect(gameChangerFloor(1)).toContain("within Bracket 3's limit");
    expect(gameChangerFloor(4)).toContain("Bracket 4 or 5");
    expect(gameChangerFloor(7)).toContain("Bracket 5 (Unlimited)");
  });
});

