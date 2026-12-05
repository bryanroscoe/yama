// Swap and sort checklists (Bryan, 4 Dec 2026: "some way of showing, say, all the cards that need
// to come out and maybe where they go ... mark them off as they're done. Mark things you don't want
// to do. Mark things that are missing"). One checklist is one sheet of physical card work; its
// steps are what gets ticked, one row of the paper sheet each. This file is the page's arithmetic:
// the views, the counts, the search and the mark a step shows. The wire shapes are the server's
// (server/src/checklists.rs; contract in ARCHITECTURE.md, "Swap and sort checklists").

export type Status = "open" | "done" | "skipped" | "missing";
export const STATUSES: readonly Status[] = ["open", "done", "skipped", "missing"];

export interface ChecklistCard {
  /** `move`: one card from somewhere to somewhere. `out` and `in`: the two halves of a swap. */
  role: "move" | "out" | "in";
  /** The Oracle name. */
  card: string;
  /** The name as printed, when the printing's differs (Universes Beyond, Secret Lair). */
  printed?: string | null;
  set?: string | null;
  number?: string | null;
  finish?: "nonfoil" | "foil" | "etched" | null;
  /** A distinctive frame or treatment, as written: "borderless", "showcase", "surge foil". */
  frame?: string | null;
  proxy?: boolean | null;
  qty?: number;
  from?: string | null;
  to?: string | null;
  /** Filled in by the server on read. `color` is the pile it sorts to: "W", "B/U", "C", "Land (G/U)". */
  oracle_id?: string | null;
  image?: string | null;
  color?: string | null;
}

export interface Step {
  id: string;
  /** This action's own id: a tick carries it, and Yama refuses one for a step that has changed since. */
  uid?: string;
  pos: number;
  section: string;
  why: string;
  cards: ChecklistCard[];
  status: Status;
  note: string;
  marked_at: string | null;
  /** "assistant" when an assistant marked it for them (`mark_checklist`); absent or null for their own tick. */
  marked_by?: string | null;
}

export interface Checklist {
  id: string;
  title: string;
  intro: string;
  source: string;
  work: string | null;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  /** Goes up each time an assistant replaces the steps (not with ticks): the printed footer says it. */
  version?: number;
  steps: Step[];
}

export interface Counts {
  total: number;
  open: number;
  done: number;
  skipped: number;
  missing: number;
}

export interface Summary {
  id: string;
  title: string;
  source: string;
  work: string | null;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  counts: Counts;
}

/** A step's mark as the page shows it: the server's, or a newer one still on this device. */
export interface Mark {
  status: Status;
  note: string;
  /** An assistant made this mark for them (`mark_checklist`). */
  byAssistant?: boolean;
}

export function counts(steps: readonly { status: Status }[]): Counts {
  const c: Counts = { total: steps.length, open: 0, done: 0, skipped: 0, missing: 0 };
  for (const s of steps) c[s.status] += 1;
  return c;
}

/** "31 of 82 done" and what's left, in words. */
export function progressLine(c: Counts): string {
  if (!c.total) return "Nothing on this list.";
  const parts = [`${c.done} of ${c.total} done`];
  if (c.skipped) parts.push(`${c.skipped} skipped`);
  if (c.missing) parts.push(`${c.missing} missing`);
  parts.push(c.open ? `${c.open} to do` : "nothing left to do");
  return parts.join(", ");
}

/** The name to look for in a pile: the printed one when it differs. */
export const shownName = (c: ChecklistCard): string => (c.printed && c.printed.trim() ? c.printed : c.card);

/** The printing, for finding the right copy: "RTR #35, foil, proxy". Empty when nothing is known. */
export function printingLine(c: ChecklistCard): string {
  const bits: string[] = [];
  if (c.set) bits.push(c.number ? `${c.set.toUpperCase()} #${c.number}` : c.set.toUpperCase());
  if (c.finish && c.finish !== "nonfoil" && !(c.frame && c.frame.toLocaleLowerCase().includes(c.finish))) bits.push(c.finish);
  if (c.frame?.trim()) bits.push(c.frame.trim());
  if (c.proxy === true) bits.push("proxy");
  else if (c.proxy === false) bits.push("real");
  return bits.join(", ");
}

export type View = "written" | "to" | "from";
export const VIEWS: readonly { value: View; label: string }[] = [
  { value: "written", label: "As written" },
  { value: "to", label: "Where it goes" },
  { value: "from", label: "Where it comes from" },
];

export type Show = "todo" | "all" | Exclude<Status, "open">;
export const SHOWS: readonly { value: Show; label: string }[] = [
  { value: "todo", label: "To do" },
  { value: "all", label: "All" },
  { value: "done", label: "Done" },
  { value: "skipped", label: "Skipped" },
  { value: "missing", label: "Missing" },
];

