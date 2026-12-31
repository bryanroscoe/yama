import { describe, expect, it } from "vitest";
import type { DeckSummary, GameRow } from "../api";
import { lastMet, matchDecks, pickMatch, yourDeckPatch } from "./deckMatch";

const NOW = Date.parse("2026-12-31T12:00:00Z");
const deck = (id: string, power: number, more: Partial<DeckSummary> = {}) =>
  ({ id, name: `Deck ${id}`, format: "commander", commanders: [`Leader ${id}`], color_identity: "G", card_count: 100, current_version_id: `v-${id}`, parent_id: null, commander_image: null, commander_artist: null, power: { power, margin: 0.7, power_bracket: 3, plays_like: [3, 3], label: "Focused" }, ...more }) as DeckSummary;
const game = (at: string, seats: Record<string, unknown>[], more: Partial<GameRow> = {}) =>
  ({ id: at, status: "finished", started_at: at, winner_seat: null, seats: seats.map((s, i) => ({ seat: i, ai_kind: null, deck_label: null, commander_name: null, user_id: null, ...s })), ...more }) as unknown as GameRow;

describe("which decks can be picked", () => {
  it("is your decks as built, with a whole list and a power level", () => {
    const decks = [
      deck("a", 6),
      deck("config", 6, { parent_id: "a" }),
      deck("planned", 6, { acquisition_status: "planned" }),
      deck("started", 6, { card_count: 40 }),
      deck("unread", 6, { power: null }),
      deck("open-slot", 6, { card_count: 99 }),
      deck("limited", 6, { format: "limited" }),
    ];
    expect(matchDecks(decks, [], "me").map((d) => d.deck.id)).toEqual(["a", "open-slot"]);
  });

  it("leaves out a deck whose cards you mostly don't have, once you record copies", () => {
    const decks = [deck("built", 6, { owned: 70, proxies: 19 }), deck("idea", 6, { owned: 30, proxies: 0 }), deck("unknown", 6)];
    expect(matchDecks(decks, [], "me").map((d) => d.deck.id)).toEqual(["built"]);
    expect(matchDecks([deck("a", 6, { owned: 0 }), deck("b", 6)], [], "me")).toHaveLength(2);
  });

  it("knows when each was last out, lent ones and older versions too", () => {
    const decks = [deck("a", 6), deck("b", 6), deck("c", 6)];
    const games = [
      game("2026-12-20T00:00:00Z", [{ user_id: "me", commander_name: "Leader a", deck_version_id: "older" }, { user_id: "friend", deck_label: "deck B" }]),
      game("2026-12-28T00:00:00Z", [{ user_id: "me", deck_version_id: "v-a" }]),
      // A friend's own deck with the same commander isn't yours; nor is a computer's.
      game("2026-12-30T00:00:00Z", [{ user_id: "friend", commander_name: "Leader c" }, { ai_kind: "phase", deck_label: "Deck c" }]),
    ];
    expect(matchDecks(decks, games, "me").map((d) => d.last)).toEqual(["2026-12-28T00:00:00Z", "2026-12-20T00:00:00Z", null]);
  });
});

describe("whose deck a seat held", () => {
  const last = (decks: DeckSummary[], ...seats: Record<string, unknown>[]) => matchDecks(decks, [game("2026-12-28T00:00:00Z", seats)], "me").map((d) => !!d.last);

  it("isn't yours because a friend's own deck, or their precon, has its name", () => {
    expect(last([deck("a", 6)], { user_id: "friend", deck_label: "Deck a", deck_version_id: "theirs" })).toEqual([false]);
    expect(last([deck("a", 6)], { user_id: "friend", deck_label: "Deck a", precon_id: "stock" })).toEqual([false]);
    expect(last([deck("a", 6)], { user_id: "friend", deck_label: "Deck a" })).toEqual([true]);
  });

  it("isn't told by a commander two of your decks share", () => {
    const pair = [deck("a", 6, { commanders: ["Same"] }), deck("b", 6, { commanders: ["Same"] })];
    expect(last(pair, { user_id: "me", commander_name: "Same", deck_version_id: "older" })).toEqual([false, false]);
    expect(last(pair, { user_id: "me", commander_name: "Same", deck_version_id: "v-b" })).toEqual([false, true]);
  });

  it("isn't told by a label that is only the commander's name", () => {
    const pair = [deck("a", 6, { name: "Ezuri", commanders: ["Ezuri"] }), deck("b", 6, { commanders: ["Ezuri"] })];
    expect(last(pair, { user_id: "me", commander_name: "Ezuri", deck_label: "Ezuri", deck_version_id: "v-b" })).toEqual([false, true]);
    // Same deck name, another commander: a guest's own deck.
    expect(last([deck("a", 6)], { guest_name: "Kim", commander_name: "Someone else", deck_label: "Deck a" })).toEqual([false]);
  });

  it("is a lent pair by its two commanders, which take the place of its name", () => {
    const pair = [deck("a", 6, { commanders: ["Kraum", "Tymna"] })];
    expect(last(pair, { user_id: "friend", commander_name: "Kraum", deck_label: "Kraum and Tymna" })).toEqual([true]);
    expect(last(pair, { user_id: "friend", commander_name: "Kraum" })).toEqual([false]);
  });

  it("only counts finished games", () => {
    const seats = [{ user_id: "me", deck_version_id: "v-a" }];
    expect(matchDecks([deck("a", 6)], [game("2026-12-28T00:00:00Z", seats, { status: "active" })], "me")[0]!.last).toBeNull();
  });
});

