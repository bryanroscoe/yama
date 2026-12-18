import { describe, expect, it } from "vitest";
import { NameIndex } from "./fuzzy";
import { decide } from "./pipeline";
import { Evidence, expectedOf, finishMarks, hasTwin, lineFinish, lineSeen, looksLikeNumber, markOf, progressLine, proofOf, SETTLE, tokenMatch, tokens, unpadded, withoutSplitYears, withoutTotals } from "./evidence";

const p = (id: string, set: string, number: string, over: { rarity?: string; lang?: string; released_at?: string } = {}) => ({
  scryfall_id: id,
  set_code: set,
  collector_number: number,
  rarity: over.rarity ?? "common",
  lang: over.lang ?? "en",
  released_at: over.released_at ?? "2023-06-01",
});
// Arcane Signet, as the hold-and-read loop sees it: one printing per Commander set, several sets.
const signets = [p("woc", "woc", "145"), p("cmm", "cmm", "390"), p("c21", "c21", "236"), p("ltc", "ltc", "277"), p("moc", "moc", "322")];
const verdict = (printings: ReturnType<typeof p>[], frames: string[][]) => {
  const e = new Evidence(printings);
  for (const f of frames) e.add(f);
  return e.verdict();
};

describe("collector-line evidence", () => {
  it("scores lookalikes as near misses, not misses", () => {
    expect(tokenMatch("WOC", "WOC")).toBe(1);
    expect(tokenMatch("W0C", "WOC")).toBe(0.7);
    expect(tokenMatch("0145", "145", true)).toBe(1);
    expect(tokenMatch("O14S", "145", true)).toBe(0.7);
    expect(tokenMatch("I48", "145", true)).toBe(0.3);
    expect(tokenMatch("390", "145", true)).toBe(0);
  });

  it("settles on one clean read of set code and number, as a proving read did", () => {
    expect(verdict(signets, [["C 0145", "WOC • EN DAN SCOTT"]])).toMatchObject({ kind: "settled", id: "woc" });
  });

  it("settles through lookalikes once they add up", () => {
    expect(verdict(signets, [["C 0I4S\nW0C * EN"]]).kind).toBe("unsure");
    expect(verdict(signets, [["C 0I4S\nW0C * EN"], ["C 0I45\nWOC • EN"]])).toMatchObject({ kind: "settled", id: "woc" });
  });

  it("reads a printed number's leading zeros read as O (or D, Q) as the zeros they are, never a lookalike like O14S", () => {
    // Diagnostics of 22 and 23 Nov 2026: "M O005 FFX / FIC*EN" for FIC 5, "O122" for FRA 122.
    expect(tokenMatch(unpadded("O005"), "5", true)).toBe(1);
    expect(tokenMatch(unpadded("OO05"), "5", true)).toBe(1);
    expect(tokenMatch(unpadded("D0122"), "122", true)).toBe(1);
    expect(unpadded("O14S")).toBe("O14S");
    expect(unpadded("O45")).toBe("O45");
    expect(unpadded("ODQ")).toBe("ODQ");
    // "©2023" read glued as "O2023" is still a year, never a number by itself.
    const sld = [p("sld2023", "sld", "2023", { released_at: "2024-01-01" }), p("sld99", "sld", "99", { released_at: "2024-01-01" })];
    expect(verdict(sld, Array(3).fill(["O2023 WIZARDS OF THE COAST"])).kind).toBe("unsure");
    // Tidus, Yuna's Guardian (fic 5, 187, 224): the one clean frame names fic 5.
    const tidus = [p("fic5", "fic", "5", { rarity: "mythic" }), p("fic187", "fic", "187", { rarity: "mythic" }), p("fic224", "fic", "224", { rarity: "mythic" })];
    expect(verdict(tidus, [["M O005 FFX\nFIC*EN"]])).toMatchObject({ kind: "settled", id: "fic5" });
    // The same read with the number as a lookalike is only a lead, as before.
    expect(verdict(tidus, [["M OOOS FFX\nFIC*EN"]]).kind).toBe("unsure");
  });

  it("isn't reset by a stray frame naming another printing", () => {
    const frames = [["0145 C", "WOC • EN"], ["0390 C", "CMM • EN"], ["0145 C", "WOC • EN"]];
    expect(verdict(signets, frames)).toMatchObject({ kind: "settled", id: "woc" });
  });

  it("adds a set code from one frame to a number from another", () => {
    const e = new Evidence(signets);
    e.add(["0145 C", ""]);
    const numberOnly = e.verdict();
    expect(numberOnly).toMatchObject({ kind: "unsure", leader: "woc", numberRead: "145", setRead: null });
    expect(progressLine(numberOnly, signets.length)).toBe("Read the number (145) once; reading it again to be sure");
    e.add(["", "WOC • EN"]);
    expect(e.verdict()).toMatchObject({ kind: "settled", id: "woc" });
  });

  it("never settles on one field alone, however often it's read", () => {
    // Three printings in one set: the set code is read every time, the number never.
    const sameSet = [p("a", "sld", "100"), p("b", "sld", "200"), p("c", "sld", "300")];
    const v = verdict(sameSet, Array(10).fill(["SLD • EN"]));
    expect(v).toMatchObject({ kind: "unsure", setRead: "SLD", numberRead: null });
    // And a number read again and again, with no set code, when another printing's number reads like it.
    const near = [p("a", "woc", "145"), p("b", "cmm", "146"), p("c", "c21", "45")];
    expect(verdict(near, Array(10).fill(["0145"])).kind).toBe("unsure");
  });

  // Bryan, 21 Nov 2026: "even though it sees the number, like the 286, if that's enough to know
  // for a particular card, we're good."
  it("settles on the number alone when no other printing's number reads like it, on two exact frames", () => {
    expect(verdict(signets, [["0145"]]).kind).toBe("unsure");
    expect(verdict(signets, [["0145"], ["0145 C"]])).toMatchObject({ kind: "settled", id: "woc", alone: true });
    // With the set code read too it's an ordinary settle.
    expect(verdict(signets, [["0145 C", "WOC • EN"]])).not.toHaveProperty("alone");
    // Lookalike-only reads of it don't count as exact.
    expect(verdict(signets, Array(4).fill(["O14S"])).kind).toBe("unsure");
    // A frame reading another printing's set code exactly leaves it to the set code.
    expect(verdict(signets, [["0145"], ["0145"], ["CMM • EN"]]).kind).toBe("unsure");
    // The List prints the same number, so it's never enough alone. (The original leads on its
    // rarity, so this isn't a tie holding it back.) With the set code read too, the twin guard holds.
    const withList = [p("orig", "mom", "286", { rarity: "mythic" }), p("list", "plst", "MOM-286", { rarity: "rare" }), p("other", "one", "12")];
    expect(verdict(withList, Array(8).fill(["0286 M"]))).toMatchObject({ kind: "unsure", leader: "orig" });
    expect(verdict(withList, Array(8).fill(["0286 M", "MOM • EN"]))).toMatchObject({ kind: "unsure", leader: "orig", twin: true });
    // Nor does a Mystery Booster card settle on a number its own line doesn't print.
    expect(verdict([p("mb1", "mb1", "1234"), p("dom", "dom", "45")], Array(4).fill(["1234 C"])).kind).toBe("unsure");
  });

  // Review of #180: what must never settle on the number alone.
  it("never takes power and toughness, a lookalike set code or a set read against it for the number alone", () => {
    const cards = [p("abc", "abc", "22"), p("xyz", "xyz", "301"), p("def", "def", "157")];
    // "2/2" read without its slash, on the right-hand cut.
    expect(tokens("2 2")).not.toContain("22");
    expect(verdict(cards, Array(4).fill(["XY2 • EN", "2 2"])).kind).toBe("unsure");
    // A bare "22" (glued P/T) isn't the printed form of number 22 ("0022").
    expect(verdict(cards, Array(4).fill(["22"])).kind).toBe("unsure");
    expect(verdict(cards, Array(2).fill(["0022"]))).toMatchObject({ kind: "settled", id: "abc", alone: true });
    // Another candidate's set code read through lookalikes.
    expect(verdict(cards, [["0022", "XY2 • EN"], ["0022"]]).kind).toBe("unsure");
    // A set code read where it's printed that's none of the candidates' (a set the lock left out).
    expect(verdict([p("abc", "abc", "145"), p("def", "def", "390")], Array(2).fill(["0145 C\nQRS • EN"])).kind).toBe("unsure");
    // The same set code glued to its language and the artist (Codex review of #180).
    expect(verdict([p("abc", "abc", "145"), p("def", "def", "390")], Array(2).fill(["0145 C\nQRSENJRYAN VALLE"])).kind).toBe("unsure");
    // Or split by a space before the language.
    expect(verdict([p("abc", "abc", "145"), p("def", "def", "390")], Array(2).fill(["0145 C\nQR S • EN"])).kind).toBe("unsure");
    expect(verdict([p("abc", "abc", "145"), p("def", "def", "390")], Array(2).fill(["0145 C\nAB C • EN"])).kind).toBe("settled");
    // The leader's own set code glued on doesn't count against it.
    expect(verdict([p("abc", "abc", "145"), p("def", "def", "390")], Array(2).fill(["0145 C\nABCENJRYAN VALLE"])).kind).toBe("settled");
    // Glued to any language code the scanner knows (SP, ZHS…), not only the common ones.
    expect(verdict([p("abc", "abc", "145"), p("def", "def", "390")], Array(2).fill(["0145 C\nQRSSPJRYAN VALLE"])).kind).toBe("unsure");
    // Under the set lock, a printing it left out with a number like the leader's holds it back,
    // whatever was or wasn't read of the set code.
    const e = new Evidence([p("abc", "abc", "145"), p("def", "def", "390")], [p("qrs", "qrs", "145")]);
    e.add(["0145 C"]);
    e.add(["0145 C"]);
    expect(e.verdict().kind).toBe("unsure");
    const clear = new Evidence([p("abc", "abc", "145"), p("def", "def", "390")], [p("qrs", "qrs", "77")]);
    clear.add(["0145 C"]);
    clear.add(["0145 C"]);
    expect(clear.verdict()).toMatchObject({ kind: "settled", id: "abc", alone: true });
  });

  it("reads through stray spaces, a glued rarity letter and the brush mark", () => {
    const cards = [p("mom", "mom", "286", { rarity: "mythic" }), p("one", "one", "12", { rarity: "mythic" }), p("woe", "woe", "331", { rarity: "mythic" })];
    expect(tokens("02 86 M")).toContain("0286");
    expect(verdict(cards, [["0286M", "MOM•ENJRYAN VALLE"]])).toMatchObject({ kind: "settled", id: "mom" });
    // The set code lost to the brush mark ("MOMEEN"): the split number, read twice, is enough here.
    expect(verdict(cards, Array(2).fill(["02 86 M\nMOMEEN/RYAN VALLE"]))).toMatchObject({ kind: "settled", id: "mom", alone: true });
    // A glued letter that isn't the printing's rarity stays part of the number.
    expect(verdict([p("plain", "10e", "139"), p("star", "10e", "139s")], Array(2).fill(["139S", "10E • EN"]))).toMatchObject({ kind: "settled", id: "star" });
  });

  // Codex reviews of #180: set codes made up from split or glued runs never prove anything.
  it("never proves a set code from split or glued runs", () => {
    // "M 19 • EN" as rarity M and number 19: not set M19.
    expect(tokens("M 19 • EN")).not.toContain("M19");
    const nineteen = [p("m19", "m19", "19"), p("ori", "ori", "19"), p("c21", "c21", "300")];
    expect(verdict(nineteen, Array(6).fill(["M 19 • EN"])).kind).toBe("unsure");
    // A copyright year isn't a number alone (a Secret Lair #2023 needs its set code).
    const sld = [p("sld", "sld", "2023"), p("woc", "woc", "145")];
    expect(verdict(sld, Array(4).fill(["™ & © 2023 Wizards of the Coast"])).kind).toBe("unsure");
    expect(verdict(sld, [["2023 R", "SLD • EN"]])).toMatchObject({ kind: "settled", id: "sld" });
    // An artist's name first on a line isn't set DOM.
    expect(tokens("DOMENICO CAVA")).not.toContain("DOM");
    // (46 is one edit from 45, so the number alone can't settle it: only a made-up DOM could.)
    const dom = [p("dom", "dom", "45"), p("m21", "m21", "46")];
    expect(verdict(dom, Array(6).fill(["0045", "DOMENICO CAVA"])).kind).toBe("unsure");
  });

  it("needs only the number on frames before 2014, which print no set code (over two frames: a number alone is less evidence)", () => {
    const old = [p("m10", "m10", "172", { released_at: "2009-07-17" }), p("m11", "m11", "180", { released_at: "2010-07-16" }), p("10e", "10e", "218", { released_at: "2007-07-13" })];
    expect(verdict(old, [["™ & © 2009 Wizards of the Coast 172/249"]]).kind).toBe("unsure");
    expect(verdict(old, Array(2).fill(["™ & © 2009 Wizards of the Coast 172/249"]))).toMatchObject({ kind: "settled", id: "m10" });
  });

  it("holds back on a close race: the margin", () => {
    // Two printings read about equally (each frame names one): no winner.
    const v = verdict(signets, [["0145 C", "WOC • EN"], ["0390 C", "CMM • EN"]]);
    expect(v.kind).toBe("unsure");
    // Well ahead, it settles.
    expect(verdict(signets, [["0145 C", "WOC • EN"], ["0390 C", "CMM • EN"], ["0145 C", "WOC • EN"], ["0145 C", "WOC • EN"]]).kind).toBe("settled");
    expect(SETTLE.margin).toBeGreaterThan(0);
  });

  it("never takes set and number as proof against The List, which prints the original's", () => {
    const withList = [p("orig", "mom", "214"), p("list", "plst", "MOM-214"), p("other", "mom", "215")];
    expect(expectedOf(withList[1]!)).toMatchObject({ set: "MOM", number: "214", list: true });
    const v = verdict(withList, Array(5).fill(["0214 U", "MOM • EN"]));
    expect(v).toMatchObject({ kind: "unsure", twin: true });
    expect(progressLine(v, 3)).toContain("another printing shows the same");
  });

  it("doesn't let a dropped promo suffix prove the plain printing, but a read suffix proves the promo", () => {
    const promo = [p("plain", "10e", "139"), p("star", "10e", "139s"), p("other", "10e", "140")];
    expect(expectedOf(promo[1]!)).toMatchObject({ number: "139S", base: "139", suffix: true });
    // "139" read cleanly over and over: still the plain one or the promo with its S dropped.
    expect(verdict(promo, Array(6).fill(["139/383", "10E • EN"]))).toMatchObject({ kind: "unsure", twin: true });
    // The suffix itself read: the promo.
    expect(verdict(promo, [["139S", "10E • EN"], ["139S", "10E • EN"]])).toMatchObject({ kind: "settled", id: "star" });
  });

  it("counts number/total only with a plausible total, and never power and toughness", () => {
    expect(withoutTotals("281/297 R")).toBe("281 R");
    expect(withoutTotals("030/280 U")).toBe("030 U");
    expect(tokens("9/7")).toEqual([]);
    expect(tokens("13/13")).toEqual([]);
    expect(tokens("™ & © 2016 9/7")).toEqual(["2016"]);
  });

  // Bryan's foil Westvale Abbey // Ormendahl (SOI 281), 15 Nov 2026: "281/297 R" and "SOI • EN"
  // at the bottom left, the back face's "9/7" at the bottom right.
  const westvale = [
    p("soi", "soi", "281", { rarity: "rare", released_at: "2016-04-08" }),
    p("psoi", "psoi", "281s", { rarity: "rare", released_at: "2016-04-02" }),
    p("inr", "inr", "282", { rarity: "rare", released_at: "2025-01-24" }),
    p("sld9", "sld", "9", { rarity: "rare", released_at: "2022-01-01" }),
  ];
  const strip = ["281/297 R", "SOI • EN", "281/297 R\nSOI • EN", "9/7"];

  it("reads a set's prerelease promo as printing the set's own code, so it's a twin of the set's card", () => {
    expect(expectedOf(westvale[1]!)).toMatchObject({ set: "SOI", number: "281S", base: "281", suffix: true });
    // SOI 281 read cleanly, again and again: still the card or its promo with the s dropped.
    expect(verdict(westvale, Array(4).fill(strip))).toMatchObject({ kind: "unsure", leader: "soi", twin: true });
  });

  it("doesn't take a back face's 9/7 for collector number 9", () => {
    const e = new Evidence(westvale);
    e.add(["9/7"]);
    expect(e.verdict()).toMatchObject({ kind: "unsure", leader: null });
  });

  it("settles a two-faced card read from the bottom right as well as the left", () => {
    const noPromo = westvale.filter((x) => x.scryfall_id !== "psoi");
    expect(verdict(noPromo, [strip])).toMatchObject({ kind: "settled", id: "soi" });
    // Only the right-hand cut caught the line (a frame that puts it there).
    expect(verdict(noPromo, [["", "", "", "281/297 R SOI • EN"]])).toMatchObject({ kind: "settled", id: "soi" });
  });

  // Review of #138 (15 Nov 2026): three ways a wrong printing could have been filed by itself.
  it("never lets one token prove both fields (SLD read as SLD #510's number through lookalikes)", () => {
    expect(looksLikeNumber("SLD")).toBe(false);
    expect(looksLikeNumber("O14S")).toBe(true);
    expect(looksLikeNumber("281S")).toBe(true);
    const sld = [p("510", "sld", "510"), p("1212", "sld", "1212"), p("woe", "woe", "82")];
    const v = verdict(sld, Array(8).fill(["SLD • EN"]));
    expect(v).toMatchObject({ kind: "unsure", numberRead: null });
  });

  it("never settles on lookalike-only reads, however many", () => {
    const v = verdict(signets, Array(6).fill(["O14S", "W0C • EN"]));
    expect(v.kind).toBe("unsure");
    // It still leads and shows progress (the picker puts it first).
    expect(v).toMatchObject({ leader: "woc", setRead: "WOC", numberRead: "145" });
    // One field read exactly, the other through lookalikes: settles.
    expect(verdict(signets, [["O14S", "WOC • EN"], ["O14S", "WOC • EN"]])).toMatchObject({ kind: "settled", id: "woc" });
  });

  it("treats a set's promo set (pwoe 82p) as the twin of the set's card, so a dropped suffix proves nothing", () => {
    const woe = [p("woe82", "woe", "82"), p("pwoe82p", "pwoe", "82p"), p("woe83", "woe", "83")];
    expect(hasTwin(woe, "woe82")).toBe(true);
    expect(verdict(woe, Array(5).fill(["0082 U", "WOE • EN"]))).toMatchObject({ kind: "unsure", leader: "woe82", twin: true });
    expect(verdict(woe, Array(2).fill(["0082P U", "WOE • EN"]))).toMatchObject({ kind: "settled", id: "pwoe82p" });
    // A promo set the API names a parent for counts the same way.
    expect(expectedOf({ ...p("x", "pxyz", "5s"), parent_set_code: "abc" })).toMatchObject({ set: "ABC", base: "5" });
  });

  it("never settles while a Mystery Booster printing (which prints the original's line) is among the candidates", () => {
    const mb = [p("m19", "m19", "30"), p("mb1", "mb1", "1123"), p("dom", "dom", "10")];
    expect(expectedOf(mb[1]!).unknownLine).toBe(true);
    expect(verdict(mb, Array(4).fill(["030/280 U", "M19 • EN"]))).toMatchObject({ kind: "unsure", twin: true });
    // Its own code read exactly: it's the Mystery Booster card.
    expect(verdict(mb, Array(3).fill(["1123 C", "MB1 • EN"]))).toMatchObject({ kind: "settled", id: "mb1" });
  });

  // Re-review of #138: a card found by its text was "proven" from the reader's confidence alone.
  it("doesn't take a confident text read as proof of the printing unless its line would settle as evidence", async () => {
    const catalog = {
      hasSet: (c: string) => ["woc", "cmm", "c21", "ltc", "moc"].includes(c),
      lookup: async (set: string, number: string) => (set === "woc" && number === "145" ? { scryfall_id: "woc", name: "Arcane Signet", set: "woc", number: "145", lang: "en" } : null),
      names: () => ["Arcane Signet"],
    };
    const names = new NameIndex(["Arcane Signet"]);
    // The reproduction: a lookalike-only collector line under a clear title.
    const [best] = await decide("O14S\nW0C • EN", "Arcane Signet", { catalog, names });
    expect(best).toMatchObject({ set: "woc", number: "145" });
    expect(best!.confidence).toBeGreaterThanOrEqual(0.95);
    expect(proofOf(signets, "O14S\nW0C • EN").proven).toBeNull();
    // Read exactly: proof.
    expect(proofOf(signets, "0145 C\nWOC • EN").proven).toBe("woc");
    // And the twin guards hold here too.
    const withList = [p("orig", "mom", "214"), p("list", "plst", "MOM-214"), p("other", "mom", "215")];
    expect(proofOf(withList, "0214 U\nMOM • EN").proven).toBeNull();
    // What it read carries on as the first frame of hold and read.
    const { ev } = proofOf(signets, "O14S\nW0C • EN");
    ev.add(["0145 C", "WOC • EN"]);
    expect(ev.verdict()).toMatchObject({ kind: "settled", id: "woc" });
  });

  // Settling by look (look.ts, `lookSettles`) never goes against what the collector line read.
  describe("what points to another printing than the look's", () => {
    const pointsAway = (printings: ReturnType<typeof p>[], frames: string[][], id: string) => {
      const e = new Evidence(printings);
      for (const f of frames) e.add(f);
      return e.pointsAway(id);
    };
    it("nothing read points nowhere, and neither do lookalike-only reads", () => {
      expect(pointsAway(signets, [], "woc")).toBe(false);
      expect(pointsAway(signets, [[""]], "woc")).toBe(false);
      // CMM and 390 only through lookalikes ("C4M", "39O"): no exact read of another printing.
      expect(pointsAway(signets, [["39O C", "C4M • EN"]], "woc")).toBe(false);
    });
    it("another printing's set code or number read exactly points away", () => {
      expect(pointsAway(signets, [["CMM • EN"]], "woc")).toBe(true);
      expect(pointsAway(signets, [["0390 C"]], "woc")).toBe(true);
      // Even after a frame that read the look's own.
      expect(pointsAway(signets, [["0145 C", "WOC • EN"], ["CMM • EN"]], "woc")).toBe(true);
    });
    it("a read that agrees with the look's printing, or its own line's twin, doesn't", () => {
      expect(pointsAway(signets, [["0145 C", "WOC • EN"]], "woc")).toBe(false);
      expect(pointsAway(signets, [["WOC • EN"]], "woc")).toBe(false);
      // The List prints the original's line: reading MOM 214 points at neither against the other.
      const withList = [p("orig", "mom", "214"), p("list", "plst", "MOM-214"), p("other", "mom", "215")];
      expect(pointsAway(withList, [["0214 U", "MOM • EN"]], "list")).toBe(false);
      expect(pointsAway(withList, [["0214 U", "MOM • EN"]], "orig")).toBe(false);
      expect(pointsAway(withList, [["0214 U", "MOM • EN"]], "other")).toBe(true);
    });
    it("a number read without the look's printing's suffix points to the plain one", () => {
      const promo = [p("plain", "10e", "139"), p("star", "10e", "139s"), p("other", "10e", "140")];
      expect(pointsAway(promo, [["139/383", "10E • EN"]], "star")).toBe(true);
      expect(pointsAway(promo, [["139S", "10E • EN"]], "star")).toBe(false);
    });
    it("evidence settled on another printing points away, and evidence for other printings can't vouch for it", () => {
      expect(pointsAway(signets, [["C 0145", "WOC • EN DAN SCOTT"]], "cmm")).toBe(true);
      expect(pointsAway(signets, [["0145 C"]], "elsewhere")).toBe(true);
    });
  });
});

