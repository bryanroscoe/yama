import { describe, expect, it } from "vitest";
import { cueWords, lineClaims, proxyCue, proxyCues, proxyStamp, wrongLine, type ClaimPrinting } from "./proxyCues";

// Stage 3 of proxy scanning (docs/plans/proxy-scanning.md): what a real-looking card's collector line
// says of it being a proxy. The scanner only asks; it never files a card as a proxy by itself.

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Two printings of Sol Ring in C21 (different art) and a Lightning Bolt in M10. */
const SETS: Record<string, ClaimPrinting[]> = {
  c21: [
    { name: "Sol Ring", collector_number: "263", illustration_id: "ill-sol-c21" },
    { name: "Arcane Signet", collector_number: "236", illustration_id: "ill-signet" },
  ],
  m10: [{ name: "Lightning Bolt", collector_number: "146", illustration_id: "ill-bolt" }],
  trk: [
    { name: "Warp Speed", collector_number: "521", illustration_id: "ill-warp-521" },
    { name: "Hologram Stalker", collector_number: "202", illustration_id: "ill-stalker-202" },
  ],
};
const printingsOf = async (set: string) => SETS[set] ?? null;

describe("proxy stamps", () => {
  it("finds NOT FOR SALE, NOT FOR RESALE, PROXY, PROXIES, PLAYTEST and MPC stamps, as a reader misreads them", () => {
    expect(proxyStamp(["263/350 C", "C21 • EN  N0T FOR SA1E"])).toBe("NOT FOR SALE");
    expect(proxyStamp(["NOT F0R RESA1E"])).toBe("NOT FOR RESALE");
    expect(proxyStamp(["PR0XY - not for sale"])).toBe("NOT FOR SALE");
    expect(proxyStamp(["263 C21 EN PROXY"])).toBe("PROXY");
    expect(proxyStamp(["PROXIES FOR CASUAL PLAY"])).toBe("PROXY");
    expect(proxyStamp(["Playtest card"])).toBe("PLAYTEST");
    expect(proxyStamp(["mpcfill.com"])).toBe("MPC");
    expect(proxyStamp(["MakePIayingCards.com"])).toBe("MPC");
  });

  it("doesn't take a word with PROXY inside it, or an ordinary line, for one", () => {
    expect(proxyStamp(["APPROXYMATE 263 C21 EN"])).toBeNull();
    expect(proxyStamp(["263/350 C\nC21 • EN Illus. Mike Bierek"])).toBeNull();
  });
});

describe("the set and number a line claims", () => {
  it("is what at least two reads agree on", () => {
    expect(lineClaims(["0263/350 C\nC21 • EN", "263 C\nC21 EN"])).toEqual([{ set: "c21", number: "263" }]);
  });

  it("is nothing from one stray read", () => {
    expect(lineClaims(["146 C\nM10 EN", "263 C\nC21 EN"])).toEqual([]);
    expect(lineClaims(["146 C\nM10 EN"], 1)).toEqual([{ set: "m10", number: "146" }]);
  });
});

describe("a line naming another printing", () => {
  it("is another card's", async () => {
    const cue = await wrongLine([{ set: "m10", number: "146" }], { name: "Sol Ring", illustrationId: "ill-sol-c21" }, printingsOf, same);
    expect(cue).toEqual({ kind: "line", set: "m10", number: "146", name: "Lightning Bolt", other: "card" });
    expect(cueWords(cue!)).toBe("Its collector line reads M10 146, which is Lightning Bolt.");
  });

  it("is the same card with another artwork", async () => {
    const cue = await wrongLine([{ set: "c21", number: "0263" }], { name: "Sol Ring", illustrationId: "ill-sol-other" }, printingsOf, same);
    expect(cue).toMatchObject({ kind: "line", other: "art", name: "Sol Ring" });
    expect(cueWords(cue!)).toContain("with other art");
  });

  it("is no cue for the card's own printing, a set Yama doesn't know, or a number not in it", async () => {
    const found = { name: "Sol Ring", illustrationId: "ill-sol-c21" };
    expect(await wrongLine([{ set: "c21", number: "263" }], found, printingsOf, same)).toBeNull();
    expect(await wrongLine([{ set: "zzz", number: "1" }], found, printingsOf, same)).toBeNull();
    expect(await wrongLine([{ set: "c21", number: "999" }], found, printingsOf, same)).toBeNull();
    expect(await wrongLine([{ set: "c21", number: "263" }], { name: "Sol Ring", illustrationId: null }, printingsOf, same)).toBeNull();
    expect(await wrongLine([{ set: "m10", number: "146" }], found, async () => Promise.reject(new Error("offline")), same)).toBeNull();
  });
});

