import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { DeckEntry, DeckView } from "../api";
import { DeckCardsTab, linePrintings, type CardView, type useCardControls } from "./DeckCardsTab";

const entry = (name: string, type: string, cmc: number, o: Partial<DeckEntry> = {}): DeckEntry =>
  ({ name, oracle_id: `o-${name}`, board: "main", qty: 1, owned: 1, proxies: 0, needed: 0, cheapest_usd: 1, card: { type_line: type, cmc, image_normal: `https://img.test/${encodeURIComponent(name)}.jpg` }, ...o }) as never;

const creatures = Array.from({ length: 20 }, (_, i) => entry(`Bear ${i + 1}`, "Creature — Bear", 2));
const deck = {
  cards: [
    entry("Terra, Herald of Hope", "Legendary Creature — Human Wizard", 3, { board: "commander" }),
    ...creatures,
    entry("Sol Ring", "Artifact", 1, { owned: 0, proxies: 1 }),
    entry("Plains", "Basic Land — Plains", 0, { qty: 3, owned: 3 }),
  ],
  ownership: { price_date: "2026-11-11" },
} as unknown as DeckView;

const controls = (view: CardView) => ({ show: "all", setShow() {}, view, setView() {}, groupBy: "type", setGroupBy() {}, sort: "mv", setSort() {} }) as ReturnType<typeof useCardControls>;
const render = (view: CardView, outAt: ReadonlySet<string> = new Set()) =>
  renderToStaticMarkup(<DeckCardsTab deck={deck} controls={controls(view)} outAt={outAt} atBracket={outAt.size ? 3 : null} status={() => null} onOpen={() => {}} />);

