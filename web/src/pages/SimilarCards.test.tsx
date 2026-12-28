// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CardDetail, Found, SimilarAnswer } from "../api";
import { CardSheet } from "./Cards";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const found = (name: string, over: Partial<Found> = {}): Found =>
  ({
    oracle_id: `o-${name}`, name, mana_cost: "{G}", cmc: 1, type_line: "Creature — Elf Druid", oracle_text: "{T}: Add {G}.", colors: "G", color_identity: "G", legalities: { commander: "legal" },
    image_small: null, image_normal: null, image_art_crop: null, back_image_normal: null, artist: null, default_printing: null, edhrec_rank: 40, game_changer: false, usd: 0.25, price_date: "2026-12-28", owned: 0, owned_in: null, free: 0, ...over,
  }) as Found;
const LIKE: Record<string, SimilarAnswer> = {
  "Llanowar Elves": {
    yours: [found("Elvish Mystic", { owned: 1, owned_in: "Binder", free: 1, same: true })],
    others: ["Fyndhorn Elves", "Birds of Paradise", "Elves of Deep Shadow", "Boreal Druid", "Avacyn's Pilgrim", "Arbor Elf", "Wild Growth"].map((n) => found(n)),
  },
  "Elvish Mystic": { yours: [], others: [found("Fyndhorn Elves", { same: true })] },
  "Fyndhorn Elves": { yours: [], others: [] },
};

let host: HTMLElement;
let root: Root;
let client: QueryClient;
let closed: number;

function show(deckId?: string) {
  for (const [name, like] of Object.entries(LIKE)) {
    client.setQueryData<CardDetail>(["card", `o-${name}`], { card: found(name), printings: [], rulings: [] });
    client.setQueryData(["collection", "card", `o-${name}`], []);
    client.setQueryData(["card-in-decks", `o-${name}`], { decks: [], combos: [], more_combos: 0 });
    client.setQueryData(["search", "similar", `o-${name}`, deckId ?? null], like);
  }
  act(() =>
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <CardSheet oracleId="o-Llanowar Elves" readOnly deckId={deckId} onClose={() => (closed += 1)} />
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
}
const section = () => document.querySelector<HTMLElement>(".cp-like");
const names = () => [...section()!.querySelectorAll<HTMLElement>(".cards-card")].map((b) => b.getAttribute("aria-label"));
const press = (label: string) => act(() => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.getAttribute("aria-label") === label || b.textContent === label)!.click());

beforeEach(() => {
  closed = 0;
  client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false, enabled: false } } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  client.clear();
});

describe("cards like this one", () => {
  it("lists yours first, then the first few others, and all of them when asked", () => {
    show();
    expect([...section()!.querySelectorAll("h3")].map((h) => h.textContent)).toEqual(["Yours, not in a deck", "Others"]);
    expect(names()).toEqual(["Elvish Mystic", "Fyndhorn Elves", "Birds of Paradise", "Elves of Deep Shadow", "Boreal Druid", "Avacyn's Pilgrim", "Arbor Elf"]);
    const mystic = section()!.querySelector("li")!;
    expect(mystic.textContent).toContain("In Binder");
    expect(mystic.textContent).toContain("Same but for the name");
    expect(section()!.textContent).not.toContain("For this deck");
    press("Show all 7");
    expect(names()).toContain("Wild Growth");
  });

  it("opens one in the sheet's place, and Back returns to the card it came from before closing", () => {
    show();
    press("Elvish Mystic");
    expect(document.querySelector("h1")!.textContent).toBe("Elvish Mystic");
    // Nothing of yours is like it: no heading over the only group.
    expect(section()!.querySelector("h3")).toBeNull();
    press("Fyndhorn Elves");
    expect(document.querySelector("h1")!.textContent).toBe("Fyndhorn Elves");
    // Nothing like it at all: no section.
    expect(section()).toBeNull();
    press("Elvish Mystic");
    press("Llanowar Elves");
    expect(document.querySelector("h1")!.textContent).toBe("Llanowar Elves");
    expect(closed).toBe(0);
    press("Close");
    expect(closed).toBe(1);
  });

  it("starts each card at the top of the sheet, with focus on the way back", () => {
    show();
    const sheet = document.querySelector<HTMLElement>(".sheet")!;
    for (const [open, back] of [["Elvish Mystic", "Llanowar Elves"], ["Llanowar Elves", "Close"]] as const) {
      sheet.scrollTop = 900;
      press(open);
      expect(document.querySelector("h1")!.textContent).toBe(open);
      expect(sheet.scrollTop).toBe(0);
      expect(document.activeElement!.getAttribute("aria-label")).toBe(back);
    }
  });

  it("says when the cards are ones for the deck it was opened from", () => {
    show("d1");
    expect(section()!.textContent).toContain("For this deck: its colors, and not in it already.");
  });
});
