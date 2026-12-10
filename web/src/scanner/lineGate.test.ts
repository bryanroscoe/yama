import { describe, expect, it } from "vitest";
import { applyLineRead, LineGate, NO_CUE, type LineCue } from "./lineGate";
import type { ProxyCue } from "./proxyCues";

// A found card's collector-line reads (review of #285): every read's proxy cues are weighed before
// any settles the printing, one at a time in order, and a stamp never drops a settlement.

const line: ProxyCue = { kind: "line", set: "woc", number: "145", name: "Arcane Signet", other: "art" };
const stamp: ProxyCue = { kind: "stamp", text: "NOT FOR SALE" };
const blocking: LineCue = { cue: line, blocks: true };

/** A cue check that answers each read from `answers`, each after its own delay. */
function cues(answers: Record<string, [LineCue, number]>) {
  const asked: string[] = [];
  const check = async (reads: readonly string[]) => {
    asked.push(reads.join("|"));
    const [cue, ms] = answers[reads.join("|")] ?? [NO_CUE, 0];
    await new Promise((r) => setTimeout(r, ms));
    return cue;
  };
  return { check, asked };
}

describe("a row's collector-line decisions (Card first)", () => {
  it("checks a crop that names no printing of the card, and settles nothing after it contradicts", async () => {
    const c = cues({ "0145 R WOC": [blocking, 0] });
    const gate = new LineGate(c.check);
    let settled = 0;
    // The first read names another artwork's printing: no candidate, nothing to settle, still checked.
    expect(await gate.decide(["0145 R WOC"], () => false)).toBe(false);
    expect(gate.contradicted).toBe(true);
    // A later exact read of one of its printings settles nothing.
    expect(await gate.decide(["0101 C EOC"], () => ++settled)).toBe(false);
    expect(settled).toBe(0);
    expect(c.asked).toEqual(["0145 R WOC", "0101 C EOC"]);
  });

  it("decides reads in the order they came: a slow check of an early contradicting crop is never overtaken", async () => {
    // The first read's check takes 30 ms; the held read's, none.
    const c = cues({ first: [blocking, 30], held: [NO_CUE, 0] });
    const gate = new LineGate(c.check);
    let settled = 0;
    const first = gate.decide(["first"], () => ++settled);
    const held = gate.decide(["held"], () => ++settled);
    expect(await Promise.all([first, held])).toEqual([false, false]);
    expect(settled).toBe(0);
  });

  it("settles on a read whose line says nothing against the card, and tells of a stamp without stopping it", async () => {
    const seen: LineCue[] = [];
    const c = cues({ stamped: [{ cue: stamp, blocks: false }, 0] });
    const gate = new LineGate(c.check, (x) => seen.push(x));
    expect(await gate.decide(["stamped"], () => "settled")).toBe("settled");
    expect(seen).toEqual([{ cue: stamp, blocks: false }]);
    expect(gate.contradicted).toBe(false);
  });

  it("folds a later crop's reads into the evidence only in its turn, after its own check (review of #285)", async () => {
    // The first crop's check takes 30 ms; the held crop arrives meanwhile, its line contradicting.
    const c = cues({ first: [NO_CUE, 30], held: [blocking, 0] });
    const gate = new LineGate(c.check);
    const evidence: string[] = [];
    const settledOn: string[][] = [];
    const first = gate.decide(["first"], () => (settledOn.push([...evidence]), false), () => evidence.push("first"));
    const held = gate.decide(["held"], () => (settledOn.push([...evidence]), true), () => evidence.push("held"));
    expect(await Promise.all([first, held])).toEqual([false, false]);
    // The first crop's settle saw only its own reads; the held crop's never settled.
    expect(settledOn).toEqual([["first"]]);
    expect(evidence).toEqual(["first", "held"]);
  });

  it("asks nothing of an empty read, and goes on after a check that failed", async () => {
    const gate = new LineGate(async (reads) => {
      if (reads[0] === "boom") throw new Error("offline");
      return NO_CUE;
    });
    expect(await gate.decide([" ", ""], () => 1)).toBe(1);
    expect(await gate.decide(["boom"], () => 2)).toBe(2);
  });

  it("waits until every queued proxy check completes via idle()", async () => {
    let release!: () => void;
    const gate = new LineGate(async (reads) => {
      if (reads[0] === "slow") await new Promise<void>((r) => (release = r));
      return { cue: stamp, blocks: false };
    });
    let done = false;
    void gate.decide(["slow"], () => true);
    const waiting = gate.idle().then(() => void (done = true));
    await new Promise((r) => setTimeout(r, 15));
    expect(done).toBe(false);
    release();
    await waiting;
    expect(done).toBe(true);
  });
});

describe("one close-up read of the collector line (the sheet)", () => {
  type F = { proxyCue?: ProxyCue; lineContradicts?: boolean; chosen?: string | null; how?: string | null };
  const settlement: Partial<F> = { chosen: "p-new", how: "collector" };

  it("keeps a stamp and the settlement of the same crop, in one update", () => {
    const next = applyLineRead<F>({ chosen: null, how: null }, { cue: stamp, blocks: false }, settlement);
    expect(next).toMatchObject({ proxyCue: stamp, chosen: "p-new", how: "collector" });
  });

  it("settles nothing on a crop naming another artwork's printing, or after one did", () => {
    expect(applyLineRead<F>({ chosen: null }, blocking, settlement)).toMatchObject({ proxyCue: line, lineContradicts: true, chosen: null });
    expect(applyLineRead<F>({ chosen: null, lineContradicts: true }, NO_CUE, settlement)).toMatchObject({ lineContradicts: true, chosen: null });
  });

  it("never lets a stamp replace a line cue, and lets a line cue replace a stamp", () => {
    expect(applyLineRead<F>({ proxyCue: line, lineContradicts: true }, { cue: stamp, blocks: false }, null).proxyCue).toBe(line);
    expect(applyLineRead<F>({ proxyCue: stamp }, blocking, null).proxyCue).toBe(line);
  });
});
