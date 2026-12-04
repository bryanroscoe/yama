import { describe, expect, it } from "vitest";
import { counts, flatRows, group, matches, partner, printingLine, progressLine, shownName, type Step } from "./model";

const step = (id: string, pos: number, section: string, cards: Step["cards"], extra: Partial<Step> = {}): Step => ({
  id,
  pos,
  section,
  why: "",
  cards,
  status: "open",
  note: "",
  marked_at: null,
  ...extra,
});

// Two decks' swaps from a proxy swap sheet, and a spares pull of one card.
const steps: Step[] = [
  step("1", 1, "Ahoy Mateys", [
    { role: "out", card: "Evacuation", from: "Ahoy Mateys", to: "Bulk Blue, Viable section" },
    { role: "in", card: "Cyclonic Rift", set: "rtr", number: "35", proxy: true, from: "Pack A", to: "Ahoy Mateys" },
  ]),
  step("2", 2, "Ahoy Mateys", [
    { role: "out", card: "Evolving Wilds", from: "Ahoy Mateys", to: "Playables" },
    { role: "in", card: "Polluted Delta", from: "Pack A", to: "Ahoy Mateys" },
  ], { status: "done" }),
  step("3", 3, "Blight Curse", [
    { role: "out", card: "Path of Ancestry", from: "Blight Curse", to: "Playables" },
    { role: "in", card: "Bloodstained Mire", from: "Pack A", to: "Blight Curse" },
  ], { status: "missing", note: "Not in Pack A" }),
  step("4", 4, "", [{ role: "move", card: "Drivnod, Carnage Dominus", printed: "Intendant Kira Nerys", set: "sld", number: "1712", finish: "foil", from: "Berserk spares", to: "Proxy Other" }], { status: "skipped" }),
];
const markOf = (s: Step) => ({ status: s.status, note: s.note });

