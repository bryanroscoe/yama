import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { DeckCheck } from "../api";
import { analysisView } from "../decks/analysisFixture";
import { BracketChips, BracketPanel } from "./Bracket";

const cached = { tag: "E", label: "Exhibition", bracket: 1, checked_at: "2026-10-25T00:00:00Z" };

describe("bracket suggestions", () => {
  it("corrects cached E/1 chips everywhere while keeping a deliberately declared 1", () => {
    const html = renderToStaticMarkup(<BracketChips declared={1} estimate={cached} />);
    expect(html).toContain("Bracket <b>1</b>");
    expect(html).toContain("Suggested <b>2</b>");
    expect(html).not.toContain("Suggested <b>1</b>");
    expect(html).toContain("Battlecruiser starting point");
  });

  it("keeps the provisional explanation available beside the suggestion and bracket action", () => {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    const check: DeckCheck = {
      enabled: false, version_id: "v1", source: "Commander Spellbook", source_url: "https://commanderspellbook.com/",
      pending: false, retrying: false, next_try_at: null, error: null, gave_up: false, archived: false,
      requested_at: cached.checked_at,
      result: {
        checked_at: cached.checked_at, bracket_tag: "E", bracket_label: "Exhibition", bracket: 1,
        game_changers: [], mld: [], extra_turns: [], combos: [], unrecognized: [],
      },
    };
    client.setQueryData(["deck-check", "deck", "v1"], check);
    const html = renderToStaticMarkup(<QueryClientProvider client={client}>
      <BracketPanel deckId="deck" versionId="v1" declared={null} gameChangers={[]} onCard={() => {}} />
    </QueryClientProvider>);
    const explanation = html.match(/<details class="details-fold"><summary>Why this suggestion\?<\/summary>(.*?)<\/details>/s)?.[1];
    expect(explanation).toContain("Start with Battlecruiser (2)");
    expect(explanation).toContain("never assigns it automatically");
    expect(html).toContain("Your bracket");
    expect(html).toContain("How Yama suggests a bracket");
    expect(html).toContain("2, Battlecruiser");
    expect(html).toContain("3, Clash");
    expect(html).toContain("4, High-Power");
    expect(html).toContain("5, Unlimited");
    client.clear();
  });

  it("shows the power level from the deck's analysis beside the brackets", () => {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    client.setQueryData(["deck-analysis", "deck", "v1"], analysisView(5.4));
    const html = renderToStaticMarkup(<QueryClientProvider client={client}>
      <BracketPanel deckId="deck" versionId="v1" declared={3} gameChangers={[]} onCard={() => {}} />
    </QueryClientProvider>);
    expect(html).toContain("Power level, 1 to 10");
    expect(html).toContain("5.4");
    expect(html).toContain("±0.7");
    expect(html).toContain("Plays like Bracket 2 to 3");
    expect(html).toContain("Focused casual, unofficial Yama estimate");
    expect(html).not.toContain("·");
    client.clear();
  });

  it("shows no power level before the analysis arrives", () => {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, enabled: false } } });
    const html = renderToStaticMarkup(<QueryClientProvider client={client}>
      <BracketPanel deckId="deck" versionId="v1" declared={null} gameChangers={[]} onCard={() => {}} />
    </QueryClientProvider>);
    expect(html).not.toContain("Power level, 1 to 10");
    client.clear();
  });

  it("shows the power level even when the bracket tag gives no suggestion", () => {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    const check: DeckCheck = {
      enabled: false, version_id: "v1", source: "Commander Spellbook", source_url: "https://commanderspellbook.com/",
      pending: false, retrying: false, next_try_at: null, error: null, gave_up: false, archived: false,
      requested_at: cached.checked_at,
      result: {
        checked_at: cached.checked_at, bracket_tag: "B", bracket_label: "Banned", bracket: null,
        game_changers: [], mld: [], extra_turns: [], combos: [], unrecognized: [],
      },
    };
    client.setQueryData(["deck-check", "deck", "v1"], check);
    client.setQueryData(["deck-analysis", "deck", "v1"], analysisView(4.1));
    const html = renderToStaticMarkup(<QueryClientProvider client={client}>
      <BracketPanel deckId="deck" versionId="v1" declared={null} gameChangers={[]} onCard={() => {}} />
    </QueryClientProvider>);
    expect(html).toContain("Power level, 1 to 10");
    expect(html).toContain("4.1");
    client.clear();
  });

  it("shows a deck's power chip beside its bracket chips or on its own", () => {
    const power = { power: 6.3, margin: 0.7, powerBracket: 3, playsLike: [3, 3] as [number, number], label: "Upgraded" };
    const both = renderToStaticMarkup(<BracketChips declared={3} estimate={cached} power={power} />);
    expect(both).toContain("Bracket <b>3</b>");
    expect(both).toContain('Power <b class="num">6.3</b>');
    expect(both).toContain("6.3 ±0.7");
    expect(both).toContain("Plays like Bracket 3, upgraded");

    const powerOnly = renderToStaticMarkup(<BracketChips power={power} />);
    expect(powerOnly).toContain('Power <b class="num">6.3</b>');
    expect(powerOnly).not.toContain("Bracket <b>");
  });

  it("shows no power estimate for a tag Yama can't turn into a bracket", () => {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    const check: DeckCheck = {
      enabled: false, version_id: "v1", source: "Commander Spellbook", source_url: "https://commanderspellbook.com/",
      pending: false, retrying: false, next_try_at: null, error: null, gave_up: false, archived: false,
      requested_at: cached.checked_at,
      result: {
        checked_at: cached.checked_at, bracket_tag: "B", bracket_label: "Banned", bracket: null,
        game_changers: [], mld: [], extra_turns: [], combos: [], unrecognized: [],
      },
    };
    client.setQueryData(["deck-check", "deck", "v1"], check);
    const html = renderToStaticMarkup(<QueryClientProvider client={client}>
      <BracketPanel deckId="deck" versionId="v1" declared={null} gameChangers={[]} onCard={() => {}} />
    </QueryClientProvider>);
    expect(html).not.toContain("/ 10");
    client.clear();
  });
});
