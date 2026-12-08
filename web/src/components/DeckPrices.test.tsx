import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BuylistReferences, DeckPrices, OwnershipValue, SinglesAmount, SinglesPrice, singlesSourceLine } from "./DeckPrices";
import { valueTile } from "../decks/DeckHeader";
import type { PrintingsValue, SinglesValue } from "../api";

const value: SinglesValue = { usd: 4.25, priced_copies: 31, unpriced_copies: 2, oldest_date: "2026-10-25", newest_date: "2026-10-26", source: "TCGplayer market via Scryfall" };
const atIts: PrintingsValue = { usd: 2009, priced_copies: 33, unpriced_copies: 0, oldest_date: "2026-10-26", newest_date: "2026-10-26", source: "TCGplayer market via Scryfall", basis: "deck", own_copies: 1, listed_copies: 2, cheapest_copies: 30 };

describe("deck market prices", () => {
  it("shows partial singles value with its contributing date range and separate sealed price", () => {
    const html = renderToStaticMarkup(<DeckPrices singles={value} precon sealed={{ product_id: 488296, product_name: "Riders of Rohan", usd: 81.13, price_date: "2026-10-26", source: "TCGplayer market via TCGCSV", url: "https://www.tcgplayer.com/product/488296" }} />);
    expect(html).toContain("$4.25");
    expect(html).toContain("Partial: 2 copies without a price");
    expect(html).toContain("Oct 25 to Oct 26");
    expect(html).toContain("$81.13");
    expect(html).toContain("TCGplayer market via TCGCSV");
    expect(html).toContain("https://www.tcgplayer.com/product/488296");
  });

  it("keeps missing values unknown and custom decks free of sealed-product claims", () => {
    const html = renderToStaticMarkup(<DeckPrices singles={{ ...value, usd: null, priced_copies: 0, unpriced_copies: 100, oldest_date: null, newest_date: null }} />);
    expect(html).toContain("No price");
    expect(html).toContain("100 copies without a price");
    expect(html).not.toContain("$0.00");
    expect(html).not.toContain("Sealed deck:");
    expect(renderToStaticMarkup(<DeckPrices singles={value} precon />)).toContain("No matching sealed market price");
  });

  it("splits the value into real cards, proxies and what's left, keeping missing prices unknown", () => {
    const html = renderToStaticMarkup(<OwnershipValue o={{ cards: 100, owned: 79, proxies: 10, needed: 11, needed_cost_usd: 286.4, needed_without_price: 1, owned_value_usd: 71.07, owned_without_price: 0, proxy_value_usd: 2004.5, proxies_without_price: 0 }} />);
    expect(html).toContain("Real cards you own");
    expect(html).toContain("$71.07");
    expect(html).toContain("$2,004.50");
    expect(html).toContain("to replace 10 copies with real cards");
    expect(html).toContain("$286.40");
    expect(html).toContain("11 copies, basics excluded, 1 without a price");
    const done = renderToStaticMarkup(<OwnershipValue o={{ cards: 100, owned: 100, needed: 0, needed_cost_usd: 0, needed_without_price: 0 }} />);
    expect(done).not.toContain("Proxies");
    expect(done).toContain("No price");
    expect(renderToStaticMarkup(<OwnershipValue o={{ cards: 2, owned: 0, needed: 2, needed_cost_usd: 0, needed_without_price: 2 }} />)).not.toContain("$0.00");
    expect(renderToStaticMarkup(<OwnershipValue o={{ cards: 2, owned: 0, needed: 2, needed_cost_usd: 1, needed_without_price: 0, owned_value_usd: null }} />)).toContain("None yet");
    expect(done).toContain("Nothing");
  });
});