describe("the Cards tab's Stacks view", () => {
  it("is offered beside Pictures, List and Table", () => {
    expect(render("list")).toMatch(/>Pictures<\/button><button[^>]*>Stacks<\/button><button[^>]*>List<\/button>/);
  });

  it("lays each group out as stacks of whole card pictures, a long group split in two", () => {
    const html = render("stacks");
    expect(html).toContain('class="cards-stacks"');
    const creaturesGroup = html.slice(html.indexOf('id="g-creatures"'), html.indexOf("</section>", html.indexOf('id="g-creatures"')));
    expect(creaturesGroup.match(/class="cards-stack"/g)).toHaveLength(2);
    expect(creaturesGroup.match(/class="cards-stack-card"/g)).toHaveLength(20);
    // Each card is one button named for what it is, with its count and copy marks over the name bar.
    expect(html).toContain('aria-label="3 Plains"');
    expect(html).toMatch(/aria-label="Sol Ring, proxy"[^]*?card-chip proxy">Proxy</);
    expect(html).toMatch(/qty-badge num">×3</);
  });

  it("shortens the bracket preview's chip to fit the name bar, keeping the whole of it in the label", () => {
    const html = render("stacks", new Set(["Sol Ring"]));
    expect(html).toMatch(/aria-label="Sol Ring, proxy, out at Bracket 3"[^]*?card-chip out">Out</);
    expect(render("pictures", new Set(["Sol Ring"]))).toContain('card-chip out">Out at Bracket 3<');
  });

  it("gives a marked card its own class, so its marks get room under the name bar", () => {
    const html = render("stacks");
    expect(html).toMatch(/class="cards-stack-card is-marked"[^>]*aria-label="Sol Ring, proxy"/);
    expect(html).toMatch(/class="cards-stack-card is-marked"[^>]*aria-label="3 Plains"/);
    expect(html).toMatch(/class="cards-stack-card"[^>]*aria-label="Bear 1"/);
  });

  it("keeps the other views out of the stacks wrapper", () => {
    expect(render("pictures")).not.toContain("cards-stacks");
  });
});

describe("the Cards tab's total", () => {
  const tab = (show: "all" | "need" | "proxy", valueShown = false) =>
    renderToStaticMarkup(<DeckCardsTab deck={deck} controls={{ ...controls("list"), show }} outAt={new Set()} atBracket={null} status={() => null} onOpen={() => {}} valueShown={valueShown} />);

  it("prices what is showing, with the source and date", () => {
    expect(tab("all")).toMatch(/class="cards-total"><b class="num">\$25\.00<\/b><span class="dim">At the cheapest printings\. TCGplayer market via Scryfall, Nov 11</);
    expect(tab("proxy")).toMatch(/class="cards-total"><b class="num">\$1\.00</);
  });

  it("prices each line at its printings in the Table view, naming an older date", () => {
    const line = (usd: number, date: string) => ({ usd, unpriced: 0, date, printings: [{ qty: 1, set_code: "lea", collector_number: "270", finish: "nonfoil", from: "owned", usd_each: usd }], cheapest_copies: 0 });
    const priced = {
      ...deck,
      cards: [
        entry("Sol Ring", "Artifact", 1, { cheapest_printing: { scryfall_id: "x", set_code: "cmm", set_name: "Commander Masters", collector_number: "1", date: "2026-11-11" }, at_printings: line(2000, "2026-11-11") }),
        entry("Mox Pearl", "Artifact", 0, { cheapest_printing: { scryfall_id: "x", set_code: "cmm", set_name: "Commander Masters", collector_number: "1", date: "2026-11-11" }, at_printings: line(4000, "2026-11-09") }),
      ],
    } as unknown as DeckView;
    const html = renderToStaticMarkup(<DeckCardsTab deck={priced} controls={controls("table")} outAt={new Set()} atBracket={null} status={() => null} onOpen={() => {}} />);
    expect(html).toContain(">At its printing</th>");
    expect(html).toContain("$2,000.00<span class=\"dim cards-older\"> LEA 270</span>");
    expect(html).toContain("$4,000.00<span class=\"dim cards-older\"> LEA 270, Nov 9</span>");
  });

  it("names the printings a line's price at its printings counts", () => {
    const p = (set: string, n: string, finish = "nonfoil") => ({ qty: 1, set_code: set, collector_number: n, finish, from: "owned", usd_each: 1 });
    expect(linePrintings({ usd: 19.25, unpriced: 0, date: "2026-12-08", printings: [p("unf", "235", "foil")], cheapest_copies: 29 })).toBe("UNF 235, foil and 29 at the cheapest");
    expect(linePrintings({ usd: 4, unpriced: 0, date: "2026-12-08", printings: [], cheapest_copies: 1 })).toBe("the cheapest");
    expect(linePrintings({ usd: 3, unpriced: 1, date: "2026-12-08", printings: [p("a", "1"), p("b", "2")], cheapest_copies: 1 })).toBe("3 printings, 1 without a price");
  });

  it("isn't repeated while the page's own Value tile shows the whole deck", () => {
    expect(tab("all", true)).not.toContain("cards-total");
    expect(tab("proxy", true)).toContain("cards-total");
  });

  it("has no total for a view with no cards, where No price would read as unknown", () => {
    const html = tab("need");
    expect(html).toContain("Nothing to get.");
    expect(html).not.toContain("cards-total");
    expect(html).not.toContain("No price");
  });

  it("offers one View button for a phone to open the layout, grouping and sort", () => {
    expect(tab("all")).toMatch(/aria-expanded="false"[^>]*>View: List<\/button>/);
  });
});

describe("a Reserve List card in the deck's list (8 Dec 2026)", () => {
  const cradle = entry("Gaea's Cradle", "Legendary Land", 0, { card: { type_line: "Legendary Land", cmc: 0, image_normal: null, reserved: true } as never });
  const flagged = { ...deck, cards: [...deck.cards, cradle] } as DeckView;
  const tab = (view: CardView) => renderToStaticMarkup(<DeckCardsTab deck={flagged} controls={controls(view)} outAt={new Set()} atBracket={null} status={() => null} onOpen={() => {}} />);

  it("is marked in the pictures, list and table, and named in every card's label", () => {
    for (const view of ["pictures", "list", "table"] as const) expect(tab(view).match(/card-chip rl"[^>]*>Reserve List</g), view).toHaveLength(1);
    // The stacks show only name bars: there the label says it.
    expect(tab("stacks")).not.toContain("card-chip rl");
    expect(tab("stacks")).toContain(`aria-label="Gaea&#x27;s Cradle, Reserve List"`);
  });
});