describe("reads pointing outside the candidates (Codex review of #195)", () => {
  it("says so when the set code of a printing left out is read exactly, or a printed set code is none of theirs", () => {
    // WOC and CMM are the candidates; the set lock (or the border) left C19 out.
    const left = new Evidence([p("woc", "woc", "145"), p("cmm", "cmm", "390")], [p("c19", "c19", "236")]);
    left.add(["0236 R\nC19 • EN"]);
    expect(left.pointsOutside()).toBe(true);
    // Nothing read yet, or the candidates' own set read: nothing outside.
    expect(new Evidence([p("woc", "woc", "145")], [p("c19", "c19", "236")]).pointsOutside()).toBe(false);
    const own = new Evidence([p("woc", "woc", "145"), p("cmm", "cmm", "390")], [p("c19", "c19", "236")]);
    own.add(["0145 R\nWOC • EN"]);
    expect(own.pointsOutside()).toBe(false);
    // Only the left-out printing's own number, read in its printed form on two frames (Codex review of #195).
    const number = new Evidence([p("woc", "woc", "145"), p("cmm", "cmm", "390")], [p("c19", "c19", "236")]);
    number.add(["0236 R"]);
    expect(number.pointsOutside()).toBe(false);
    number.add(["0236 R"]);
    expect(number.pointsOutside()).toBe(true);
    // A number a candidate has too says nothing about the one left out.
    const shared = new Evidence([p("woc", "woc", "236"), p("cmm", "cmm", "390")], [p("c19", "c19", "236")]);
    shared.add(["0236 R"]);
    shared.add(["0236 R"]);
    expect(shared.pointsOutside()).toBe(false);
    // A set code printed where it's printed, which no candidate is in.
    const other = new Evidence([p("woc", "woc", "145"), p("cmm", "cmm", "390")]);
    other.add(["0236 R\nZNR • EN"]);
    expect(other.pointsOutside()).toBe(true);
  });
});

