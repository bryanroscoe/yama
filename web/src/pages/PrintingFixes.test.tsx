import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ScanCandidate } from "../scanner";
import { addCard } from "../decks/deckScan";
import { checkBox, newBoxCheck, type Row, type ScannedPrinting } from "./boxCheck";
import { scannedPrinting, WrongPrintings } from "./PrintingFixes";
import type { Container } from "../api";

const containers: Container[] = [
  { id: "big", kind: "box", name: "Big box", copies: 0, parent_id: null },
  { id: "red", kind: "box", name: "Bulk Red", copies: 0, parent_id: null },
];
const C21: ScannedPrinting = { scryfall_id: "sol-c21", set: "c21", number: "263" };
const CMM: ScannedPrinting = { scryfall_id: "sol-cmm", set: "cmm", number: "410" };
const sol = (id: string, container: string, p: ScannedPrinting): Row => ({
  id, name: "Sol Ring", qty: 1, container_id: container, container_kind: "box", proxy: false, scryfall_id: p.scryfall_id, set_code: p.set, collector_number: p.number, finish: "nonfoil", lang: "en",
});

describe("the printing a scan read", () => {
  const card = (extra: Partial<ScanCandidate>): ScanCandidate => ({ name: "Sol Ring", confidence: 1, method: "collector", ...extra });

  it("is the printing the scanner settled", () => {
    expect(scannedPrinting(card({ scryfall_id: "sol-cmm", set: "cmm", number: "410", finishes: ["nonfoil", "foil"], lang: "en" }))).toEqual({ ...CMM, finishes: ["nonfoil", "foil"], lang: "en" });
  });

  it("is nothing for a card named only, filed as the dearest of printings alike, or an inferred proxy printing", () => {
    expect(scannedPrinting(card({}))).toBeUndefined();
    expect(scannedPrinting(card({ scryfall_id: "sol-cmm", set: "cmm", number: "410", byPrice: true }))).toBeUndefined();
    expect(scannedPrinting(card({ scryfall_id: "sol-cmm", set: "cmm", number: "410", inferredPrinting: true }))).toBeUndefined();
  });
});

describe("the wrong printings list", () => {
  const lines = (rows: Row[], ...ps: ScannedPrinting[]) =>
    checkBox("big", true, ps.reduce((d, p, i) => addCard(d, "Sol Ring", { at: i + 1, key: `k${i}`, printing: p }), newBoxCheck("big")).cards, rows, containers).lines;

  it("shows nothing when every printing is right", () => {
    expect(renderToStaticMarkup(<WrongPrintings lines={lines([sol("a", "big", CMM)], CMM)} busy={false} onFix={() => undefined} />)).toBe("");
  });

  it("names each copy with its fix, a swap where Yama has the other copy, and Fix all", () => {
    const html = renderToStaticMarkup(
      <WrongPrintings lines={lines([sol("a", "big", C21), sol("b", "big", C21), sol("c", "red", CMM)], CMM, CMM)} busy={false} onFix={() => undefined} />,
    );
    expect(html).toContain("Wrong printing in Yama: 2");
    expect(html).toContain("Fix all");
    expect(html).toContain("Sol Ring: the card is CMM #410; Yama has it here as C21 #263 and CMM #410 in Bulk Red.");
    expect(html).toContain("Swap with Bulk Red");
    expect(html).toContain("Just change it here");
    // The second copy: no other CMM copy filed elsewhere, so the copy here changes printing.
    expect(html).toContain("File as CMM #410");
  });

  it("says which copy to pull when the box has the same printing in foil or as a proxy", () => {
    const html = renderToStaticMarkup(
      <WrongPrintings lines={lines([{ ...sol("a", "big", C21), finish: "foil" }, { ...sol("c", "red", CMM), finish: "foil" }], CMM)} busy={false} onFix={() => undefined} />,
    );
    expect(html).toContain("Yama has it here as C21 #263 foil and CMM #410 foil in Bulk Red.");
    const proxy = renderToStaticMarkup(<WrongPrintings lines={lines([{ ...sol("a", "big", C21), proxy: true }], CMM)} busy={false} onFix={() => undefined} />);
    expect(proxy).toContain("Yama has it here as C21 #263 proxy.");
  });
});
