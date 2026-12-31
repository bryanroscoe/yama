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

describe("picking a match", () => {
  const all = matchDecks([deck("a", 5), deck("b", 5.3), deck("c", 6.5), deck("d", 6.8), deck("e", 9)], [], "me");
  const ids = (m: ReturnType<typeof pickMatch>) => m!.map((d) => d?.deck.id ?? null);

  it("gives two different decks close in power whatever is drawn", () => {
    for (const first of [0, 0.3, 0.5, 0.7]) {
      const [x, y] = pickMatch([null, null], all, { now: NOW, random: () => first })!;
      expect(x!.deck.id).not.toBe(y!.deck.id);
      expect(Math.abs(x!.power.power - y!.power.power)).toBeLessThanOrEqual(0.7);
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

  it("takes the nearest when nothing is close, and says so when there aren't enough", () => {
    expect(ids(pickMatch([null, { power: 1 }], all, { now: NOW, random: () => 0.99 }))).toEqual(["a", null]);
    expect(pickMatch([null, null], all.slice(0, 1))).toBeNull();
  });

  it("leans to the deck that hasn't been out", () => {
    const rested = matchDecks([deck("a", 6), deck("b", 6)], [game("2026-12-30T12:00:00Z", [{ user_id: "me", deck_version_id: "v-a" }])], "me");
    let a = 0;
    for (let i = 0; i < 100; i++) if (pickMatch([null], rested, { now: NOW, random: () => i / 100 })![0]!.deck.id === "a") a++;
    expect(a).toBeLessThanOrEqual(1);
  });
});

it("says who won when two decks last met", () => {
  const [a, b] = [deck("a", 6), deck("b", 6)];
  const seats = [{ user_id: "me", deck_version_id: "v-a" }, { deck_label: "Deck b" }];
  const games = [game("2026-12-20T00:00:00Z", seats, { winner_seat: 0 }), game("2026-12-22T00:00:00Z", seats, { winner_seat: 1 }), game("2026-12-29T00:00:00Z", seats, { status: "active" })];
  expect(lastMet(a, b, games, "me")).toEqual({ at: "2026-12-22T00:00:00Z", winner: "Deck b" });
  expect(lastMet(a, deck("c", 6), games, "me")).toBeNull();
});

it("a lent deck keeps its name on the seat, and nothing of the deck before it stays", () => {
  const d = deck("a", 6, { commanders: ["One", "Two"] });
  expect(yourDeckPatch(d, true).deckLabel).toBeUndefined();
  const lent = { partnerName: "Old partner", deckTyped: true, ...yourDeckPatch(d, false) };
  expect(lent).toMatchObject({ deckId: "a", deckLabel: "Deck a", commanderName: "One", commanderChoices: ["One", "Two"] });
  expect([lent.partnerName, lent.deckTyped]).toEqual([undefined, undefined]);
});
