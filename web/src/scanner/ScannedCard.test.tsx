// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Card, Printing } from "../api";
import type { Added, Fix } from "./session";

vi.mock("../offline/cards", () => ({ offlineCard: async () => ({ oracle_id: "o-westvale", edhrec_rank: 2400, game_changer: false, reserved: false, rating: { status: "rated", rating: 61.4, tier: "playable", why: "In about 2% of all decks." } }) as Card }));
// The server's printing history for the card (asked once, when its sheet opens).
vi.mock("./history", () => ({
  useCardFacts: (id: string | null | undefined) =>
    id === "o-westvale"
      ? { reserved: false, history: { printings: 3, sets: 3, first: { set_code: "soi", set_name: "Shadows over Innistrad", released_at: "2016-04-08" }, last: { set_code: "cmm", set_name: "Commander Masters", released_at: "2023-08-04" }, next: null } }
      : id === "o-cradle"
        ? { reserved: true, history: { printings: 1, sets: 1, first: { set_code: "usg", set_name: "Urza's Saga", released_at: "1998-10-12" }, last: { set_code: "usg", set_name: "Urza's Saga", released_at: "1998-10-12" }, next: null } }
        : null,
}));
const { ScannedCard } = await import("./AddedList");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const entry: Added = {
  key: "k",
  name: "Westvale Abbey",
  oracle_id: "o-westvale",
  scryfall_id: "s",
  set: "soi",
  number: "281",
  image: "https://cards.scryfall.io/small/front/a.jpg",
  finish: "nonfoil",
  finishes: ["nonfoil", "foil"],
  container: null,
  copies: 2,
  auto: true,
  prices: { usd: 1.1, usd_foil: 3.2, usd_etched: null, date: "2026-11-14" },
};

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("a scanned card, large (Bryan, 16 Nov 2026)", () => {
  it("shows the card at normal size, its dated price, the other finish's price and why it's tagged", async () => {
    act(() => root.render(<ScannedCard a={entry} onFix={async () => undefined} onRetry={async () => undefined} onClose={() => undefined} />));
    await act(() => new Promise((r) => setTimeout(r, 0)));
    expect(host.querySelector<HTMLImageElement>(".scan-big-card img")?.src).toContain("/normal/");
    expect(host.querySelector(".scan-big-price")?.textContent).toBe("$1.10 market each, Nov 14");
    expect(host.textContent).toContain("Foil $3.20");
    // Its rating, tier and EDHREC rank, and why, with the sources credited (8 Dec 2026).
    const play = host.querySelector(".scan-big-play .rating-mark-shown")?.textContent;
    expect(play).toBe("Playable 61EDHREC #2,400");
    expect(host.querySelector(".scan-big-play .visually-hidden")?.textContent).toBe("Rated 61 of 100, Playable. EDHREC rank 2,400. In about 2% of all decks.");
    expect(host.querySelector(".scan-big-why")?.textContent).toContain("In about 2% of all decks.");
    expect(host.querySelector(".scan-big-why a[href='https://commanderspellbook.com']")).not.toBeNull();
    // Its printings, first and last; not on the Reserve List, so no mark.
    expect(host.querySelector(".scan-big-history")?.textContent).toBe("3 printings in 3 sets. First printed Apr 2016, Shadows over Innistrad. Last printed Aug 2023, Commander Masters.");
    expect(host.querySelector(".tag.rl")).toBeNull();
  });

  it("says plainly that a Reserve List card won't be reprinted", async () => {
    act(() => root.render(<ScannedCard a={{ ...entry, name: "Gaea's Cradle", oracle_id: "o-cradle" }} onFix={async () => undefined} onRetry={async () => undefined} onClose={() => undefined} />));
    await act(() => new Promise((r) => setTimeout(r, 0)));
    expect(host.querySelector(".scan-big-rl")?.textContent).toBe("Reserve List Wizards has promised never to reprint it.");
    expect(host.querySelector(".scan-big-history")?.textContent).toBe("1 printing in 1 set. Printed Oct 1998, Urza's Saga.");
  });

  it("changes the finish of the copies added here with one tap", async () => {
    const onFix = vi.fn(async (_a: Added, _f: Fix) => undefined);
    act(() => root.render(<ScannedCard a={entry} onFix={onFix} onRetry={async () => undefined} onClose={() => undefined} />));
    const foil = [...host.querySelectorAll<HTMLButtonElement>('[role="group"][aria-label="Finish"] button')].find((b) => b.textContent === "Foil")!;
    await act(async () => foil.click());
    expect(onFix).toHaveBeenCalledWith(entry, expect.objectContaining({ finish: "foil", copies: 2, scryfall_id: "s" }));
  });
});

