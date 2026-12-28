import { describe, expect, it } from "vitest";
import type { Container } from "../api";
import { VERDICT_SHOWN_MS } from "../decks/deckCheck";
import { addCard, addQty, checkBox, fixOps, keepsVerdict, loadBoxCheck, missingPlaces, moveOps, newBoxCheck, scannedPrintedAs, setPrinting, storeBoxCheck, verdictFor, type BoxCheckDraft, type Row, type ScannedPrinting } from "./boxCheck";

const box = (id: string, name: string, parent: string | null, kind = "box"): Container => ({ id, name, kind, copies: 0, parent_id: parent });
const containers = [box("big", "Big box", null), box("bb", "Bulk Basic", "big"), box("red", "Bulk Red", null), box("deck", "Rohan", null, "deck")];

let n = 0;
const row = (name: string, qty: number, container_id: string | null, extra: Partial<Row> = {}): Row => ({
  id: `r${++n}`,
  name,
  qty,
  container_id,
  container_kind: containers.find((c) => c.id === container_id)?.kind ?? null,
  proxy: false,
  scryfall_id: `s-${name}`,
  set_code: "tst",
  collector_number: "1",
  finish: "nonfoil",
  lang: "en",
  ...extra,
});

const scan = (...names: string[]) => names.reduce((d, name, i) => addCard(d, name, { at: i + 1, key: `k${i}` }), newBoxCheck("big")).cards;

describe("a copy printed under another name", () => {
  const kira = { name: "Drivnod, Carnage Dominus", printed_name: "Intendant Kira Nerys", scryfall_id: "driv-sld", set_code: "sld", collector_number: "1900" };
  const driv = { name: "Drivnod, Carnage Dominus", scryfall_id: "driv-one", set_code: "one", collector_number: "91" };

  it("is called what the card says in a swap", () => {
    const cards = addCard(newBoxCheck("big"), "Drivnod, Carnage Dominus", { at: 1, key: "k", printing: { scryfall_id: "driv-sld", set: "sld", number: "1900" } }).cards;
    const r = checkBox("big", true, cards, [row(driv.name, 1, "big", driv), row(kira.name, 1, "red", kira)], containers);
    expect(verdictFor(r.lines[0]).detail).toBe("It's SLD #1900; Yama has ONE #91 here and Intendant Kira Nerys SLD #1900 in Bulk Red.");
  });

  it("is named beside its own place among the copies not seen", () => {
    const placeOf = (r: Row) => containers.find((c) => c.id === r.container_id)!.name;
    const missing = (...rows: Row[]) => missingPlaces(checkBox("big", true, [], rows, containers).lines[0]!, placeOf);
    expect(missing(row(kira.name, 1, "big", { ...kira, finish: "foil" }))).toBe("printed as Intendant Kira Nerys SLD #1900 foil in Big box");
    expect(missing(row(kira.name, 1, "bb", kira), row(driv.name, 2, "big", driv))).toBe("Big box, 1 printed as Intendant Kira Nerys SLD #1900 in Bulk Basic");
    // Two rows of the same printing in one place (say, in different condition) are one count.
    expect(missing(row(kira.name, 1, "big", kira), row(kira.name, 1, "big", kira))).toBe("printed as Intendant Kira Nerys SLD #1900 in Big box");
    expect(missing(row(kira.name, 1, "bb", kira), row(kira.name, 1, "bb", kira), row(driv.name, 3, "big", driv))).toBe("Big box, 2 printed as Intendant Kira Nerys SLD #1900 in Bulk Basic");
    expect(missing(row(driv.name, 2, "big", driv), row(driv.name, 1, "big", { ...driv, printed_name: driv.name }))).toBe("Big box");
  });

  it("is known for a scanned card once Yama has a copy of that printing", () => {
    const scanned = { printing: { scryfall_id: "driv-sld", set: "sld", number: "1900" } };
    expect(scannedPrintedAs(scanned, [row(driv.name, 1, "big", driv), row(kira.name, 1, "red", kira)])).toBe("Intendant Kira Nerys");
    expect(scannedPrintedAs(scanned, [row(driv.name, 1, "big", driv)])).toBeNull();
    expect(scannedPrintedAs({}, [row(kira.name, 1, "red", kira)])).toBeNull();
  });
});