export function shows(show: Show, status: Status): boolean {
  if (show === "all") return true;
  if (show === "todo") return status === "open";
  return status === show;
}

/** One line on the page: a step, or one card of it when the view sorts cards by place. */
export interface Row {
  key: string;
  step: Step;
  /** In the place views: the card this row is about (the step's other card rides along). */
  card: ChecklistCard | null;
}

export interface Group {
  key: string;
  title: string;
  rows: Row[];
  /** Steps in this group (all of them, whatever is shown) and how many are done. */
  total: number;
  done: number;
}

const NO_SECTION = "";
const NOWHERE = "No place given";

function norm(s: string): string {
  return s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLocaleLowerCase();
}

/** Every word of the search somewhere in the step: its cards, places, section, reason or note. */
export function matches(step: Step, mark: Mark, query: string): boolean {
  const words = norm(query).split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = norm(
    [
      step.section,
      step.why,
      mark.note,
      ...step.cards.flatMap((c) => [c.card, c.printed ?? "", c.set ?? "", c.from ?? "", c.to ?? ""]),
    ].join("\n"),
  );
  return words.every((w) => hay.includes(w));
}

const byName = (a: Row, b: Row) => {
  const an = a.card ? shownName(a.card) : "";
  const bn = b.card ? shownName(b.card) : "";
  return an.localeCompare(bn, "en", { sensitivity: "base" }) || a.step.pos - b.step.pos;
};

/**
 * The groups a view draws. As written: the author's sections in order, steps in order. Where it
 * goes and where it comes from: one group per place (first seen first), every card that goes to
 * (or comes from) it A to Z, so a swap shows under both its places. Marks are the step's either way.
 */
export function group(steps: readonly Step[], view: View, markOf: (s: Step) => Mark, show: Show, query: string): Group[] {
  const groups = new Map<string, Group>();
  const ensure = (key: string, title: string) => {
    let g = groups.get(key);
    if (!g) {
      g = { key, title, rows: [], total: 0, done: 0 };
      groups.set(key, g);
    }
    return g;
  };
  const ordered = [...steps].sort((a, b) => a.pos - b.pos);
  for (const step of ordered) {
    const mark = markOf(step);
    const visible = shows(show, mark.status) && matches(step, mark, query);
    if (view === "written") {
      const g = ensure(`s:${step.section}`, step.section || NO_SECTION);
      g.total += 1;
      if (mark.status === "done") g.done += 1;
      if (visible) g.rows.push({ key: step.id, step, card: null });
      continue;
    }
    // One row per card per place; a step whose two cards share a place shows once there.
    const seen = new Set<string>();
    for (const card of step.cards) {
      const place = (view === "to" ? card.to : card.from)?.trim() || NOWHERE;
      const g = ensure(`p:${place.toLocaleLowerCase()}`, place);
      if (seen.has(g.key)) continue;
      seen.add(g.key);
      g.total += 1;
      if (mark.status === "done") g.done += 1;
      if (visible) g.rows.push({ key: `${step.id}:${card.role}`, step, card });
    }
  }
  const out = [...groups.values()];
  if (view !== "written") for (const g of out) g.rows.sort(byName);
  return out;
}

/** The rows in page order, for moving up and down with the keyboard. */
export const flatRows = (groups: readonly Group[]): Row[] => groups.flatMap((g) => g.rows);

/** The other card of a swap, for a place view's row: "swap for Cyclonic Rift". */
export function partner(step: Step, card: ChecklistCard): ChecklistCard | null {
  if (card.role === "move") return null;
  return step.cards.find((c) => c !== card) ?? null;
}

/** A step's mark as a reply or a saved read gives it. */
export interface StepMarkIn {
  id: string;
  uid?: string;
  status: Status;
  note: string;
  marked_at: string | null;
  marked_by?: string | null;
}

/**
 * Put marks Yama sent back into a checklist read before them, so the page (or the copy kept on
 * the device) shows the server's word at once. A mark is for its step's action: one for a step a
 * replace has changed since (another uid) is left out, and so is one older than the mark the
 * checklist already has (a read that saw another device's newer tick before this reply came).
 */
export function withMarks<C extends Checklist>(list: C, reply: { steps: readonly StepMarkIn[]; results?: unknown }): C {
  const by = new Map(reply.steps.map((s) => [s.id, s]));
  if (!by.size) return list;
  return {
    ...list,
    steps: list.steps.map((s) => {
      const m = by.get(s.id);
      if (!m || (m.uid && s.uid && m.uid !== s.uid) || (m.marked_at ?? "") < (s.marked_at ?? "")) return s;
      return { ...s, status: m.status, note: m.note, marked_at: m.marked_at, marked_by: m.marked_by ?? null };
    }),
  };
}
