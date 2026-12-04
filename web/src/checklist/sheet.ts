// A checklist on paper, laid out the way Bryan's printed sheets are (commander-decks
// `.claude/skills/printable-sheets/SKILL.md`, his rules from Oct to Dec 2026): a "Piles to set
// out" count first; a swap as "1. Take out, A–Z" then a separate "2. Put in, A–Z", never side by
// side, each row naming the card it swaps with; pulls as one A–Z table per box they come from,
// never split by destination; each card as printed with its printing and color, where it goes and
// why. This file is the arithmetic; PrintSheet.tsx draws it.
import { printingLine, shownName, type ChecklistCard, type Mark, type Status, type Step } from "./model";

export interface SheetRow {
  key: string;
  step: Step;
  card: ChecklistCard;
  status: Status;
  /** The card it swaps with, by its printed name. */
  partner: string | null;
}

export interface SwapSection {
  title: string;
  outs: SheetRow[];
  ins: SheetRow[];
  /** The one place every card in the list goes to (or comes from), said once above it. */
  outsTo: string | null;
  insFrom: string | null;
}

export interface SourceSection {
  from: string;
  rows: SheetRow[];
  copies: number;
  /** The one place every card in it goes to, said once above it. */
  allTo: string | null;
}

export interface Sheet {
  piles: { name: string; copies: number }[];
  copies: number;
  swaps: SwapSection[];
  sources: SourceSection[];
  steps: number;
}

const NOWHERE = "No place given";

const copiesOf = (c: ChecklistCard) => Math.max(1, c.qty ?? 1);

const byPrinted = (a: SheetRow, b: SheetRow) =>
  shownName(a.card).localeCompare(shownName(b.card), "en", { sensitivity: "base" }) || a.step.pos - b.step.pos;

function common(rows: SheetRow[], place: (c: ChecklistCard) => string | null | undefined): string | null {
  const all = new Set(rows.map((r) => place(r.card)?.trim() || ""));
  if (all.size !== 1) return null;
  const only = [...all][0]!;
  return only || null;
}

/** The sheet for these steps (the ones the page shows), in the author's section order. */
export function sheetOf(steps: readonly Step[], markOf: (s: Step) => Mark): Sheet {
  const ordered = [...steps].sort((a, b) => a.pos - b.pos);
  const piles = new Map<string, number>();
  const swaps = new Map<string, SwapSection>();
  const sources = new Map<string, SourceSection>();
  for (const step of ordered) {
    const status = markOf(step).status;
    const out = step.cards.find((c) => c.role === "out");
    const inn = step.cards.find((c) => c.role === "in");
    // The piles: where the cards that leave their place go. A swap's card in goes into the deck
    // being swapped, which isn't a pile to set out.
    for (const card of step.cards) {
      const to = card.to?.trim();
      if (to && !(out && inn && card === inn)) piles.set(to, (piles.get(to) ?? 0) + copiesOf(card));
    }
    if (out && inn) {
      // The deck being swapped: the step's section, else the deck both cards name (out of it, into
      // it). With neither, each row says where its cards come out of and go into.
      const deck = out.from?.trim() && out.from.trim().toLocaleLowerCase() === inn.to?.trim().toLocaleLowerCase() ? out.from.trim() : "";
      const title = step.section || deck;
      let sec = swaps.get(title.toLocaleLowerCase());
      if (!sec) {
        sec = { title, outs: [], ins: [], outsTo: null, insFrom: null };
        swaps.set(title.toLocaleLowerCase(), sec);
      }
      sec.outs.push({ key: `${step.id}:out`, step, card: out, status, partner: shownName(inn) });
      sec.ins.push({ key: `${step.id}:in`, step, card: inn, status, partner: shownName(out) });
      continue;
    }
    // One card moving (or half a swap on its own): under the box it comes from.
    for (const card of step.cards) {
      const from = card.from?.trim() || NOWHERE;
      let sec = sources.get(from.toLocaleLowerCase());
      if (!sec) {
        sec = { from, rows: [], copies: 0, allTo: null };
        sources.set(from.toLocaleLowerCase(), sec);
      }
      sec.rows.push({ key: `${step.id}:${card.role}`, step, card, status, partner: null });
      sec.copies += copiesOf(card);
    }
  }
  for (const s of swaps.values()) {
    s.outs.sort(byPrinted);
    s.ins.sort(byPrinted);
    s.outsTo = s.outs.length > 1 ? common(s.outs, (c) => c.to) : null;
    s.insFrom = s.ins.length > 1 ? common(s.ins, (c) => c.from) : null;
  }
  for (const s of sources.values()) {
    s.rows.sort(byPrinted);
    s.allTo = s.rows.length > 1 ? common(s.rows, (c) => c.to) : null;
  }
  const pileList = [...piles].map(([name, copies]) => ({ name, copies })).sort((a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" }));
  return {
    piles: pileList,
    copies: pileList.reduce((n, p) => n + p.copies, 0),
    swaps: [...swaps.values()],
    sources: [...sources.values()],
    steps: ordered.length,
  };
}

/** A card as it reads on paper: "Intendant Kira Nerys (Drivnod, Carnage Dominus), SLD #1712, foil". */
export function paperLabel(c: ChecklistCard): string {
  const printed = shownName(c);
  const bits = [printed !== c.card ? `${printed} (${c.card})` : printed];
  const printing = printingLine(c);
  if (printing) bits.push(printing);
  if (copiesOf(c) > 1) bits.push(`${copiesOf(c)} copies`);
  return bits.join(", ");
}

/** What goes in the tick box on paper: the mark so far, or nothing. */
export const BOX: Record<Status, string> = { open: "", done: "✓", skipped: "skip", missing: "missing" };

/** The footer's words, as Bryan's other sheets have them: "Proxy swaps, v3, 2026-12-04". */
export function footerText(title: string, version: number | undefined, printedAt: Date): string {
  const d = printedAt;
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  return [title, version ? `v${version}` : null, day].filter(Boolean).join(", ");
}

/** The footer's words, quoted for a CSS `content` string. */
export function cssString(s: string): string {
  return `"${s.replace(/[\\"]/g, (m) => `\\${m}`).replace(/[\n\r\f]+/g, " ")}"`;
}