describe("scanning a box", () => {
  const rows = [
    row("Sol Ring", 1, "big"),
    row("Plains", 3, "bb"),
    row("Lightning Bolt", 2, "red"),
    row("Lightning Bolt", 1, "deck"),
    row("Lightning Bolt", 1, null),
    row("Counterspell", 1, "big"),
  ];

  it("sorts each card into here, elsewhere, not owned and not seen", () => {
    const r = checkBox("big", true, scan("Sol Ring", "Plains", "Plains", "Lightning Bolt", "Lightning Bolt", "Black Lotus"), rows, containers);
    const line = (name: string) => r.lines.find((l) => l.name === name)!;
    expect(line("Sol Ring")).toMatchObject({ ok: 1, missing: 0, unknown: 0, elsewhere: [] });
    expect(line("Plains")).toMatchObject({ ok: 2, here: 3, missing: 1 });
    expect(line("Plains").missingRows.map((m) => m.take)).toEqual([1]);
    expect(line("Counterspell")).toMatchObject({ scanned: 0, missing: 1 });
    expect(line("Black Lotus")).toMatchObject({ unknown: 1, here: 0 });
    // Two Bolts: the loose copy first, then a box's; the deck box's copy stays put.
    expect(line("Lightning Bolt").elsewhere.map((s) => [s.from, s.take])).toEqual([["Loose (not filed)", 1], ["Bulk Red", 1]]);
    expect(r.tally).toEqual({ scanned: 6, ok: 3, wrong: 0, elsewhere: 2, unknown: 1, missing: 2, filed: 5 });
  });

  it("counts sections as inside only when asked", () => {
    const off = checkBox("big", false, scan("Plains"), rows, containers);
    const plains = off.lines.find((l) => l.name === "Plains")!;
    expect(plains).toMatchObject({ ok: 0, here: 0 });
    expect(plains.elsewhere[0]!.from).toBe("Big box › Bulk Basic");
  });

  it("takes real copies before proxies, and a deck box's last", () => {
    const r = checkBox("big", true, scan("Arcane Signet", "Arcane Signet", "Arcane Signet"), [
      row("Arcane Signet", 1, null, { proxy: true }),
      row("Arcane Signet", 1, "deck"),
      row("Arcane Signet", 1, "red"),
    ], containers);
    expect(r.lines[0]!.elsewhere.map((s) => s.from)).toEqual(["Bulk Red", "Rohan", "Loose (not filed)"]);
  });

  it("says more than Yama has when the scan finds extra copies", () => {
    const r = checkBox("big", true, scan("Sol Ring", "Sol Ring"), [row("Sol Ring", 1, "big")], containers);
    expect(r.lines[0]).toMatchObject({ ok: 1, unknown: 1 });
    expect(verdictFor(r.lines[0]).title).toBe("More than Yama has");
    expect(verdictFor(checkBox("big", true, scan("Sol Ring"), [row("Sol Ring", 1, "red")], containers).lines[0]).kind).toBe("elsewhere");
    expect(verdictFor(checkBox("big", true, scan("Sol Ring"), [], containers).lines[0]).title).toBe("Not in your collection");
  });

  it("matches a double-faced card by its front face", () => {
    const r = checkBox("big", true, scan("Brazen Borrower"), [row("Brazen Borrower // Petty Theft", 1, "big")], containers);
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toMatchObject({ ok: 1, missing: 0 });
  });

  it("moves split off only the copies needed", () => {
    const r = row("Lightning Bolt", 4, "red");
    const ops = moveOps([{ row: r, take: 2 }], "big", (a) => `id:${a}`);
    expect(ops).toEqual([{ op_id: `id:move:${r.id}:2:big`, kind: "update", item_id: r.id, container_id: "big", split: 2 }]);
  });
});

