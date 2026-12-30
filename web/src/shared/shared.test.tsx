// What a stranger sees: a shared deck, a profile and the people list, drawn signed out.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PeoplePage } from "../browse/People";
import { asDeckView, cameFrom, forgetPublicPages, type People, type Profile, type ProfileDeck, type SharedDeck as SharedDeckData } from "./data";
import { SharedDeck } from "./SharedDeck";
import { SharedProfile } from "./SharedProfile";

// The share link is made of the page's own origin, which a render to text has none of.
beforeAll(() => vi.stubEnv("VITE_PUBLIC_URL", "https://yama.test"));
afterAll(() => vi.unstubAllEnvs());

function draw(at: string, path: string, page: ReactNode, data: [unknown[], unknown][]) {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false, enabled: false } } });
  client.setQueryData(["me"], null);
  for (const [key, value] of data) client.setQueryData(key, value);
  const html = renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[at]}>
        <Routes>
          <Route path={path} element={page} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  client.clear();
  return html;
}

const value = { total_usd: 12, missing: 0, oldest_date: "2026-12-29", newest_date: "2026-12-29" };
const shared = {
  token: "abc123",
  name: "Counters matter",
  handle: "ann",
  listed: true,
  bracket: 3,
  description: "Proliferate, then win.",
  updated_at: "2026-12-29T00:00:00Z",
  configurations: [
    { token: "abc123", label: "Current", current: true, legacy: false },
    { token: "def456", label: "Budget", current: false, legacy: false },
  ],
  cards: [],
  validation: { ok: true, total: 100, color_identity: "WUBG", errors: [], warnings: [] },
  game_changers: [],
  game_changers_as_of: null,
  reserved_list: [],
  reserved_list_as_of: null,
  singles_value: value,
  printings_value: value,
  check: null,
  analysis: null,
  commander_record: null,
  simulated: null,
} as unknown as SharedDeckData;

const art = { url: "https://cards.scryfall.io/art/x.jpg", artist: "Ann Artist", card: "Atraxa" };
const profileDeck = (n: number): ProfileDeck => ({
  token: `t${n}`, name: `Deck ${n}`, commanders: ["Atraxa, Praetors' Voice"], color_identity: "WUBG", art, bracket: 2, card_count: 100, updated_at: "2026-12-29T00:00:00Z", label: "Current",
  configurations: n === 1 ? [{ token: "t1b", label: "Budget", current: false, legacy: false }] : [],
});
const profile = (decks: number): Profile => ({ handle: "ann", decks: Array.from({ length: decks }, (_, i) => profileDeck(i + 1)), collection: false, wants: false, plans: [], proxy_sheets: [] });

describe("a shared deck", () => {
  const page = () => draw("/d/abc123", "/d/:token", <SharedDeck />, [[["shared-deck-page", "abc123"], shared]]);
  it("is the deck page, with what a visitor can do", () => {
    const html = page();
    expect(html).toContain("Counters matter</h1>");
    expect(html).toContain('href="/decks/import?shared=abc123"');
    expect(html).toContain('href="/u/ann"');
    expect(html).toContain("Proliferate, then win.");
    expect(html).toContain('href="/d/abc123?tab=stats"');
    expect(html).toContain("deck-list-picker");
  });
  it("offers nothing of its owner's", () => {
    const html = page();
    for (const mine of ["Open your deck", "Edit", "Settings", "Share deck", "Collect", "you own"]) expect(html).not.toContain(mine);
  });
  it("reads as a deck with no copies counted", () => {
    const view = asDeckView({ ...shared, cards: [{ name: "Sol Ring", qty: 1 }] as unknown as SharedDeckData["cards"] });
    expect(view.id).toBe("");
    expect(view.cards[0]).toMatchObject({ name: "Sol Ring", owned: 0, needed: 0, locations: {} });
  });
});

describe("a profile", () => {
  it("lists the decks, each once, with how many other lists it has", () => {
    const html = draw("/u/Ann", "/u/:handle", <SharedProfile />, [[["shared-profile", "ann"], profile(2)]]);
    expect(html).toContain("@ann</h1>");
    expect(html).toContain('class="deck-tile" href="/d/t1"');
    expect(html).toContain("And 1 more list");
    expect(html).not.toContain('href="/d/t1b"');
    expect(html).toContain("Art by Ann Artist.");
    // Two decks need no search.
    expect(html).not.toContain('type="search"');
  });
  it("can be searched once it is long, and the address holds the search", () => {
    const html = draw("/u/ann?q=deck+7", "/u/:handle", <SharedProfile />, [[["shared-profile", "ann"], profile(9)]]);
    expect(html).toContain('type="search"');
    expect(html).toContain('href="/d/t7"');
    expect(html).not.toContain('href="/d/t6"');
  });
});

describe("the people list", () => {
  it("opens a profile, or one of the newest decks", () => {
    const people: People = { people: [{ handle: "ann", decks: 31, updated_at: "2026-12-29T00:00:00Z", newest: [{ token: "t1", name: "Deck 1", commanders: ["Atraxa"], art }] }], page: 0, pages: 1, total: 1 };
    const html = draw("/decks/browse/people", "/decks/browse/people", <PeoplePage />, [[["browse-people", ""], people]]);
    expect(html).toContain('href="/u/ann"');
    expect(html).toContain("31 public decks");
    expect(html).toContain('href="/d/t1"');
  });
});

describe("what is kept between pages", () => {
  it("never gives the importer's copy of a list to the deck page: they are different answers", () => {
    const html = draw("/d/abc123", "/d/:token", <SharedDeck />, [[["shared-deck", "abc123"], { name: "Counters matter", text: "1 Sol Ring" }]]);
    expect(html).not.toContain("Counters matter");
  });
  it("is forgotten when sharing changes, and nothing else is", () => {
    const client = new QueryClient();
    const open = [["shared-deck-page", "a"], ["shared-deck", "a"], ["shared-profile", "ann"], ["browse", ""], ["browse-people", ""]];
    for (const key of [...open, ["decks"], ["deck", "1"], ["sharing", "me"]]) client.setQueryData(key, {});
    forgetPublicPages(client);
    expect(client.getQueryCache().getAll().map((q) => q.queryKey[0])).toEqual(["decks", "deck", "sharing"]);
    client.clear();
  });
});

describe("the way back", () => {
  it("goes only to a place in Yama", () => {
    expect(cameFrom({ from: { to: "/decks/browse?q=x", text: "Browse" } })).toEqual({ to: "/decks/browse?q=x", text: "Browse" });
    for (const state of [null, {}, { from: { to: "//evil.example", text: "x" } }, { from: { to: "https://evil.example", text: "x" } }, { from: { to: "/ok" } }]) expect(cameFrom(state)).toBeNull();
  });
});
