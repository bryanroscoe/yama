import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Checklist, Step } from "./model";
import { PrintSheet } from "./PrintSheet";
import { cssString, paperLabel, sheetOf } from "./sheet";

const step = (id: string, pos: number, section: string, cards: Step["cards"], extra: Partial<Step> = {}): Step => ({ id, pos, section, why: "", cards, status: "open", note: "", marked_at: null, ...extra });

// Two swaps for one deck and a pull from two boxes, as an assistant writes them.
const steps: Step[] = [
  step("1", 1, "Ahoy Mateys", [
    { role: "out", card: "Thriving Moor", from: "Ahoy Mateys", to: "Bulk Land, Viable section", color: "Land (B)" },
    { role: "in", card: "Watery Grave", set: "RAV", number: "286", proxy: true, from: "Pack A", to: "Ahoy Mateys", color: "Land (B/U)" },
  ], { why: "Shock land for the tapped land" }),
  step("2", 2, "Ahoy Mateys", [
    { role: "out", card: "Evacuation", from: "Ahoy Mateys", to: "Bulk Blue, Viable section", color: "U" },
    { role: "in", card: "Cyclonic Rift", set: "RTR", number: "35", proxy: true, from: "Pack A", to: "Ahoy Mateys", color: "U", image: "https://cards.scryfall.io/small/rift.jpg" },
  ], { status: "done", why: "One-sided at seven mana" }),
  step("3", 3, "", [{ role: "move", card: "Grim Tutor", set: "S99", number: "79", proxy: true, from: "Proxy Playables", to: "Atraxa Superfriends spares", color: "B" }], { why: "Finds Doubling Season" }),
  step("4", 4, "", [{ role: "move", card: "Ash Barrens", set: "C16", number: "56", proxy: false, from: "Playables", to: "Atraxa Superfriends spares", color: "Land" }], { status: "missing", note: "Not in Playables" }),
  step("5", 5, "", [{ role: "move", card: "Commander's Sphere", qty: 2, from: "Playables", to: "Atraxa Superfriends spares", color: "C" }]),
];
const markOf = (s: Step) => ({ status: s.status, note: s.note });