// Bryan, 5 Dec 2026: "It's inevitable that the wrong printing is going to get put in the wrong box."
describe("scanning a box with its printings read", () => {
  const p = (id: string, set: string, number: string, finishes?: string[]): ScannedPrinting => ({ scryfall_id: id, set, number, ...(finishes ? { finishes } : {}) });
  const C21 = p("sol-c21", "c21", "263");
  const CMM = p("sol-cmm", "cmm", "410", ["nonfoil", "foil"]);
  const ETCHED = p("sol-etch", "cmm", "650", ["etched"]);
  const sol = (qty: number, container: string | null, printing: ScannedPrinting, extra: Partial<Row> = {}) =>
    row("Sol Ring", qty, container, { scryfall_id: printing.scryfall_id, set_code: printing.set, collector_number: printing.number, ...extra });
  const read = (...ps: (ScannedPrinting | null)[]) =>
    ps.reduce((d, pr, i) => addCard(d, "Sol Ring", { at: i + 1, key: `k${i}`, ...(pr ? { printing: pr } : {}) }), newBoxCheck("big")).cards;

  it("matches the printing filed here first", () => {
    const r = checkBox("big", true, read(CMM), [sol(1, "big", C21), sol(1, "big", CMM)], containers);
    expect(r.lines[0]).toMatchObject({ ok: 1, wrong: [], missing: 1 });
    expect(r.lines[0]!.missingRows[0]!.row.scryfall_id).toBe("sol-c21");
  });

  it("calls a copy filed here as another printing wrong, and changes its printing when Yama has no other", () => {
    const here = sol(1, "big", C21);
    const r = checkBox("big", true, read(CMM), [here], containers);
    expect(r.lines[0]).toMatchObject({ ok: 0, missing: 0, unknown: 0, elsewhere: [] });
    expect(r.lines[0]!.wrong).toEqual([{ scanned: CMM, row: here }]);
    expect(r.tally).toMatchObject({ wrong: 1, ok: 0, missing: 0 });
    expect(verdictFor(r.lines[0])).toMatchObject({ kind: "wrong", detail: "It's CMM #410; Yama has it here as C21 #263.", todo: "Fix it below." });
    expect(fixOps(r.lines[0]!.wrong, (a) => `id:${a}`)).toEqual([
      { op_id: `id:reprint:${here.id}:sol-cmm::1`, kind: "update", item_id: here.id, scryfall_id: "sol-cmm", split: 1 },
    ]);
  });

  it("says of each copy what it is, not what another copy of the name is", () => {
    // Yama has both filed here as C21. The CMM one is scanned first, then the C21 one.
    const line = checkBox("big", true, read(CMM, C21), [sol(1, "big", C21), sol(1, "big", C21), sol(1, "red", CMM)], containers).lines[0];
    expect(verdictFor(line, "k0")).toMatchObject({ kind: "wrong" });
    expect(verdictFor(line, "k1")).toMatchObject({ kind: "ok" });
    const more = checkBox("big", true, read(CMM, C21, C21), [sol(1, "big", C21), sol(1, "red", CMM)], containers).lines[0];
    expect(verdictFor(more, "k0")).toMatchObject({ kind: "elsewhere", detail: "Yama has it in Bulk Red.", todo: "Move it here below." });
    expect(verdictFor(more, "k1")).toMatchObject({ kind: "ok" });
    expect(verdictFor(more, "k2")).toMatchObject({ kind: "unknown", title: "More than Yama has" });
    // Without a copy: the most that's wrong with any of them.
    expect(verdictFor(more).kind).toBe("unknown");
  });

  it("swaps two copies filed in each other's places", () => {
    // Yama: C21 in the big box, CMM in Bulk Red. In the box: the CMM copy.
    const here = sol(1, "big", C21);
    const there = sol(1, "red", CMM);
    const r = checkBox("big", true, read(CMM), [here, there], containers);
    const w = r.lines[0]!.wrong[0]!;
    expect(w.swap).toMatchObject({ row: there, from: "Bulk Red" });
    expect(r.lines[0]!.elsewhere).toEqual([]);
    expect(verdictFor(r.lines[0])).toMatchObject({ detail: "It's CMM #410; Yama has C21 #263 here and CMM #410 in Bulk Red.", todo: "Swap them below." });
    const ops = fixOps([w], (a) => a);
    expect(ops).toEqual([
      { op_id: `swap-in:${here.id}:sol-cmm:${there.id}:1`, kind: "update", item_id: there.id, container_id: "big", split: 1 },
      { op_id: `swap-out:${here.id}:sol-cmm:${there.id}:1`, kind: "update", item_id: here.id, container_id: "red", split: 1 },
    ]);
  });

  it("swaps into the section the wrong copy was filed in, and out to loose", () => {
    const here = sol(1, "bb", C21);
    const loose = sol(1, null, CMM);
    const [inOp, outOp] = fixOps(checkBox("big", true, read(CMM), [here, loose], containers).lines[0]!.wrong, (a) => a);
    expect(inOp).toMatchObject({ item_id: loose.id, container_id: "bb" });
    expect(outOp).toMatchObject({ item_id: here.id, container_id: null });
  });

  it("gives two fixes of one row their own op ids, and keeps a finish the new printing comes in", () => {
    const here = sol(2, "big", C21, { finish: "foil" });
    const r = checkBox("big", true, read(ETCHED, ETCHED), [here], containers);
    const ops = fixOps(r.lines[0]!.wrong, (a) => a);
    expect(ops.map((o) => o.op_id)).toEqual([`reprint:${here.id}:sol-etch::1`, `reprint:${here.id}:sol-etch::2`]);
    expect(ops[0]).toMatchObject({ scryfall_id: "sol-etch", finish: "etched", split: 1 });
    // A foil copy changed to a printing that comes in foil keeps its finish.
    expect(fixOps(checkBox("big", true, read(CMM), [sol(1, "big", C21, { finish: "foil" })], containers).lines[0]!.wrong, (a) => a)[0]).not.toHaveProperty("finish");
  });

  it("files a copy in the language of the printing it changes to, here or moved in", () => {
    const JA: ScannedPrinting = { ...CMM, lang: "ja" };
    const here = checkBox("big", true, read(JA), [sol(1, "big", C21)], containers).lines[0]!;
    expect(fixOps(here.wrong, (a) => a)[0]).toMatchObject({ scryfall_id: "sol-cmm", lang: "ja" });
    const away = checkBox("big", true, read(JA), [sol(1, null, C21)], containers).lines[0]!;
    expect(moveOps(away.elsewhere, "big", (a) => a)[0]).toMatchObject({ scryfall_id: "sol-cmm", lang: "ja" });
    // An English printing leaves a copy marked Japanese as it is.
    const en = checkBox("big", true, read({ ...CMM, lang: "en" }), [sol(1, "big", C21, { lang: "ja" })], containers).lines[0]!;
    expect(fixOps(en.wrong, (a) => a)[0]).not.toHaveProperty("lang");
  });

  it("counts a card whose printing wasn't read by name, never as wrong", () => {
    const r = checkBox("big", true, read(null), [sol(1, "big", C21)], containers);
    expect(r.lines[0]).toMatchObject({ ok: 1, wrong: [], missing: 0 });
  });

  it("brings the scanned printing from elsewhere before another printing, and files another as the one read", () => {
    const exact = sol(1, "deck", CMM);
    const other = sol(1, null, C21);
    // The loose copy comes first by name, but the deck box's is the printing read.
    expect(checkBox("big", true, read(CMM), [exact, other], containers).lines[0]!.elsewhere).toEqual([{ row: exact, take: 1, from: "Rohan" }]);
    const moved = checkBox("big", true, read(CMM), [other], containers).lines[0]!;
    expect(moved.elsewhere).toEqual([{ row: other, take: 1, from: "Loose (not filed)", as: CMM }]);
    expect(moveOps(moved.elsewhere, "big", (a) => a)).toEqual([
      { op_id: `move:${other.id}:1:big:as:sol-cmm`, kind: "update", item_id: other.id, container_id: "big", split: 1, scryfall_id: "sol-cmm" },
    ]);
  });

  it("offers the printing read for a card Yama hasn't got, adding as many as were read as it", () => {
    const line = checkBox("big", true, read(CMM, CMM, C21, null), [], containers).lines[0]!;
    expect(line).toMatchObject({ unknown: 4, unknownPrintings: [{ printing: CMM, n: 2 }, { printing: C21, n: 1 }] });
    expect(addQty(line, "sol-cmm")).toBe(2);
    expect(addQty(line, "sol-c21")).toBe(1);
    // Another printing: the copy whose printing wasn't read.
    expect(addQty(line, "sol-other")).toBe(1);
    // Every copy read as another: the person's pick stands for them all.
    expect(addQty(checkBox("big", true, read(CMM, CMM), [], containers).lines[0]!, "sol-other")).toBe(2);
  });

  it("takes the copy another card is exactly before refiling one", () => {
    // Two cards, neither here: the loose CMM copy is the second card's exactly.
    const cmm = sol(1, null, CMM);
    const other = sol(1, "red", ETCHED);
    const line = checkBox("big", true, read(C21, CMM), [cmm, other], containers).lines[0]!;
    expect(line.elsewhere).toEqual([
      { row: cmm, take: 1, from: "Loose (not filed)" },
      { row: other, take: 1, from: "Bulk Red", as: C21 },
    ]);
  });

  it("keeps a copy of the printing read for the card beyond what's here before offering it as a swap", () => {
    // Two CMM scanned; Yama has a C21 here and a CMM in Bulk Red. The CMM comes here, and the C21
    // here changes printing: two copies, both CMM, nothing left behind in Bulk Red.
    const here = sol(1, "big", C21);
    const there = sol(1, "red", CMM);
    const line = checkBox("big", true, read(CMM, CMM), [here, there], containers).lines[0]!;
    expect(line.wrong).toEqual([{ scanned: CMM, row: here }]);
    expect(line.elsewhere).toEqual([{ row: there, take: 1, from: "Bulk Red" }]);
    expect(line.unknown).toBe(0);
  });

  it("never swaps a proxy's record with a real copy's", () => {
    const here = sol(1, "big", C21);
    const proxy = sol(1, "red", CMM, { proxy: true });
    const w = checkBox("big", true, read(CMM), [here, proxy], containers).lines[0]!.wrong;
    expect(w).toEqual([{ scanned: CMM, row: here }]);
    // A real copy here is paired before a proxy.
    const realHere = sol(1, "big", ETCHED);
    expect(checkBox("big", true, read(CMM), [sol(1, "big", C21, { proxy: true }), realHere], containers).lines[0]!.wrong[0]!.row).toBe(realHere);
  });

  it("leaves the largest rows whole for Mark missing", () => {
    const big = sol(3, "big", C21);
    const small = sol(1, "big", C21);
    const line = checkBox("big", true, read(null), [big, small], containers).lines[0]!;
    expect(line.missingRows).toEqual([{ row: big, take: 3 }]);
  });

  it("forgets a printing picked wrong", () => {
    const d = addCard(newBoxCheck("big"), "Sol Ring", { key: "a", printing: CMM });
    expect(setPrinting(d, "a", C21).cards[0]!.printing).toEqual(C21);
    expect(setPrinting(d, "a", null).cards[0]).not.toHaveProperty("printing");
  });
});

