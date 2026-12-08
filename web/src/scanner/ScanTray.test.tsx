// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Card } from "../api";
import type { RecentCard } from "./price";

const rated = (rating: number, tier: "top" | "strong" | "playable" | null, why = "") => ({ status: "rated" as const, rating, tier, why });
const ranks: Record<string, Partial<Card>> = {
  "o-sol": { edhrec_rank: 1, game_changer: false, rating: rated(89, "top") },
  "o-rhystic": { edhrec_rank: 40, game_changer: true, rating: rated(100, "top") },
  "o-westvale": { edhrec_rank: 2400, game_changer: false, rating: rated(61, "playable") },
  "o-bulk": { edhrec_rank: 24000, game_changer: false, rating: rated(30, null) },
  "o-cradle": { edhrec_rank: 300, game_changer: true, reserved: true, rating: rated(97, "top") },
};
vi.mock("../offline/cards", () => ({ offlineCard: async (id: string) => (ranks[id] ? ({ oracle_id: id, ...ranks[id] } as Card) : null) }));

const { ScanTray, trayTotal } = await import("./ScanTray");
const { playLine, playTag } = await import("./playable");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const prices = (usd: number | null, foil: number | null = null, date = "2026-11-14") => ({ usd, usd_foil: foil, usd_etched: null, date });
const cards: RecentCard[] = [
  { key: "a", name: "Westvale Abbey", set: "soi", number: "281", finish: "foil", copies: 1, prices: prices(1.1, 3.2), image: "https://cards.scryfall.io/small/front/a.jpg", oracleId: "o-westvale" },
  { key: "b", name: "Sol Ring", set: "ecc", number: "57", finish: "nonfoil", copies: 2, prices: prices(1.5, null, "2026-11-15"), image: null, oracleId: "o-sol", state: "saving" },
  { key: "c", name: "Bulk Bear", set: "woc", number: "145", finish: "nonfoil", copies: 1, prices: prices(null), oracleId: "o-bulk", state: "failed" },
  { key: "d", name: "Rhystic Study", set: "pcy", number: "45", finish: "proxy", copies: 1, prices: prices(30), oracleId: "o-rhystic" },
];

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
const settle = () => act(() => new Promise((r) => setTimeout(r, 0)));