describe("a checklist on paper", () => {
  it("counts the piles to set out, swaps as take out then put in A to Z, and pulls one table per box", () => {
    const sheet = sheetOf(steps, markOf);
    // The deck being swapped isn't a pile: the cards going in go into it.
    expect(sheet.piles).toEqual([
      { name: "Atraxa Superfriends spares", copies: 4 },
      { name: "Bulk Blue, Viable section", copies: 1 },
      { name: "Bulk Land, Viable section", copies: 1 },
    ]);
    expect(sheet.copies).toBe(6);
    const [ahoy] = sheet.swaps;
    expect(ahoy!.title).toBe("Ahoy Mateys");
    expect(ahoy!.outs.map((r) => [r.card.card, r.partner])).toEqual([["Evacuation", "Cyclonic Rift"], ["Thriving Moor", "Watery Grave"]]);
    expect(ahoy!.ins.map((r) => [r.card.card, r.partner])).toEqual([["Cyclonic Rift", "Evacuation"], ["Watery Grave", "Thriving Moor"]]);
    // Every card in comes from Pack A: said once above the list. The outs go to different piles.
    expect(ahoy!.insFrom).toBe("Pack A");
    expect(ahoy!.outsTo).toBeNull();
    expect(sheet.sources.map((s) => [s.from, s.copies, s.allTo, s.rows.map((r) => r.card.card)])).toEqual([
      ["Proxy Playables", 1, null, ["Grim Tutor"]],
      ["Playables", 3, "Atraxa Superfriends spares", ["Ash Barrens", "Commander's Sphere"]],
    ]);
  });

  it("files a swap with no section under the deck both its cards name, and says each row's deck when they don't agree", () => {
    const swap = (id: string, deckOut: string, deckIn: string): Step =>
      step(id, Number(id), "", [
        { role: "out", card: `Out ${id}`, from: deckOut, to: "Playables" },
        { role: "in", card: `In ${id}`, from: "Pack A", to: deckIn },
      ]);
    const sheet = sheetOf([swap("1", "Ahoy Mateys", "Ahoy Mateys"), swap("2", "Blight Curse", "blight curse"), swap("3", "Elves", "Goblins")], markOf);
    expect(sheet.swaps.map((s) => [s.title, s.outs.length])).toEqual([["Ahoy Mateys", 1], ["Blight Curse", 1], ["", 1]]);
    const html = renderToStaticMarkup(<PrintSheet list={{ id: "c", title: "T", intro: "", source: "app", work: null, created_at: "2026-12-04T00:00:00Z", updated_at: "2026-12-04T00:00:00Z", archived_at: null, steps: [] }} steps={[swap("3", "Elves", "Goblins")]} total={1} scope={null} markOf={markOf} pictures={false} printedAt={new Date()} />);
    expect(html).toContain("Out of Elves");
    expect(html).toContain("Into Goblins");
    // A general heading ("Proxy swaps") isn't the deck: the rows still say it. Under the deck's own heading they don't.
    const general = { ...swap("4", "Elves", "Elves"), section: "Proxy swaps" };
    const named = { ...swap("5", "Elves", "Elves"), section: "Elves" };
    const paper = (s: Step) => renderToStaticMarkup(<PrintSheet list={{ id: "c", title: "T", intro: "", source: "app", work: null, created_at: "2026-12-04T00:00:00Z", updated_at: "2026-12-04T00:00:00Z", archived_at: null, steps: [] }} steps={[s]} total={1} scope={null} markOf={markOf} pictures={false} printedAt={new Date()} />);
    expect(paper(general)).toContain("Out of Elves");
    expect(paper(general)).toContain("Into Elves");
    expect(paper(named)).not.toContain("Out of Elves");
    expect(paper(named)).not.toContain("Into Elves");
  });

  it("labels a card as printed with its printing", () => {
    expect(paperLabel({ role: "move", card: "Drivnod, Carnage Dominus", printed: "Intendant Kira Nerys", set: "sds", number: "10", finish: "foil" })).toBe("Intendant Kira Nerys (Drivnod, Carnage Dominus), SDS #10, foil");
    expect(paperLabel({ role: "move", card: "Commander's Sphere", qty: 2 })).toBe("Commander's Sphere, 2 copies");
    expect(paperLabel({ role: "move", card: "Canopy Vista", set: "MSC", number: "227", finish: "foil", frame: "surge foil", proxy: false })).toBe("Canopy Vista, MSC #227, surge foil, real");
    expect(paperLabel({ role: "move", card: "Pongify", set: "SOA", number: "20", finish: "foil", frame: "borderless, showcase" })).toBe("Pongify, SOA #20, foil, borderless, showcase");
  });

  it("quotes the footer safely for CSS", () => {
    expect(cssString('Pat\'s "big" sort\\ \nnext')).toBe('"Pat\'s \\"big\\" sort\\\\  next"');
  });

  it("prints the marks so far, the reasons, the colors and a footer on every page", () => {
    const list = { id: "c1", title: "Proxy swaps", intro: "Every proxy is in Yama.\n\nTell me when a deck is done.", source: "assistant", work: "docs/collection/proxy-swaps.md", created_at: "2026-12-04T12:00:00Z", updated_at: "2026-12-04T12:00:00Z", archived_at: null, version: 3, steps } as Checklist & { version: number };
    const html = renderToStaticMarkup(<PrintSheet list={list} steps={steps} total={9} scope="the ones still to do" markOf={markOf} pictures printedAt={new Date("2026-12-04T18:30:00Z")} />);
    expect(html).toContain("Piles to set out");
    expect(html).toContain("1. Take out, A–Z (2 cards)");
    expect(html).toContain("2. Put in, A–Z (2 cards)<span> All come from Pack A.</span>");
    expect(html).toContain("From Playables, A–Z (3 copies)<span> All go to Atraxa Superfriends spares.</span>");
    expect(html).toContain("Replaced by Cyclonic Rift");
    expect(html).toContain("Replaces Thriving Moor");
    expect(html).toContain("Cyclonic Rift, RTR #35, proxy");
    expect(html).toContain("Land (B/U)");
    expect(html).toContain("One-sided at seven mana");
    expect(html).toContain("Your note: Not in Playables");
    expect(html).toContain("Tell me when a deck is done.");
    expect(html).toContain("5 steps of 9, the ones still to do.");
    // The tick boxes carry the marks so far.
    expect(html).toContain('<span class="cl-b-box cl-b-marked">✓</span>');
    expect(html).toContain('<span class="cl-b-box cl-b-marked">missing</span>');
    expect(html).toContain('src="https://cards.scryfall.io/small/rift.jpg"');
    expect(html).toMatch(/@bottom-left \{ content: "Proxy swaps, v3, 2026-12-0[45]";/);
    expect(html).toContain('content: "Page " counter(page) " of " counter(pages)');
  });
});
