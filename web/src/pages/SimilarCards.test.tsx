// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
/** Wait for `check` to hold: a page that asks the server takes several turns, more on a busy machine. */
const settled = (check: () => void) => vi.waitFor(async () => { await act(async () => {}); check(); }, { timeout: 3000 });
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
  vi.unstubAllGlobals();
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

  it("asks the server each time a card opens, and keeps focus on the way back while one loads", async () => {
    let mystic: SimilarAnswer = LIKE["Elvish Mystic"]!;
    let release: () => void = () => {};
    const held = new Promise<void>((r) => (release = r));
    const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const name = decodeURIComponent(/o-([^/?]+)/.exec(url)?.[1] ?? "");
      if (url.includes("/similar")) return json(name === "Elvish Mystic" ? mystic : LIKE[name]);
      if (url === "/api/cards/o-Elvish%20Mystic" || url === "/api/cards/o-Elvish Mystic") await held;
      if (/\/api\/cards\/o-[^/]+$/.test(url)) return json({ card: found(name), printings: [], rulings: [] });
      return json(url.includes("/collection") ? [] : { decks: [], combos: [], more_combos: 0 });
    }));
    client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
    act(() =>
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter>
            <CardSheet oracleId="o-Llanowar Elves" readOnly onClose={() => {}} />
          </MemoryRouter>
        </QueryClientProvider>,
      ),
    );
    await settled(() => expect(names()).toContain("Elvish Mystic"));
    press("Elvish Mystic");
    // Its details are still on the way: only the way back is drawn, with focus.
    await settled(() => {
      expect(document.querySelector("h1")).toBeNull();
      expect(document.activeElement!.getAttribute("aria-label")).toBe("Llanowar Elves");
    });
    release();
    await settled(() => expect(names()).toEqual(["Fyndhorn Elves"]));
    expect(document.activeElement!.getAttribute("aria-label")).toBe("Llanowar Elves");
    // Back, a copy or a deck changes elsewhere, and the card is opened again.
    press("Llanowar Elves");
    mystic = { yours: [found("Boreal Druid", { free: 1, owned: 1 })], others: [] };
    await settled(() => expect(names()).toContain("Elvish Mystic"));
    press("Elvish Mystic");
    await settled(() => expect(names()).toEqual(["Boreal Druid"]));
  });

  it("says in its help whether any of them is yours to use", () => {
    show();
    const help = () => (press("Help: how these are found"), section()!.textContent);
    expect(help()).toContain("The first group has a real copy of yours");
    press("Elvish Mystic");
    expect(help()).toContain("You have no real copy of these outside your decks and their spares.");
  });

  it("says when the cards are ones for the deck it was opened from", () => {
    show("d1");
    expect(section()!.textContent).toContain("For this deck: its colors, and not in it already.");
  });
});