// A frame's crops are read in turn; `frameDone` says when the rest would only read the same pixels
// again (pipeline.ts, `readCollectorLines`' `done`; Bryan, 25 Nov 2026).
describe("a frame's crops, enough", () => {
  it("is enough once the reads settle it on the number as printed and the set code", () => {
    const e = new Evidence(signets);
    expect(e.frameDone(["0145 C\nWOC • EN"])).toBe(true);
    expect(e.frameDone(["0145 C", "WOC • EN"])).toBe(true);
    // The number alone: another crop may still read the set code.
    expect(e.frameDone(["0145 C"])).toBe(false);
    // Lookalikes only, or nothing read.
    expect(e.frameDone(["O14S W0C"])).toBe(false);
    expect(e.frameDone(["", " "])).toBe(false);
  });

  it("isn't enough while the reads leave it unsure, number and set code read or not (re-check of #217)", () => {
    // Two printings of one set, numbers one apart: the read names one, but not yet by the margin.
    const near = [p("a", "woc", "145"), p("b", "woc", "146")];
    const trial = new Evidence(near);
    trial.add(["0145 WOC"]);
    expect(trial.verdict().kind).toBe("unsure");
    expect(new Evidence(near).frameDone(["0145 WOC"])).toBe(false);
    // Two frames read CMM's set code; the wide cut then misreads WOC #145: unsure, so the frame reads
    // on, and its tighter crop's CMM #390 settles it.
    const e = new Evidence(signets);
    e.add(["CMM • EN"]);
    e.add(["CMM • EN"]);
    expect(e.frameDone(["0145 C\nWOC • EN"])).toBe(false);
    e.add(["0145 C\nWOC • EN", "0390 C\nCMM • EN"]);
    expect(e.verdict()).toMatchObject({ kind: "settled", id: "cmm" });
  });

  it("isn't enough for a number-alone settle: a later crop of the frame could read a set code against it (review of #217)", () => {
    const e = new Evidence(signets);
    e.add(["0145"]);
    // The wide cut's "0145 C" would settle WOC #145 on its number alone (a second exact frame) ...
    const settles = new Evidence(signets);
    settles.add(["0145"]);
    settles.add(["0145 C"]);
    expect(settles.verdict()).toMatchObject({ kind: "settled", id: "woc", alone: true });
    // ... so the frame reads on, and a later crop's CMM leaves it unsettled.
    expect(e.frameDone(["0145 C"])).toBe(false);
    const whole = new Evidence(signets);
    whole.add(["0145"]);
    whole.add(["0145 C", "CMM • EN"]);
    expect(whole.verdict().kind).toBe("unsure");
  });

  it("isn't enough while a twin needs another crop to tell them apart", () => {
    const woe = [p("woe82", "woe", "82"), p("pwoe82p", "pwoe", "82p"), p("woe83", "woe", "83")];
    expect(new Evidence(woe).frameDone(["0082 U", "WOE • EN"])).toBe(false);
  });

  it("isn't enough for a printing from before 2015: it prints no set code, and older frames print the number at the right (re-check of #217)", () => {
    // Reaper of the Wilds: Duel Decks #63 (2014, its number at the right) beside Theros #201.
    const reaper = [p("ths", "ths", "201", { released_at: "2013-09-27" }), p("ddm", "ddm", "63", { released_at: "2014-02-21" })];
    // Its legal line's year split across two lines by OCR: "201" reads as Theros's number.
    const whole = ["ILLUS. KEV WALKER", "TM 201\n4 WIZARDS OF THE COAST", "TM & © 2014 WIZARDS OF THE COAST 63/80"];
    const e = new Evidence(reaper);
    e.add(whole);
    expect(e.frameDone(whole.slice(0, 2))).toBe(false);
    // Read whole, frame after frame, its right crop's 63 holds Theros back, as before.
    e.add(whole);
    expect(e.verdict().kind).toBe("unsure");
  });

  it("knows when every view of the line was turned away unread", () => {
    const e = new Evidence(signets);
    expect(e.onlyUnread).toBe(false);
    e.markUnread();
    expect(e.onlyUnread).toBe(true);
    // An empty read adds nothing: still only unread.
    e.add([""]);
    expect(e.onlyUnread).toBe(true);
    e.add(["0145 C"]);
    expect(e.onlyUnread).toBe(false);
  });

  it("wakes what waits for a read on the first frame that reads anything, never on a frame only tried (Codex review of #217)", async () => {
    const e = new Evidence(signets);
    e.markUnread();
    let woke = false;
    void e.whenRead().then(() => (woke = true));
    e.frameDone(["0145 C\nWOC • EN"]);
    e.add([""]);
    await Promise.resolve();
    expect(woke).toBe(false);
    e.add(["ILLUS. JOHN AVON"]);
    await Promise.resolve();
    expect(woke).toBe(true);
    // Once read, at once.
    await expect(e.whenRead()).resolves.toBeUndefined();
  });

  it("only tries the frame: the evidence is as it was", () => {
    const e = new Evidence(signets);
    e.add(["0145"]);
    expect(e.frameDone(["0145 C\nWOC • EN"])).toBe(true);
    expect(e.framesRead).toBe(1);
    expect(e.verdict().kind).toBe("unsure");
    e.add(["0145 C"]);
    expect(e.verdict()).toMatchObject({ kind: "settled", id: "woc" });
  });
});