describe("checklist arithmetic", () => {
  it("counts every mark and says what's left", () => {
    const c = counts(steps);
    expect(c).toEqual({ total: 4, open: 1, done: 1, skipped: 1, missing: 1 });
    expect(progressLine(c)).toBe("1 of 4 done, 1 skipped, 1 missing, 1 to do");
    expect(progressLine(counts([]))).toBe("Nothing on this list.");
    expect(progressLine({ total: 2, open: 0, done: 2, skipped: 0, missing: 0 })).toBe("2 of 2 done, nothing left to do");
  });

  it("names a card as printed, with its printing", () => {
    const kira = steps[3]!.cards[0]!;
    expect(shownName(kira)).toBe("Intendant Kira Nerys");
    expect(printingLine(kira)).toBe("SLD #1712, foil");
    expect(printingLine(steps[0]!.cards[1]!)).toBe("RTR #35, proxy");
    expect(printingLine({ role: "move", card: "Sol Ring" })).toBe("");
  });

  it("as written keeps the author's sections and order, and To do shows only open steps", () => {
    const all = group(steps, "written", markOf, "all", "");
    expect(all.map((g) => [g.title, g.total, g.done])).toEqual([
      ["Ahoy Mateys", 2, 1],
      ["Blight Curse", 1, 0],
      ["", 1, 0],
    ]);
    expect(flatRows(all).map((r) => r.step.id)).toEqual(["1", "2", "3", "4"]);
    const todo = group(steps, "written", markOf, "todo", "");
    expect(flatRows(todo).map((r) => r.step.id)).toEqual(["1"]);
    // A group with nothing showing still knows its totals for the header.
    expect(todo[1]).toMatchObject({ title: "Blight Curse", total: 1, rows: [] });
    expect(flatRows(group(steps, "written", markOf, "missing", "")).map((r) => r.step.id)).toEqual(["3"]);
  });

  it("where it goes puts each card on its pile, A to Z, so a swap shows under both its places", () => {
    const to = group(steps, "to", markOf, "all", "");
    expect(to.map((g) => g.title)).toEqual(["Bulk Blue, Viable section", "Ahoy Mateys", "Playables", "Blight Curse", "Proxy Other"]);
    const playables = to.find((g) => g.title === "Playables")!;
    expect(playables.rows.map((r) => r.card!.card)).toEqual(["Evolving Wilds", "Path of Ancestry"]);
    expect(playables).toMatchObject({ total: 2, done: 1 });
    const ahoy = to.find((g) => g.title === "Ahoy Mateys")!;
    expect(ahoy.rows.map((r) => r.card!.card)).toEqual(["Cyclonic Rift", "Polluted Delta"]);
    expect(partner(steps[0]!, ahoy.rows[0]!.card!)?.card).toBe("Evacuation");
    expect(partner(steps[3]!, steps[3]!.cards[0]!)).toBeNull();
  });

  it("where it comes from groups the pulls by their box", () => {
    const from = group(steps, "from", markOf, "all", "");
    const pack = from.find((g) => g.title === "Pack A")!;
    expect(pack.rows.map((r) => r.card!.card)).toEqual(["Bloodstained Mire", "Cyclonic Rift", "Polluted Delta"]);
  });

  it("takes a reply's mark only for the same action", async () => {
    const { withMarks } = await import("./model");
    const list = { id: "c", title: "T", intro: "", source: "app", work: null, created_at: "", updated_at: "", archived_at: null, steps: [{ ...steps[0]!, uid: "new" }, { ...steps[1]!, uid: "u2" }] };
    const next = withMarks(list, { steps: [
      { id: "1", uid: "old", status: "done", note: "", marked_at: "2026-12-04T12:00:00.000Z" },
      { id: "2", uid: "u2", status: "missing", note: "gone", marked_at: "2026-12-04T12:00:00.000Z" },
    ] });
    expect(next.steps.map((s) => s.status)).toEqual(["open", "missing"]);
    // A reply older than the mark the checklist already has (another device's, read first) changes nothing.
    const newer = { ...list, steps: [{ ...steps[0]!, uid: "u1", status: "skipped" as const, marked_at: "2026-12-04T13:00:00.000Z" }] };
    expect(withMarks(newer, { steps: [{ id: "1", uid: "u1", status: "done", note: "", marked_at: "2026-12-04T12:00:00.000Z" }] }).steps[0]!.status).toBe("skipped");
  });

  it("finds a step by any card, printed name, place, reason or note, ignoring case and accents", () => {
    expect(matches(steps[3]!, markOf(steps[3]!), "kira")).toBe(true);
    expect(matches(steps[3]!, markOf(steps[3]!), "drivnod")).toBe(true);
    expect(matches(steps[0]!, markOf(steps[0]!), "bulk blue")).toBe(true);
    expect(matches(steps[2]!, markOf(steps[2]!), "pack a not")).toBe(true);
    expect(matches(steps[0]!, markOf(steps[0]!), "playables")).toBe(false);
    expect(matches(step("5", 5, "", [{ role: "move", card: "Lim-Dûl's Vault" }]), { status: "open", note: "" }, "lim-dul")).toBe(true);
    expect(flatRows(group(steps, "written", markOf, "all", "rift")).map((r) => r.step.id)).toEqual(["1"]);
  });
});

describe("the copy kept on the device", () => {
  it("keeps a newer kept mark over an older read, and never an older version over a newer one", async () => {
    const { mergeKept } = await import("./kept");
    const base = { id: "c", title: "T", intro: "", source: "app", work: null, created_at: "", updated_at: "", archived_at: null };
    const read = { ...base, version: 2, steps: [{ ...steps[0]!, uid: "u1", status: "open" as const, marked_at: null }, { ...steps[1]!, uid: "u2", status: "done" as const, marked_at: "2026-12-04T13:00:00.000Z" }] };
    const had = { ...base, version: 2, steps: [{ ...steps[0]!, uid: "u1", status: "done" as const, marked_at: "2026-12-04T12:00:00.000Z" }, { ...steps[1]!, uid: "u2", status: "missing" as const, marked_at: "2026-12-04T11:00:00.000Z" }] };
    expect(mergeKept(had, read)!.steps.map((s) => s.status)).toEqual(["done", "done"]);
    expect(mergeKept(undefined, read)).toBe(read);
    expect(mergeKept({ ...had, version: 3 }, read)).toBeUndefined();
    // A step the newer read changed (another uid) takes nothing from the old copy.
    expect(mergeKept(had, { ...read, steps: [{ ...read.steps[0]!, uid: "u1b" }, read.steps[1]!] })!.steps[0]!.status).toBe("open");
  });
});