describe("a deck's two totals", () => {
  it("says the deck at its printings beside the cheapest printings, each labelled", () => {
    const html = renderToStaticMarkup(<DeckPrices singles={value} printings={atIts} />);
    expect(html).toContain("At its printings");
    expect(html).toContain("$2,009.00");
    expect(html).toContain("Your copies&#x27; printings for 1 copy, the printings the list names for 2 copies, the cheapest printing for 30 copies with no printing of their own.");
    expect(html).toContain("At the cheapest printings");
    expect(html).toContain("$4.25");
    expect(html).toContain("not store quotes or buylist offers");
    const box = renderToStaticMarkup(<DeckPrices singles={value} printings={{ ...atIts, basis: "box", own_copies: 0 }} precon />);
    expect(box).toContain("At the box&#x27;s printings");
    expect(box).toContain("The printing in the precon&#x27;s own set for 2 copies, the cheapest printing for 30 copies its set doesn&#x27;t print.");
  });

  it("gives a pasted list the cheapest printings alone and says why", () => {
    const html = renderToStaticMarkup(<DeckPrices singles={value} pasted />);
    expect(html).not.toContain("At its printings");
    expect(html).toContain("A pasted list is read by name");
  });

  it("labels both on a line, a tile and the deck's Value tile", () => {
    expect(renderToStaticMarkup(<SinglesPrice value={value} at={{ ...atIts, basis: "box" }} />)).toContain("in singles at the box&#x27;s printings, <b>$4.25</b> (partial: 2 copies without a price) at the cheapest printings");
    expect(renderToStaticMarkup(<SinglesPrice value={value} />)).toContain("in singles at the cheapest printings");
    const tile = renderToStaticMarkup(<SinglesAmount value={value} at={atIts} />);
    expect(tile).toContain("<b>$2,009.00</b>");
    expect(tile).toContain("$4.25, partial cheapest");
    expect(singlesSourceLine([value], [atIts])).toBe("Deck prices are what the singles cost at each deck's printings, then at the cheapest printings: TCGplayer market via Scryfall, Oct 25 to Oct 26. Partial means some cards have no price.");
    // Both totals' dates, the older one's too.
    expect(valueTile({ singles_value: value, printings_value: { ...atIts, oldest_date: "2026-10-20" } })).toEqual({ big: "$2,009.00", note: "At its printings. $4.25 at the cheapest, partial (2 without a price). TCGplayer market via Scryfall, Oct 20 to Oct 26" });
    // A server from before both totals: the cheapest alone, labelled so.
    expect(valueTile({ singles_value: value })).toEqual({ big: "$4.25", note: "At the cheapest printings, partial (2 without a price). TCGplayer market via Scryfall, Oct 25 to Oct 26" });
    // Unknown stays unknown, never $0.
    expect(valueTile({ singles_value: { ...value, usd: null }, printings_value: { ...atIts, usd: null } }).big).toBe("No price");
  });
});

describe("BuylistReferences", () => {
  const b = {
    provider: "Card Kingdom buylist via MTGJSON", date: "2026-11-01", copies: 33, offered_copies: 31, no_offer_copies: 1, unmatched_copies: 1,
    basics: 30,
    cards: [
      { name: "Island", set_code: "lea", collector_number: "287", finish: "nonfoil", qty: 1, offer_usd: 50, basic: true },
      { name: "Sol Ring", set_code: "cmm", collector_number: "410", finish: "nonfoil", qty: 1, offer_usd: 1.25, basic: false },
      { name: "Bulk card", set_code: "cmm", collector_number: "411", finish: "nonfoil", qty: 1, offer_usd: 0.01, basic: false },
    ],
  };
  it("keeps premium basics and penny prices individually visible without inventing saleable cash", () => {
    const html = renderToStaticMarkup(<DeckPrices singles={value} buylist={b} />);
    expect(html.indexOf("Buylist references")).toBeLessThan(html.indexOf("Market value (estimate)"));
    expect(html).toContain("A dated price for 31 of your 33 copies");
    expect(html).toContain("Card Kingdom buylist via MTGJSON, Nov 1");
    expect(html).toContain("$50.00");
    expect(html).toContain("LEA 287");
    expect(html).toContain("$0.01");
    expect(html).toContain("not added into a resale total");
    expect(html).not.toContain("$51.26");
    expect(html).not.toContain("Buylist cash");
    expect(html).toContain("1 copy with no buylist price (unknown, not $0)");
    expect(html).toContain("1 copy not near-mint English");
    expect(html).toContain("including premium versions");
  });
  it("never shows missing prices as zero", () => {
    const html = renderToStaticMarkup(<BuylistReferences b={{ ...b, offered_copies: 0, cards: [] }} />);
    expect(html).toContain("No buylist price for any of your 33 copies");
    expect(html).not.toContain("$0.00");
  });
});