describe("the last card's verdict over the camera", () => {
  it("clears by itself for a card filed here, and stays for one to put right until the next card's takes its place", () => {
    const soon = { another: false, now: 1_000 + VERDICT_SHOWN_MS - 1 };
    const later = { another: false, now: 1_000 + VERDICT_SHOWN_MS };
    expect(keepsVerdict("ok", 1_000, soon)).toBe(true);
    expect(keepsVerdict("ok", 1_000, later)).toBe(false);
    // The scanner is on another card already.
    expect(keepsVerdict("ok", 1_000, { ...soon, another: true })).toBe(false);
    for (const kind of ["wrong", "elsewhere", "unknown"] as const) expect(keepsVerdict(kind, 1_000, { another: true, now: 600_000 })).toBe(true);
  });
});

describe("the check kept on this device", () => {
  it("round-trips and drops an empty one", () => {
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
    const d: BoxCheckDraft = { ...newBoxCheck("big"), sections: false };
    storeBoxCheck(d, storage);
    expect(loadBoxCheck("big", storage)).toMatchObject({ deckId: "big", sections: false });
    expect(loadBoxCheck("other", storage)).toBeNull();
    storeBoxCheck(newBoxCheck("big"), storage);
    expect(loadBoxCheck("big", storage)).toBeNull();
  });
});
