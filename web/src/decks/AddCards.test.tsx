// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Found, SearchResult } from "../api";
import { AddCards } from "./AddCards";
import type { Hit } from "./cardFit";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const hit = (over: Partial<Hit>): Hit => ({ oracle_id: over.name, mana_cost: null, type_line: "Artifact", oracle_text: "", color_identity: "", legalities: { commander: "legal" }, image_small: null, owned: 0, owned_in: null, ...over }) as Hit;
const HITS: Hit[] = [
  hit({ name: "Sol Ring", owned: 2, owned_in: "Trade binder" }),
  hit({ name: "Lightning Bolt", type_line: "Instant", color_identity: "R" }),
  hit({ name: "Forest", type_line: "Basic Land — Forest", color_identity: "G" }),
  hit({ name: "Channel", type_line: "Sorcery", color_identity: "G", legalities: { commander: "banned" } }),
];
const LIST = "Commander\n1 Omo, Queen of Vesuva\n\nDeck\n1 Sol Ring\n2 Forest";

let host: HTMLElement;
let root: Root;
let client: QueryClient;

/** The page with the search already answered for what gets typed. */
function show(props: { text?: string; identity?: string | null; onChange?: (next: string) => void; disabled?: boolean; note?: string }) {
  const result: SearchResult = { total: 40, page: 1, page_size: 60, cards: HITS };
  for (const query of ["ring", "(ring) id<=ug"]) client.setQueryData(["search", query, "edhrec", 1], result);
  act(() =>
    root.render(
      <QueryClientProvider client={client}>
        <AddCards text={props.text ?? LIST} identity={props.identity === undefined ? "UG" : props.identity} onChange={props.onChange ?? (() => {})} disabled={props.disabled} note={props.note} />
      </QueryClientProvider>,
    ),
  );
  const input = host.querySelector<HTMLInputElement>('input[type="search"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "ring");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  // The search waits a moment after typing stops.
  act(() => vi.advanceTimersByTime(300));
}
const row = (name: string) => [...host.querySelectorAll("li")].find((li) => li.querySelector("b")?.textContent === name)!;
const buttons = (name: string) => [...row(name).querySelectorAll("button")].map((b) => b.textContent);
const press = (name: string, label: string) => act(() => [...row(name).querySelectorAll("button")].find((b) => b.textContent === label)!.click());

beforeEach(() => {
  vi.useFakeTimers();
  client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  client.clear();
  localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Add cards", () => {
  it("shows nothing but the search until something is typed", () => {
    act(() => root.render(<QueryClientProvider client={client}><AddCards text={LIST} identity="UG" onChange={() => {}} /></QueryClientProvider>));
    expect(host.querySelector("h2")!.textContent).toBe("Add or take out cards");
    expect(host.querySelector("ul")).toBeNull();
    expect(host.textContent).toContain("Only cards in the commander's colors (Simic)");
  });

  it("offers cards that fit the deck until something is typed, yours before any other", () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
    const offer = (name: string, over: Partial<Hit & Found> = {}) => hit({ name, edhrec_rank: 900, ...over });
    client.setQueryData(["search", "fits", "d1", null], {
      bracket: 2,
      no_game_changers: true,
      yours: ["Exploration", "Azusa", "Burgeoning", "Ramunap Excavator", "Crucible of Worlds"].map((name) => offer(name, { owned: 1, free: 1, owned_in: "Green box", like: ["Oracle of Mul Daya", "Growth Spiral"] })),
      others: [offer("Dryad Arbor", { shares: [{ what: "landfall", cards: 9 }, { what: "Plant", cards: 3 }], cheapest_usd: 1.5, cheapest_date: "2025-12-30" })],
      staples: [offer("Rhystic Study")],
    });
    const onChange = vi.fn();
    const draw = () => act(() => root.render(<QueryClientProvider client={client}><AddCards deckId="d1" text={LIST} identity="UG" onChange={onChange} /></QueryClientProvider>));
    draw();
    const shown = () => [...host.querySelectorAll("li b")].map((b) => b.textContent);
    expect(shown()).toEqual(["Exploration", "Azusa", "Burgeoning", "Ramunap Excavator"]);
    expect(row("Exploration").textContent).toContain("Like Oracle of Mul Daya and Growth Spiral. You own 1 (in Green box).");
    press("Exploration", "Add");
    expect(onChange).toHaveBeenCalledWith(`${LIST}\n1 Exploration`);
    act(() => [...host.querySelectorAll("button")].find((b) => b.textContent === "Show all 7")!.click());
    expect([...host.querySelectorAll("h4")].map((h) => h.textContent)).toEqual(["Yours, not in a deck", "Others", "Strong in most decks"]);
    expect(shown()).toHaveLength(7);
    expect(row("Dryad Arbor").textContent).toContain("Shares landfall (9 cards) and Plant (3) with this deck. From $1.50 (Dec 30, 2025).");
    expect(row("Rhystic Study").textContent).toContain("No market price.");
    expect(row("Exploration").textContent).not.toContain("market price");
    // A search takes their place.
    show({});
    expect(host.textContent).not.toContain("Cards that fit this deck");
  });

  it("asks again what fits each time it opens, so a saved change to the deck counts", async () => {
    const answer = (name: string) => ({ yours: [], staples: [], bracket: 2, no_game_changers: true, others: [hit({ name, color_identity: "G", like: ["Growth Spiral"] } as Partial<Hit>)] });
    let now = answer("Exploration");
    const asked = vi.fn(async (_url: string) => new Response(JSON.stringify(now), { headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", asked);
    const open = async () => {
      act(() => root.render(<QueryClientProvider client={client}><AddCards deckId="d1" text={LIST} identity="UG" onChange={() => {}} /></QueryClientProvider>));
      await act(async () => vi.advanceTimersByTimeAsync(0));
    };
    await open();
    expect(host.querySelector("li b")!.textContent).toBe("Exploration");
    act(() => root.render(null));
    now = answer("Azusa");
    await open();
    expect(asked.mock.calls.filter(([url]) => url.includes("/fits"))).toHaveLength(2);
    expect(host.querySelector("li b")!.textContent).toBe("Azusa");
  });

  it("keeps to a price, and remembers it on this device", async () => {
    const answer = { yours: [], staples: [], bracket: 3, no_game_changers: false, others: [hit({ name: "Exploration", color_identity: "G", like: ["Growth Spiral"] } as Partial<Hit>)] };
    const asked = vi.fn(async (url: string) => new Response(JSON.stringify(url.includes("max_usd=5") ? { ...answer, others: [] } : answer), { headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", asked);
    act(() => root.render(<QueryClientProvider client={client}><AddCards deckId="d1" text={LIST} identity="UG" onChange={() => {}} /></QueryClientProvider>));
    await act(async () => vi.advanceTimersByTimeAsync(0));
    const price = (label: string) => [...host.querySelectorAll<HTMLButtonElement>(".segmented button")].find((b) => b.textContent === label)!;
    expect(price("Any price").getAttribute("aria-pressed")).toBe("true");
    await act(async () => {
      price("Up to $5").click();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(asked.mock.calls.map(([url]) => url.split("/fits")[1]).filter((q) => q !== undefined)).toEqual(["", "?max_usd=5"]);
    // Nothing that cheap: it says so, and the prices stay to choose another.
    expect(host.textContent).toContain("Nothing at that price.");
    expect(price("Up to $5").getAttribute("aria-pressed")).toBe("true");
    expect(localStorage.getItem("yama.fits.most")).toBe("5");
    act(() => price("Any price").click());
    expect(localStorage.getItem("yama.fits.most")).toBeNull();
    expect(host.querySelector("li b")!.textContent).toBe("Exploration");
  });

  it("hides what's over the new limit while its answer is on the way", async () => {
    let answerNow = () => {};
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((done) => (answerNow = () => done(new Response(JSON.stringify({ yours: [], others: [hit({ name: "Azusa" })], staples: [] }), { headers: { "Content-Type": "application/json" } }))))));
    const card = (name: string, over: Partial<Found>) => hit({ name, ...over } as Partial<Hit>);
    client.setQueryData(["search", "fits", "d1", null], { yours: [card("Exploration", { free: 1, cheapest_usd: 30 })], others: [card("Burgeoning", { cheapest_usd: 30 }), card("Growth Spiral", { cheapest_usd: 0.2 }), card("Channel", {})], staples: [] });
    act(() => root.render(<QueryClientProvider client={client}><AddCards deckId="d1" text={LIST} identity="UG" onChange={() => {}} /></QueryClientProvider>));
    const shown = () => [...host.querySelectorAll("li b")].map((b) => b.textContent);
    expect(shown()).toEqual(["Exploration", "Burgeoning", "Growth Spiral", "Channel"]);
    act(() => [...host.querySelectorAll<HTMLButtonElement>(".segmented button")].find((b) => b.textContent === "Up to $5")!.click());
    expect(shown()).toEqual(["Exploration", "Growth Spiral"]);
    await act(async () => {
      answerNow();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(shown()).toEqual(["Azusa"]);
  });

  it("reads an answer from a server that gives only the two halves", () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
    client.setQueryData(["search", "fits", "d1", null], { yours: [], others: [hit({ name: "Exploration", like: ["Growth Spiral"] } as Partial<Hit>)] });
    act(() => root.render(<QueryClientProvider client={client}><AddCards deckId="d1" text={LIST} identity="UG" onChange={() => {}} /></QueryClientProvider>));
    expect(row("Exploration").textContent).toContain("Like Growth Spiral.");
    act(() => host.querySelector<HTMLButtonElement>(".help-heading button")!.click());
    expect(document.body.textContent).not.toContain("Bracket undefined");
  });

  it("offers the deck's own cards that could come out, and takes one out of the list", () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
    client.setQueryData(["search", "fits", "d1", null], { yours: [], staples: [], others: [hit({ name: "Exploration", color_identity: "G", like: ["Growth Spiral"] } as Partial<Hit>)] });
    const cut = (name: string) => ({ ...hit({ name }), free: 0, usd: null, price_date: null, little: true, why: { kind: "weaker" }, rated_above: 5, of: 6 });
    client.setQueryData(["deck-jobs", "d1", "v1"], { combos_known: true, cards: 100, whole: true, jobs: [], usual_as_of: "2026-12-30", in_combos: 2, cuts: ["Sol Ring", "A", "B", "C", "D"].map(cut) });
    const onChange = vi.fn();
    act(() => root.render(<QueryClientProvider client={client}><AddCards deckId="d1" versionId="v1" text={LIST} identity="UG" onChange={onChange} /></QueryClientProvider>));
    expect(host.textContent).toContain("Cards that fit this deck");
    expect(row("Sol Ring")).toBeUndefined();
    act(() => [...host.querySelectorAll("button")].find((b) => b.textContent === "To take out")!.click());
    expect(host.textContent).not.toContain("Cards that fit this deck");
    expect(host.querySelectorAll("li")).toHaveLength(4);
    expect(row("Sol Ring").textContent).toContain("5 of the other 6 cards compared are rated higher.");
    press("Sol Ring", "Remove");
    expect(onChange).toHaveBeenCalledWith("Commander\n1 Omo, Queen of Vesuva\n\nDeck\n2 Forest");
  });

  it("opens on the cards that could come out from the Stats tab's link", async () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
    client.setQueryData(["deck-jobs", "d1", "v1"], { combos_known: true, cards: 100, whole: true, jobs: [], usual_as_of: "2026-12-30", in_combos: 0, cuts: [{ ...hit({ name: "Sol Ring" }), little: true, why: { kind: "apart" }, rated_above: 5, of: 6 }] });
    act(() => root.render(<QueryClientProvider client={client}><AddCards startOnCuts versionId="v1" deckId="d1" text={LIST} identity="UG" onChange={() => {}} /></QueryClientProvider>));
    expect(host.querySelector("h3")!.textContent).toBe("Cards that could come out");
    expect(host.textContent).not.toContain("hasn't looked for combos");
    // Before anything could say what combos it has, the list says so.
    await act(async () => {
      client.setQueryData(["deck-jobs", "d1", "v1"], (kept: object) => ({ ...kept, combos_known: false }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(host.textContent).toContain("Yama hasn't looked for combos in this deck yet");
  });

  it("never shows the last list's cuts for the one just saved", () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
    client.setQueryData(["deck-jobs", "d1", "v1"], { cards: 100, whole: true, jobs: [], usual_as_of: "2026-12-30", in_combos: 0, combos_known: true, cuts: [{ ...hit({ name: "Sol Ring" }), little: true, why: { kind: "apart" }, rated_above: 5, of: 6 }] });
    act(() => root.render(<QueryClientProvider client={client}><AddCards startOnCuts versionId="v2" deckId="d1" text={LIST} identity="UG" onChange={() => {}} /></QueryClientProvider>));
    expect(host.textContent).not.toContain("Cards that could come out");
  });

  it("warns when the commander chosen since the last save rules out a card that fits the deck", () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
    client.setQueryData(["search", "fits", "d1", null], { yours: [], staples: [], others: [hit({ name: "Exploration", color_identity: "G", like: ["Growth Spiral"] } as Partial<Hit>)] });
    const draw = (identity: string) => act(() => root.render(<QueryClientProvider client={client}><AddCards deckId="d1" text={LIST} identity={identity} onChange={() => {}} /></QueryClientProvider>));
    draw("UG");
    expect(row("Exploration").textContent).toContain("Like Growth Spiral. No market price. Not in your collection.");
    draw("U");
    expect(row("Exploration").textContent).toContain("Like Growth Spiral. No market price. Outside your commander's colors (green). Not in your collection.");
  });

  it("says for each result whether it fits the deck and whether you own it", () => {
    show({});
    expect(row("Sol Ring").textContent).toContain("Legal in this deck.");
    expect(row("Sol Ring").textContent).toContain("You own 2 (in Trade binder).");
    expect(row("Lightning Bolt").textContent).toContain("Outside your commander's colors (red).");
    expect(row("Lightning Bolt").textContent).toContain("Not in your collection.");
    expect(row("Channel").textContent).toContain("Banned in Commander.");
    expect(host.textContent).toContain("Showing the 4 most played of 40 matches.");
  });

  it("offers Add for a card not in the list, Remove for one that is, and both for a basic", () => {
    show({});
    expect(buttons("Lightning Bolt")).toEqual(["Consider", "Add"]);
    expect(buttons("Sol Ring")).toEqual(["Remove"]);
    expect(row("Sol Ring").textContent).toContain("In the list");
    expect(buttons("Forest")).toEqual(["Remove", "Add another"]);
    expect(row("Forest").textContent).toContain("2 in the list");
  });

  it("adds a card to the list's text with one press, and tells a screen reader", () => {
    const onChange = vi.fn();
    show({ onChange });
    press("Lightning Bolt", "Add");
    expect(onChange).toHaveBeenCalledWith(`${LIST}\n1 Lightning Bolt`);
    expect(host.querySelector('[role="status"]')!.textContent).toBe("Added Lightning Bolt: in the list.");
  });

  it("names each button for what it does to which card", () => {
    show({});
    const names = (card: string) => [...row(card).querySelectorAll("button")].map((b) => b.getAttribute("aria-label"));
    expect(names("Lightning Bolt")).toEqual(["Consider Lightning Bolt: keep it with the deck, not in it", "Add Lightning Bolt to the list"]);
    expect(names("Sol Ring")).toEqual(["Remove Sol Ring from the list"]);
    expect(names("Forest")).toEqual(["Remove Forest from the list", "Add another Forest"]);
  });

  it("keeps Remove and Add in places of their own, so a second press never lands on the other", () => {
    show({});
    const slots = (card: string) => [...row(card).querySelectorAll(".edit-list-hit-slot")].map((s) => s.textContent);
    expect(slots("Lightning Bolt")).toEqual(["", "Consider", "Add"]);
    expect(slots("Sol Ring")).toEqual(["Remove", "", ""]);
    expect(slots("Forest")).toEqual(["Remove", "", "Add another"]);
  });

  it("follows the list as it changes: the pressed card's button gives way to the other, which takes focus", () => {
    let text = LIST;
    const render = () => show({ text, onChange: (next) => (text = next) });
    render();
    const addButton = row("Lightning Bolt").querySelector<HTMLButtonElement>('[data-act="add"]')!;
    addButton.focus();
    act(() => addButton.click());
    render();
    expect(buttons("Lightning Bolt")).toEqual(["Remove"]);
    expect(document.activeElement).toBe(row("Lightning Bolt").querySelector("button"));
    press("Lightning Bolt", "Remove");
    render();
    expect(buttons("Lightning Bolt")).toEqual(["Consider", "Add"]);
    expect(text).toBe(LIST);
  });

  it("never offers to remove the commander", () => {
    show({ text: "Commander\n1 Sol Ring\n\nDeck\n1 Forest" });
    expect(row("Sol Ring").textContent).toContain("Your commander");
    expect(buttons("Sol Ring")).toEqual([]);
  });

  it("says a card is in the sideboard, and still offers to add it to the deck", () => {
    const onChange = vi.fn();
    const text = `${LIST}\n\nSideboard\n1 Lightning Bolt`;
    show({ text, onChange });
    expect(row("Lightning Bolt").textContent).toContain("In the sideboard");
    expect(row("Lightning Bolt").textContent).not.toContain("In the list");
    expect(buttons("Lightning Bolt")).toEqual(["Remove", "Add"]);
    press("Lightning Bolt", "Remove");
    expect(onChange).toHaveBeenLastCalledWith(`${LIST}\n\nSideboard`);
    press("Lightning Bolt", "Add");
    expect(onChange).toHaveBeenLastCalledWith(`${LIST}\n1 Lightning Bolt\n\nSideboard\n1 Lightning Bolt`);
  });

  it("keeps an or in the search inside the commander's colors", () => {
    show({});
    // The results came from the query with what was typed in brackets (see `show`).
    expect(host.querySelectorAll("li")).toHaveLength(4);
  });

  it("shows why the buttons are off when the list can't be edited a line at a time", () => {
    show({ disabled: true, note: "This list is written in another site's format." });
    expect(host.textContent).toContain("This list is written in another site's format.");
    expect([...host.querySelectorAll<HTMLButtonElement>("li button")].every((b) => b.disabled)).toBe(true);
  });

  it("takes a card out with one press, and adds another copy of a basic", () => {
    const onChange = vi.fn();
    show({ onChange });
    press("Sol Ring", "Remove");
    expect(onChange).toHaveBeenLastCalledWith("Commander\n1 Omo, Queen of Vesuva\n\nDeck\n2 Forest");
    press("Forest", "Add another");
    expect(onChange).toHaveBeenLastCalledWith("Commander\n1 Omo, Queen of Vesuva\n\nDeck\n1 Sol Ring\n3 Forest");
  });

  it("puts a card under Considering, and moves it into the deck from there", () => {
    const onChange = vi.fn();
    show({ onChange });
    press("Lightning Bolt", "Consider");
    expect(onChange).toHaveBeenLastCalledWith(`${LIST}\n\nConsidering\n1 Lightning Bolt`);
    expect(host.querySelector('[role="status"]')!.textContent).toBe("Put Lightning Bolt under Considering.");
  });

  it("shows a considered card as Considering, not in the list: Add moves it in, Remove drops it", () => {
    const onChange = vi.fn();
    const text = `${LIST}\n\nConsidering\n1 Lightning Bolt`;
    show({ onChange, text });
    expect(row("Lightning Bolt").textContent).toContain("Considering");
    expect(row("Lightning Bolt").textContent).not.toContain("In the list");
    expect(buttons("Lightning Bolt")).toEqual(["Remove", "Add"]);
    press("Lightning Bolt", "Add");
    expect(onChange).toHaveBeenLastCalledWith(`${LIST}\n1 Lightning Bolt\n\nConsidering`);
    press("Lightning Bolt", "Remove");
    expect(onChange).toHaveBeenLastCalledWith(`${LIST}\n\nConsidering`);
  });

  it("has no color filter and judges only the format when the deck has no commander", () => {
    show({ identity: null, text: "1 Sol Ring" });
    expect(host.querySelector('input[type="checkbox"]')).toBeNull();
    expect(row("Lightning Bolt").textContent).toContain("Legal in Commander.");
  });

  it("holds its buttons while another list loads into the box", () => {
    show({ disabled: true });
    expect([...host.querySelectorAll<HTMLButtonElement>("li button")].every((b) => b.disabled)).toBe(true);
  });
});