describe("picking a match", () => {
  const all = matchDecks([deck("a", 5), deck("b", 5.3), deck("c", 6.5), deck("d", 6.8), deck("e", 9)], [], "me");
  const ids = (m: ReturnType<typeof pickMatch>) => m.map((d) => d?.deck.id ?? null);

  it("gives two different decks close in power whatever is drawn", () => {
    // Including the outlier at 9: with nothing near it, it's never the one drawn first.
    for (let i = 0; i < 100; i++) {
      const [x, y] = pickMatch([null, null], all, { now: NOW, random: () => i / 100 });
      expect(x!.deck.id).not.toBe(y!.deck.id);
      expect(Math.abs(x!.power.power - y!.power.power)).toBeLessThanOrEqual(0.4 + 1e-9);
    }
  });

  it("keeps a whole table close, not each deck to the first", () => {
    const four = matchDecks([deck("a", 5.4), deck("b", 5), deck("c", 5.8), deck("d", 5.1)], [], "me");
    const spread = (kept: number[], m: ReturnType<typeof pickMatch>) => {
      const p = [...kept, ...m.flatMap((d) => (d ? [d.power.power] : []))];
      return Math.max(...p) - Math.min(...p);
    };
    for (let i = 0; i < 100; i++) {
      const random = () => (i * 37 % 100) / 100;
      expect(spread([], pickMatch([null, null, null], four, { now: NOW, random }))).toBeLessThanOrEqual(0.4 + 1e-9);
      expect(spread([5.4], pickMatch([{ deckId: "a", power: 5.4 }, null, null], four, { now: NOW, random }))).toBeLessThanOrEqual(0.4 + 1e-9);
    }
  });

  it("matches the deck a friend keeps, and never deals a deck already at the table", () => {
    expect(ids(pickMatch([null, { power: 6.6 }], all, { now: NOW, random: () => 0 }))).toEqual(["c", null]);
    expect(ids(pickMatch([null, { deckId: "c", power: 6.5 }], all, { now: NOW, random: () => 0 }))).toEqual(["d", null]);
  });

  it("offers others when asked again, unless nothing else is as close", () => {
    expect(ids(pickMatch([null, { power: 6.6 }], all, { avoid: ["c"], now: NOW, random: () => 0 }))).toEqual(["d", null]);
    expect(ids(pickMatch([null, { power: 6.6 }], all, { avoid: ["c", "d"], now: NOW, random: () => 0 }))).toEqual(["c", null]);
  });

  it("takes the nearest when nothing is close, and leaves a seat when your decks run out", () => {
    expect(ids(pickMatch([null, { power: 1 }], all, { now: NOW, random: () => 0.99 }))).toEqual(["a", null]);
    expect(ids(pickMatch([null, null], [all[0]!, all[4]!], { now: NOW, random: () => 0 }))).toEqual(["a", "e"]);
    expect(ids(pickMatch([null, null], all.slice(0, 1)))).toEqual(["a", null]);
  });

  it("leans to the deck that hasn't been out", () => {
    const rested = matchDecks([deck("a", 6), deck("b", 6)], [game("2026-12-30T12:00:00Z", [{ user_id: "me", deck_version_id: "v-a" }])], "me");
    let a = 0;
    for (let i = 0; i < 100; i++) if (pickMatch([null], rested, { now: NOW, random: () => i / 100 })[0]!.deck.id === "a") a++;
    expect(a).toBeLessThanOrEqual(1);
  });
});

it("says who won when two decks last met", () => {
  const [a, b] = [deck("a", 6), deck("b", 6)];
  const seats = [{ user_id: "me", deck_version_id: "v-a" }, { deck_label: "Deck b" }];
  const games = [game("2026-12-20T00:00:00Z", seats, { winner_seat: 0 }), game("2026-12-22T00:00:00Z", seats, { winner_seat: 1 }), game("2026-12-29T00:00:00Z", seats, { status: "active" })];
  expect(lastMet(a, b, [a, b], games, "me")).toEqual({ at: "2026-12-22T00:00:00Z", winner: "Deck b" });
  expect(lastMet(a, deck("c", 6), [a, b], games, "me")).toBeNull();
});

it("a lent deck keeps its name on the seat, and nothing of the deck before it stays", () => {
  const d = deck("a", 6, { commanders: ["One", "Two"] });
  expect(yourDeckPatch(d, true).deckLabel).toBeUndefined();
  const lent = { partnerName: "Old partner", deckTyped: true, ...yourDeckPatch(d, false) };
  expect(lent).toMatchObject({ deckId: "a", deckLabel: "Deck a", commanderName: "One", commanderChoices: ["One", "Two"] });
  expect([lent.partnerName, lent.deckTyped]).toEqual([undefined, undefined]);
});