// The legal line's year split by OCR is no collector number (re-check of #217: "© 201 2" was read
// as a reprint's #201 on an older card whose own number, 59/274, is at the right).
describe("a year split by OCR", () => {
  it("is taken out of the legal line only; a number split the same way elsewhere, or with its total, stays", () => {
    expect(withoutSplitYears("TM 201 2 WIZARDS OF THE COAST")).not.toMatch(/201/);
    expect(withoutSplitYears("TM 20 12 WIZARDS")).not.toMatch(/20|12/);
    expect(tokens("TM 201 2 WIZARDS OF THE COAST")).not.toContain("201");
    expect(tokens("02 86 MOM • EN")).toContain("0286");
    expect(tokens("C 0145\nWOC • EN")).toContain("0145");
    // Not on another line: a Secret Lair number split by OCR stays as read.
    expect(withoutSplitYears("19 92\nSLD • EN")).toBe("19 92\nSLD • EN");
    // A number with its total on the legal line (2003 to 2014 frames) stays whole (re-check of #217).
    expect(tokens("TM & © 2012 WIZARDS OF THE COAST 201/249 4")).toContain("201");
  });

  it("doesn't settle a reprint's #201 from an older card's legal line", () => {
    const pair = [p("reprint", "2x2", "201", { released_at: "2022-07-08" }), p("old", "m13", "59", { released_at: "2012-07-13" })];
    expect(verdict(pair, Array(3).fill(["ILLUS. CHRIS RAHN", "TM 201 2 WIZARDS OF THE COAST"])).kind).toBe("unsure");
    // Its own number, read at the right, settles it.
    expect(verdict(pair, Array(2).fill(["ILLUS. CHRIS RAHN", "TM 201 2 WIZARDS OF THE COAST 59/274"]))).toMatchObject({ kind: "settled", id: "old" });
  });
});

