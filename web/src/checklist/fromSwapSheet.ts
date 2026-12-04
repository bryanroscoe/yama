// The swap sheet's decks as a checklist (SwapSheet.tsx, "Make a checklist"): one step per swap, in
// the sheet's order, each deck a section. Swaps already ticked installed stay off the list.
import type { SheetDeck, SheetStep } from "@yama/core/plan";
import type { NewStep } from "./api";

function goesTo(s: SheetStep): string {
  if (s.to === "deck") return `${s.toDeck?.name ?? "another deck"}${s.toReplaces ? `, in for ${s.toReplaces}` : ""}`;
  if (s.to === "bag") return `Swap bag, back in at ${s.bagBracket ?? "a lower bracket"}`;
  return s.to === "basics" ? "Your basics" : "Spares box";
}

function comesFrom(s: SheetStep): string {
  if (s.kind === "print") return "The prints";
  if (s.kind === "moved") return s.fromDeck?.name ?? "Another deck";
  return "Your cards";
}

function why(s: SheetStep): string {
  const parts: string[] = [];
  if (s.outKind === "standin") parts.push(`${s.out} is the stand-in${s.swap?.out ? ` for ${s.swap.out}` : ""}.`);
  if (s.outKind === "fill") parts.push(`${s.out} is a basic holding the slot.`);
  if (s.swap?.why) parts.push(`Why add ${s.in}: ${s.swap.why}`);
  if (s.swap?.why_out) parts.push(`Why cut ${s.swap.out ?? s.out}: ${s.swap.why_out}`);
  if (s.gameChanger) parts.push(`${s.in} is a Game Changer.`);
  return parts.join(" ").slice(0, 1000);
}

export function stepsFromSheet(decks: readonly SheetDeck[]): NewStep[] {
  const steps: NewStep[] = [];
  for (const d of decks) {
    for (const s of d.steps) {
      if (s.installed) continue;
      const cards: NewStep["cards"] = [];
      if (s.out) cards.push({ role: "out", card: s.out, from: d.deck.name, to: goesTo(s), proxy: null });
      if (s.in) cards.push({ role: "in", card: s.in, from: comesFrom(s), to: d.deck.name, proxy: s.kind === "print" ? true : null });
      if (!cards.length) continue;
      steps.push({ section: d.deck.name, why: why(s), cards });
    }
  }
  return steps;
}

export function sheetTitle(decks: readonly SheetDeck[], today: string): string {
  const names = decks.map((d) => d.deck.name);
  const what = names.length === 1 ? names[0]! : names.length <= 3 ? names.join(", ") : `${names.length} decks`;
  return `Swap the prints into ${what} (${today})`.slice(0, 200);
}