describe("a provisional row, large (card first, printing after)", () => {
  it("lists its printings to pick, and the pick settles it; Remove lets it go", async () => {
    const { Provisional } = await import("./later");
    const row = new Provisional({ name: "Arcane Signet", confidence: 0.9, method: "art" }, 1, true, (p) => ({ name: p.name, scryfall_id: p.scryfall_id, confidence: 0.9, method: "art" }));
    const p = (id: string, set: string, number: string, usd: number | null) =>
      ({ scryfall_id: id, oracle_id: "o", name: "Arcane Signet", set_code: set, set_name: set, collector_number: number, lang: "en", rarity: "common", finishes: ["nonfoil"], released_at: "2024-01-01", image_normal: null, image_small: null, back_image_normal: null, artist: null, price_date: "2026-11-20", usd, usd_foil: null, usd_etched: null, eur: null, eur_foil: null }) as Printing;
    row.offer([p("a", "woc", "145", 1.2), p("b", "c19", "236", null)]);
    row.giveUp();
    const later: Added = { ...entry, key: row.key, name: "Arcane Signet", scryfall_id: "", set: "", number: "", prices: null, later: row, wanted: "nonfoil" };
    let closed = 0;
    act(() => root.render(<ScannedCard a={later} onFix={async () => undefined} onRetry={async () => undefined} onClose={() => void (closed += 1)} />));
    expect(host.textContent).toContain("Pick the printing. Not saved to your collection until it has one.");
    const options = [...host.querySelectorAll<HTMLButtonElement>('[role="option"]')];
    expect(options.map((o) => o.querySelector(".scan-printing-number")?.textContent)).toEqual(["#145", "#236"]);
    // The price in the finish it would be filed in; a missing one says so, never $0.
    expect(options[1]!.querySelector(".scan-printing-what")?.textContent).toContain("No price");
    act(() => options[0]!.click());
    expect(row.state).toMatchObject({ phase: "settled", how: "picked", chosen: { scryfall_id: "a" } });
    const other = new Provisional({ name: "Arcane Signet", confidence: 0.9, method: "art" }, 1, true, (x) => ({ name: x.name, confidence: 0.9, method: "art" }));
    act(() => root.render(<ScannedCard a={{ ...later, later: other }} onFix={async () => undefined} onRetry={async () => undefined} onClose={() => void (closed += 1)} />));
    act(() => [...host.querySelectorAll("button")].find((b) => b.textContent === "Remove")!.click());
    expect(other.state.phase).toBe("dropped");
    expect(closed).toBe(1);
  });

  it("shows a proxy cue on a provisional row and offers File as a proxy", async () => {
    const { Provisional } = await import("./later");
    const row = new Provisional({ name: "Arcane Signet", confidence: 0.9, method: "art" }, 1, true, (pr, _how, asProxy) => ({
      name: pr.name,
      scryfall_id: pr.scryfall_id,
      confidence: 0.9,
      method: "art",
      ...(asProxy ? { finish: "proxy" as const } : {}),
    }));
    const p = { scryfall_id: "a", oracle_id: "o", name: "Arcane Signet", set_code: "woc", set_name: "woc", collector_number: "145", lang: "en", rarity: "common", finishes: ["nonfoil"], released_at: "2024-01-01", image_normal: null, image_small: null, back_image_normal: null, artist: null, price_date: "2026-11-20", usd: 1.2, usd_foil: null, usd_etched: null, eur: null, eur_foil: null } as Printing;
    row.flagProxy({ kind: "stamp", text: "NOT FOR SALE" });
    row.offer([p]);
    row.giveUp("Its collector line reads “NOT FOR SALE”.");
    const later: Added = { ...entry, key: row.key, name: "Arcane Signet", scryfall_id: "", set: "", number: "", prices: null, later: row, wanted: "nonfoil" };
    let closed = 0;
    act(() => root.render(<ScannedCard a={later} onFix={async () => undefined} onRetry={async () => undefined} onClose={() => void (closed += 1)} />));
    expect(host.textContent).toContain("This might be a proxy.");
    const proxyBtn = [...host.querySelectorAll("button")].find((b) => b.textContent === "File as a proxy")!;
    expect(proxyBtn).toBeDefined();
    act(() => proxyBtn.click());
    expect(row.state.phase).toBe("settled");
    expect(row.state.filed?.finish).toBe("proxy");
    expect(closed).toBe(1);
  });
});