describe("numbers on the legal line of 2003 to 2014 frames (28 Nov 2026 scans)", () => {
  it("keeps a number whose total the crop cut short at the line's end", async () => {
    const { withoutTotals } = await import("./evidence");
    expect(withoutTotals("COAST LLC 172/22").trim()).toBe("COAST LLC 172");
    expect(withoutTotals("COAST LLC 172/22\nMORE").split("\n")[0]!.trim()).toBe("COAST LLC 172");
    // Power and toughness, and a cut total mid-line, are still dropped.
    expect(withoutTotals("9/7").trim()).toBe("");
    expect(withoutTotals("172/22 LLC").trim()).toBe("LLC");
  });

  it("reads a number glued to its total, the slash lost or misread, on the legal line only", async () => {
    const { gluedNumbers, tokens } = await import("./evidence");
    expect(gluedNumbers("INC 286306")).toContain("286");
    expect(gluedNumbers("COAST LLC 174H8O")).toEqual(["174"]);
    expect(gluedNumbers("COAST LLC 211B49")).toEqual(["211"]);
    expect(gluedNumbers("LLC 172224")).toContain("172");
    expect(gluedNumbers("COSLLC17222")).toContain("172");
    expect(gluedNumbers("WIZARDS LDG21924")).toContain("219");
    // Not off the legal line (a 2015 frame's zero-padded number), nor a full total smaller than the number.
    expect(gluedNumbers("0286306 R")).toEqual([]);
    expect(gluedNumbers("LLC 286106")).not.toContain("286");
    // Never the copyright year, with the sign read as 0 or a letter.
    expect(gluedNumbers("© 2012 WIZARDS")).toEqual([]);
    expect(gluedNumbers("TM 01995 WIZARDS OF THE COAST INC")).toEqual([]);
    expect(gluedNumbers("TM & 02012 WIZARDS")).toEqual([]);
    expect(gluedNumbers("C1995 WIZARDS OF THE COAST INC")).toEqual([]);
    expect(tokens("TM & © 2012 WIZARDS OF THE COAST LLC 172224")).toContain("172");
  });

  it("gives both readings of an ambiguous split, so neither settles a printing alone (review of this change)", async () => {
    const { gluedNumbers, Evidence } = await import("./evidence");
    // 12/350 with the slash lost reads as 12, or as 123 with its total cut short.
    expect(gluedNumbers("WIZARDS OF THE COAST INC 12350")).toEqual(expect.arrayContaining(["12", "123"]));
    expect(gluedNumbers("WIZARDS OF THE COAST INC 121350")).toEqual(expect.arrayContaining(["12", "121"]));
    // A one-digit number too (Codex review of #228).
    expect(gluedNumbers("WIZARDS OF THE COAST INC 1249")).toEqual(["1"]);
    expect(gluedNumbers("WIZARDS OF THE COAST INC 1H249")).toEqual(["1"]);
    const line = (id: string, set: string, number: string) => ({ scryfall_id: id, set_code: set, collector_number: number, lang: "en", rarity: "common", released_at: "2005-07-29" });
    const ev = new Evidence([line("a", "9ed", "12"), line("b", "mrd", "123"), line("c", "10e", "45")]);
    ev.add(["TM & © 2003 WIZARDS OF THE COAST, INC. 12350"]);
    ev.add(["TM & © 2003 WIZARDS OF THE COAST, INC. 12350"]);
    expect(ev.verdict().kind).not.toBe("settled");
  });

  it("settles a 2012 Craterhoof from its number glued to the total on two frames", async () => {
    const { Evidence } = await import("./evidence");
    const at = (id: string, set: string, number: string, released_at: string) => ({ scryfall_id: id, set_code: set, collector_number: number, lang: "en", rarity: "mythic", released_at });
    const ev = new Evidence([at("inr", "inr", "480", "2025-11-14"), at("cmm", "cmm", "280", "2023-08-04"), at("cmm2", "cmm", "556", "2023-08-04"), at("jmp", "jmp", "385", "2020-07-17"), at("mm3", "mm3", "122", "2017-03-17"), at("avr", "avr", "172", "2012-05-04")]);
    ev.add(["TM & © 2012 WIZARDS OF THE COAST LLC 172224"]);
    ev.add(["COSLLC17222"]);
    expect(ev.verdict()).toMatchObject({ kind: "settled", id: "avr" });
  });
});