describe("the cue", () => {
  it("is a stamp first, else a line naming another printing, else nothing", async () => {
    const found = { name: "Sol Ring", illustrationId: "ill-sol-c21" };
    expect(await proxyCue(["146 C\nM10 EN PLAYTEST", "146 C M10 EN"], found, printingsOf, same)).toEqual({ kind: "stamp", text: "PLAYTEST" });
    expect(await proxyCue(["146 C\nM10 EN", "146 C\nM10 EN"], found, printingsOf, same)).toMatchObject({ kind: "line", name: "Lightning Bolt" });
    expect(await proxyCue(["263/350 C\nC21 EN", "263 C\nC21 EN"], found, printingsOf, same)).toBeNull();
    expect(cueWords({ kind: "stamp", text: "PROXY" })).toBe("Its collector line reads “PROXY”.");
  });
});

describe("the cues kept apart (review of #285)", () => {
  const found = { name: "Sol Ring", illustrationId: "ill-sol-c21" };

  it("finds a line naming another printing even when a stamp is read with it", async () => {
    const got = await proxyCues(["146 C\nM10 EN PLAYTEST", "146 C M10 EN"], found, printingsOf, same);
    expect(got.stamp).toEqual({ kind: "stamp", text: "PLAYTEST" });
    expect(got.line).toMatchObject({ kind: "line", name: "Lightning Bolt" });
  });

  it("finds it from one exact crop, as early as the line could settle", async () => {
    expect((await proxyCues(["146 C\nM10 EN"], found, printingsOf, same)).line).toMatchObject({ name: "Lightning Bolt" });
    expect((await proxyCues(["146 C\nM10 EN", "unreadable"], found, printingsOf, same)).line).toMatchObject({ name: "Lightning Bolt" });
  });

  it("is a stamp alone, or nothing, for the card's own printing", async () => {
    expect(await proxyCues(["263 C\nC21 EN NOT FOR SALE"], found, printingsOf, same)).toEqual({ stamp: { kind: "stamp", text: "NOT FOR SALE" }, line: null });
    expect(await proxyCues(["263 C\nC21 EN"], found, printingsOf, same)).toEqual({ stamp: null, line: null });
  });

  it("checks an agreed claim once and passes its collector number", async () => {
    const calls: [string, string | undefined][] = [];
    const tracking = async (set: string, number?: string) => {
      calls.push([set, number]);
      return SETS[set] ?? null;
    };
    expect(await proxyCues(["263 C\nC21 EN", "263 C\nC21 EN"], found, tracking, same)).toEqual({ stamp: null, line: null });
    expect(calls).toEqual([["c21", "263"]]);
  });

  it("ignores truncated copyright years and legal lines, parses glued rarity numbers, and lets an own-card crop override a stray crop", async () => {
    const warp = { name: "Warp Speed", illustrationId: "ill-warp-521" };
    // Exact production read on Warp Speed trk #521 that previously triggered a false Hologram Stalker trk #202 cue.
    expect(await proxyCues(["UR UIRRENENILI NAMIEU LANUD TUU UU\nTRKEN MAXIM PUABTSEV TM C 202", "U0521\nTRK N MAXIM RUABTSEV"], warp, printingsOf, same)).toEqual({ stamp: null, line: null });
    expect(await proxyCues(["C 2026 CBS\nTRK EN MAXIM 202"], warp, printingsOf, same)).toEqual({ stamp: null, line: null });
    expect(lineClaims(["U0521\nTRK EN ARTIST"], 1)).toEqual([{ set: "trk", number: "521" }]);
    // Single noisy crop reading M10 146 alongside another crop in the same frame cleanly reading C21 263 (own card): no false cue.
    expect(await proxyCues(["146 C\nM10 EN", "263 C\nC21 EN"], found, printingsOf, same)).toEqual({ stamp: null, line: null });
  });
});
