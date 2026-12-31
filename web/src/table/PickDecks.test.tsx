// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeckSummary } from "../api";
import { matchDecks } from "./deckMatch";
import { PickDecks, startsKept } from "./PickDecks";
import { emptySeat, type SeatDraft } from "./seats";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const deck = (id: string, power: number) =>
  ({ id, name: `Deck ${id}`, format: "commander", commanders: [`Leader ${id}`], color_identity: "G", card_count: 100, current_version_id: `v-${id}`, parent_id: null, commander_image: null, commander_artist: null, power: { power, margin: 0.7, power_bracket: 3, plays_like: [3, 3], label: "Focused" } }) as DeckSummary;
const decks = matchDecks([deck("a", 6), deck("b", 6.1), deck("c", 6.2), deck("d", 6.3)], [], "me");
const seat = (more: Partial<SeatDraft>): SeatDraft => ({ ...emptySeat(), draftId: more.name, ...more });

let host: HTMLElement;
let root: Root;
const onUse = vi.fn<(picks: (DeckSummary | null)[]) => void>();
const open = (seats: SeatDraft[]) => act(() => root.render(<PickDecks seats={seats} powers={seats.map(() => undefined)} decks={decks} games={[]} me="me" onUse={onUse} onClose={() => {}} />));
const press = (name: string) => act(() => [...host.querySelectorAll("button")].find((b) => b.textContent === name)!.click());
const box = (i: number) => host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[i]!;
const used = () => onUse.mock.lastCall![0].map((d) => d?.id ?? null);

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  onUse.mockClear();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

it("starts by keeping a friend's own deck, and at a bigger table a friend's empty seat", () => {
  expect(startsKept(seat({ userId: "me", deckId: "a" }), 2, "me")).toBe(false);
  expect(startsKept(seat({ name: "Sam", deckId: "a", deckLabel: "Deck a" }), 4, "me")).toBe(false);
  expect(startsKept(seat({ name: "Sam", commanderName: "Theirs" }), 2, "me")).toBe(true);
  expect(startsKept(seat({ name: "Sam" }), 2, "me")).toBe(false);
  expect(startsKept(seat({ name: "Sam" }), 4, "me")).toBe(true);
  expect(startsKept(seat({ userId: "me" }), 4, "me")).toBe(false);
});

describe("Pick decks", () => {
  it("picks a deck for you and one to lend, other than the last two", () => {
    open([seat({ name: "Me", userId: "me", deckId: "a" }), seat({ name: "Sam", deckId: "b", deckLabel: "Deck b" })]);
    press("Use these decks");
    expect(used().sort()).toEqual(["c", "d"]);
  });

  it("holds a kept line while the rest are drawn again", () => {
    open([seat({ name: "Me", userId: "me" }), seat({ name: "Sam" })]);
    act(() => box(0).click());
    press("Use these decks");
    const [mine, theirs] = used();
    press("Another match");
    press("Use these decks");
    expect(used()[0]).toBe(mine);
    expect(used()[1]).not.toBe(theirs);
    // With both kept there is nothing to draw.
    act(() => box(1).click());
    expect([...host.querySelectorAll("button")].find((b) => b.textContent === "Another match")!.disabled).toBe(true);
  });

  it("leaves a friend's deck alone until it's cleared, then lends one of yours", () => {
    open([seat({ name: "Me", userId: "me" }), seat({ name: "Sam", commanderName: "Theirs" })]);
    press("Use these decks");
    expect(used()[1]).toBeNull();
    const mine = used()[0];
    act(() => box(1).click());
    press("Use these decks");
    expect(used()[0]).toBe(mine);
    expect(used()[1]).toEqual(expect.any(String));
    expect(used()[1]).not.toBe(mine);
  });
});