// A zero-padded number read glued to the rarity letter before it (5 Dec 2026: a surge-foil land's
// "L 0nnn" read as "40nnn" and a rare's "R 0nnn" as "RO nnn" glued, so the number never counted and
// the card waited for a tap beside the regular printing sharing its art).
describe("a number glued to its rarity letter", () => {
  it("reads the padded number out of it", () => {
    expect(tokens("40391 DE202\nABC EJANE")).toContain("0391");
    expect(tokens("RO417\n2026 XYZ")).toContain("O417");
    expect(tokens("R0417")).toContain("0417");
    expect(tokens("R027 ABC • EN")).toContain("027");
  });
  it("leaves a number that is all digits, or not padded, alone", () => {
    expect(tokens("1027 ABC")).not.toContain("027");
    expect(tokens("C391")).not.toContain("391");
    expect(tokens("ABC12")).toEqual(["ABC12"]);
  });
  it("settles the surge-foil twin on those reads, against the regular printing of its art", () => {
    // That card's reads, in their shapes (set code, number and artist changed): two frames.
    const lands = [p("regular", "abc", "215"), p("surge", "abc", "391")];
    const frames = [
      ["40391 DE202\nABC EJANE DOEE", "C391\nABC EN JANE DOOE", "4039\nABC E JAE DOE"],
      ["40391\nABC *EN JANE DOEE 202", "40391\nABC *ENJANE DOEA", "ABC *ENJANE DOFA"],
    ];
    expect(verdict(lands, frames)).toMatchObject({ kind: "settled", id: "surge" });
    // The first frame alone settles it now.
    expect(verdict(lands, frames.slice(0, 1))).toMatchObject({ kind: "settled", id: "surge" });
  });
});