describe("the strip of cards scanned (Bryan, 16 Nov 2026)", () => {
  it("shows each card newest first with its price in the finish filed, and the dated total", async () => {
    const open = vi.fn();
    act(() => root.render(<ScanTray cards={cards} worth={2} onOpen={open} onReview={() => undefined} />));
    await settle();
    const tiles = [...host.querySelectorAll<HTMLButtonElement>(".scan-tile")];
    expect(tiles.map((t) => t.querySelector(".scan-tile-price")?.textContent)).toEqual(["$3.20", "$1.50", "Unsaved", "Proxy"]);
    expect(tiles[0]!.className).toContain("is-newest");
    // Worth it: $3.20 foil at $2. A missing price never is; nor is a proxy, whatever its printing costs.
    expect(tiles.map((t) => t.classList.contains("is-worth"))).toEqual([true, false, false, false]);
    expect(tiles[1]!.className).toContain("is-saving");
    expect(tiles[2]!.className).toContain("is-failed");
    expect(host.querySelector(".scan-tray-last")?.textContent).toBe("Westvale Abbey SOI #281");
    expect(host.querySelector(".scan-tray-total")?.textContent).toBe("5 cards, $6.20 market, Nov 14 to Nov 15, 1 unpriced");
    // A failed save turns Review all into how many weren't saved, which opens the same list.
    expect(host.querySelector(".scan-tray-review")?.textContent).toBe("1 to try again");
    expect(tiles[1]!.getAttribute("aria-label")).toBe("Sol Ring, ECC 57, $1.50, 2 copies, Top, saving. Show it larger");
    act(() => tiles[2]!.click());
    expect(open).toHaveBeenCalledWith("c");
  });

  it("tags the cards that see play in Commander, and not the bulk: on the card just added, and in every card's label", async () => {
    act(() => root.render(<ScanTray cards={cards} worth={2} />));
    await settle();
    // Only the newest shows its tag (16 Nov 2026: the strip was too busy); every tile still says it.
    expect([...host.querySelectorAll(".scan-tile")].map((t) => t.querySelector(".scan-tile-tag")?.textContent ?? null)).toEqual(["Playable", null, null, null]);
    const labels = [...host.querySelectorAll(".scan-tile")].map((t) => t.getAttribute("aria-label") ?? "");
    expect(labels[1]).toContain("Top");
    expect(labels[2]).not.toMatch(/Top|Strong|Playable/);
    expect(labels[3]).toMatch(/Game Changer|GC/);
    // Without onOpen the tiles are pictures, not buttons.
    expect(host.querySelector("button.scan-tile")).toBeNull();
  });

  it("says on every tile, and in the head for the card just added, that a Reserve List card won't be reprinted (8 Dec 2026)", async () => {
    const cradle: RecentCard = { key: "r", name: "Gaea's Cradle", set: "usg", number: "321", finish: "nonfoil", copies: 1, prices: prices(900), oracleId: "o-cradle" };
    act(() => root.render(<ScanTray cards={[cards[0]!, cradle, ...cards.slice(1)]} worth={2} onOpen={() => undefined} />));
    await settle();
    const tiles = [...host.querySelectorAll(".scan-tile")];
    expect(tiles.map((t) => t.querySelector(".scan-tile-rl")?.textContent ?? null)).toEqual([null, "Reserve List", null, null, null]);
    expect(tiles[1]!.getAttribute("aria-label")).toBe("Gaea's Cradle, USG 321, $900.00, Game Changer, Reserve List, won't be reprinted. Show it larger");
    expect(host.querySelector(".scan-tray-rl")).toBeNull();
    act(() => root.render(<ScanTray cards={[cradle, ...cards]} worth={2} onOpen={() => undefined} />));
    await settle();
    expect(host.querySelector(".scan-tray-last")?.textContent).toBe("Gaea's Cradle USG #321 Reserve List");
  });

  it("says nothing with no cards", () => {
    act(() => root.render(<ScanTray cards={[]} worth={2} />));
    expect(host.innerHTML).toBe("");
  });

  it("totals only known prices", () => {
    expect(trayTotal([cards[2]!])).toEqual({ head: "1 card", note: "no prices" });
    expect(trayTotal([cards[3]!])).toEqual({ head: "1 card", note: null });
    // A price without a date is in the total and said to be undated; with no dates at all, "date unknown".
    const undated: RecentCard = { key: "u", name: "Undated", finish: "nonfoil", copies: 2, prices: { usd: 3, usd_foil: null, usd_etched: null, date: null } };
    expect(trayTotal([cards[1]!, undated])).toEqual({ head: "4 cards, $9.00", note: "market, Nov 15, 2 undated" });
    expect(trayTotal([undated])).toEqual({ head: "2 cards, $6.00", note: "market, date unknown" });
  });
});

describe("playability", () => {
  it("tags the strongest reason, and says where it comes from", () => {
    // The rating's tier since 8 Dec 2026, not the raw rank: a top-1,000 card can be a mere Playable.
    expect(playTag({ rank: 50, gameChanger: true, mark: rated(100, "top") })).toBe("game-changer");
    expect(playTag({ rank: 15, gameChanger: false, mark: rated(67.8, "playable") })).toBe("playable");
    expect(playTag({ rank: 646, gameChanger: false, mark: rated(74, "strong") })).toBe("strong");
    expect(playTag({ rank: 5092, gameChanger: false, mark: rated(54, null) })).toBeNull();
    expect(playTag({ rank: 10_099, gameChanger: false, mark: { status: "new", rating: 52, tier: null, why: "", looks_playable: true } })).toBe("looks-playable");
    expect(playTag({ rank: null, gameChanger: false, mark: { status: "prerelease", rating: null, tier: null, why: "", releases_on: "2027-02-05" } })).toBe("not-out");
    expect(playTag({ rank: 1000, gameChanger: false })).toBeNull();
    expect(playTag(null)).toBeNull();
    expect(playLine({ rank: 2400, gameChanger: false, mark: rated(61, "playable", "In about 6% of black decks.") })).toBe("In about 6% of black decks.");
    expect(playLine({ rank: 24000, gameChanger: false })).toBeNull();
    expect(playLine({ rank: 40, gameChanger: true, mark: rated(100, "top", "In about a quarter of blue decks.") })).toBe("On the Game Changer list. In about a quarter of blue decks.");
    expect(playLine({ rank: null, gameChanger: null })).toBeNull();
  });
});