// The finish a modern collector line prints between its set code and language: a star on a foil, a
// dot on a regular card (5 Dec 2026; ML Kit reads them "*" and "•", or drops the dot).
describe("the finish mark", () => {
  it("votes star or dot from each read's first line with a set code and language", () => {
    expect(finishMarks(["R0408\n2026 XYZ\nABC *EN JANE DOE"], ["ABC"])).toEqual({ star: 1, dot: 0, bare: 0 });
    expect(finishMarks(["ABC * EN JANE DOE", "ABC *ENJANE DOE"], ["ABC"])).toEqual({ star: 2, dot: 0, bare: 0 });
    expect(finishMarks(["C 0022\nABC • EN JANE DOE"], ["ABC"])).toEqual({ star: 0, dot: 1, bare: 0 });
  });
  it("says nothing for a line read without its mark, nor takes the mark of the card under it", () => {
    expect(finishMarks(["L 0305\nABC EN JANE DOE TM O202"], ["ABC"])).toEqual({ star: 0, dot: 0, bare: 1 });
    expect(finishMarks(["U 0231\nABC EN JANE DOE\nABC * EN JOHN ROE"], ["ABC"])).toEqual({ star: 0, dot: 0, bare: 1 });
    // Its own star, then the regular card under it.
    expect(finishMarks(["U 0231\nABC * EN JANE DOE\nABC • EN JOHN ROE"], ["ABC"])).toEqual({ star: 1, dot: 0, bare: 0 });
    // A mark-less line counts as clean only with its set code read exactly.
    expect(finishMarks(["A8C EN JANE DOE"], ["ABC"])).toEqual({ star: 0, dot: 0, bare: 0 });
  });
  it("only beside a candidate's set code, read as printed or through lookalikes", () => {
    expect(finishMarks(["A8C * EN"], ["ABC"])).toEqual({ star: 1, dot: 0, bare: 0 });
    expect(finishMarks(["XYZ * EN", "© 2026 * ES TM"], ["ABC"])).toEqual({ star: 0, dot: 0, bare: 0 });
    expect(finishMarks(["ABC * EN"], [])).toEqual({ star: 0, dot: 0, bare: 0 });
  });
  it("decides on one kind read, or one read at least twice as often", () => {
    expect(markOf({ star: 1, dot: 0 })).toBe("foil");
    expect(markOf({ star: 0, dot: 3 })).toBe("nonfoil");
    expect(markOf({ star: 2, dot: 1 })).toBe("foil");
    expect(markOf({ star: 1, dot: 1 })).toBeNull();
    expect(markOf({ star: 0, dot: 0 })).toBeNull();
  });
  it("is kept over every frame a card's evidence reads, for a printing that prints its set code", () => {
    const e = new Evidence([p("a", "abc", "101"), p("b", "abc", "201")]);
    e.add(["ABC EN"]);
    expect(e.finishMark()).toBeNull();
    e.add(["ABC * EN"]);
    expect(e.finishMark()).toBe("foil");
    // Before 2015 no set code is printed, so nothing is read beside one.
    const old = new Evidence([p("o", "abc", "101", { released_at: "2010-01-01" })]);
    old.add(["ABC * EN"]);
    expect(old.finishMark()).toBeNull();
  });
  it("with no mark read, takes a twice cleanly read plain line over a foil only two hues called, and nothing else", () => {
    const weak = { foil: true, sure: false, foilFrames: 1, weakFrames: 1 };
    const strong = { foil: true, sure: false, foilFrames: 1 };
    expect(lineFinish({ star: 0, dot: 0, bare: 2 }, weak)).toBe("nonfoil");
    expect(lineFinish({ star: 0, dot: 0, bare: 1 }, weak)).toBeNull();
    // A foil over several hues, a sure one, or no sheen: a line read without its mark says nothing.
    expect(lineFinish({ star: 0, dot: 0, bare: 3 }, strong)).toBeNull();
    expect(lineFinish({ star: 0, dot: 0, bare: 3 }, { ...weak, sure: true })).toBeNull();
    expect(lineFinish({ star: 0, dot: 0, bare: 3 }, null)).toBeNull();
    // A star read once, against any number of plain reads: foil.
    expect(lineFinish({ star: 1, dot: 0, bare: 4 }, weak)).toBe("foil");
  });
});

describe("lineSeen", () => {
  it("is the set code's line, however its mark was read, and not a word of the rules", () => {
    expect(lineSeen(["0227 C\nFDN • EN NOT FOR SALE"], ["FDN"])).toBe(true);
    expect(lineSeen(["FDN  •  EN"], ["FDN"])).toBe(true);
    expect(lineSeen(["F0N EN"], ["FDN"])).toBe(true);
    expect(lineSeen(["0227 C"], ["FDN"])).toBe(false);
    expect(lineSeen([""], ["FDN"])).toBe(false);
    // "WH" before "EN" is two letters, not WHO a letter off (Codex re-check of #318).
    expect(lineSeen(["WHENEVER YOU"], ["WHO"])).toBe(false);
  });
});