describe("the strip's head is the receipt (design pass, 16 Nov 2026)", () => {
  it("names the card just added with what can be done about it, and says an event in its place", async () => {
    act(() => root.render(<ScanTray cards={cards} worth={2} actions={<button>Undo</button>} />));
    await settle();
    const head = host.querySelector(".scan-tray-head")!;
    expect(head.querySelector(".scan-tray-last")?.textContent).toContain("Westvale Abbey");
    expect(head.querySelector(".scan-tray-do")?.textContent).toBe("Undo");
    act(() => root.render(<ScanTray cards={cards} worth={2} event="Took out Sol Ring (ECC 57)" />));
    await settle();
    expect(head.querySelector(".scan-tray-last")?.textContent).toBe("Took out Sol Ring (ECC 57)");
    expect(head.querySelector(".scan-tray-do")).toBeNull();
  });

  it("offers Clear beside Review all when the host can clear the list", async () => {
    const clear = vi.fn();
    act(() => root.render(<ScanTray cards={cards} worth={2} onReview={() => undefined} onClear={clear} />));
    await settle();
    const button = host.querySelector<HTMLButtonElement>(".scan-tray-clear");
    expect(button?.textContent).toBe("Clear");
    act(() => button!.click());
    expect(clear).toHaveBeenCalledOnce();
    act(() => root.render(<ScanTray cards={cards} worth={2} onReview={() => undefined} />));
    expect(host.querySelector(".scan-tray-clear")).toBeNull();
  });
});

describe("card first, printing after, and tie by price, in the strip", () => {
  const waiting: RecentCard[] = [
    { key: "w", name: "Arcane Signet", finish: "nonfoil", copies: 1, prices: null, image: null, state: "finding" },
    { key: "p", name: "Command Tower", finish: "nonfoil", copies: 1, prices: null, image: null, state: "pick" },
    { key: "s", name: "Sol Ring", set: "ecc", number: "57", finish: "nonfoil", copies: 1, prices: prices(1.5), byPrice: true },
  ];

  it("says where a card's printing is in place of its price, and marks one filed by price", async () => {
    act(() => root.render(<ScanTray cards={waiting} worth={2} />));
    await settle();
    const under = [...host.querySelectorAll(".scan-tile-price")].map((e) => e.textContent);
    expect(under).toEqual(["Finding…", "Pick printing", "$1.50"]);
    expect(host.querySelector(".scan-tile.is-finding")).not.toBeNull();
    expect(host.querySelector(".scan-tile.is-pick")).not.toBeNull();
    expect(host.querySelector(".scan-tile-by")?.textContent).toBe("By price");
    expect(host.querySelector(".scan-tray-last")?.textContent).toContain("finding the printing");
  });

  it("leaves cards without a printing out of the total, and says how many", () => {
    expect(trayTotal(waiting)).toEqual({ head: "3 cards, $1.50", note: "market, Nov 14, 2 without a printing yet" });
    expect(trayTotal(waiting.slice(0, 1))).toEqual({ head: "1 card", note: "1 without a printing yet" });
  });

  it("tells a screen reader that a tile isn't saved yet", async () => {
    const { tileLabel } = await import("./ScanTray");
    expect(tileLabel(waiting[0]!, null)).toBe("Arcane Signet, finding the printing, not saved yet");
    expect(tileLabel(waiting[2]!, null)).toBe("Sol Ring, ECC 57, $1.50, printing by price");
  });
});
