// Whether a card will be printed again, and what its printings say (Bryan, 8 Dec 2026: "make sure
// it's really clear when cards are not going to be printed anymore ... make it really easy to
// find that sort of information about cards as we're doing it").
//
// The Reserve List is Wizards' promise never to reprint a card: the one fact about reprints there
// is. Everything else is the printings themselves (server/src/cards/history.rs): never "in print"
// or "out of print", which Scryfall doesn't publish.

import { fmtDate, monthYear, plural } from "@yama/core";
import type { PrintingHistory, Release } from "../api";
import { Tag } from "./StatusPill";
import "./cards.css";

/** What the mark means, in a sentence. */
export const RESERVE_LIST_MEANS = "On the Reserve List: Wizards has promised never to reprint it.";

/**
 * The Reserve List mark. White, the one accent (a Game Changer's is amber), so it stands apart
 * from the copy and legality tags beside it. `long` says what it means, for the card page.
 */
export function ReserveMark({ long = false }: { long?: boolean }) {
  return (
    <Tag className="rl" title={RESERVE_LIST_MEANS}>
      {long ? "Reserve List: won't be reprinted" : "Reserve List"}
    </Tag>
  );
}

const printed = (r: Release) => `${monthYear(r.released_at) ?? r.released_at}, ${r.set_name}`;

/** One row of the history: what it is, and the set and date. */
export interface HistoryRow {
  label: string;
  value: string;
}

/** How many printings, in how many sets: "14 printings in 9 sets". */
export function historyCount(h: PrintingHistory): string {
  if (h.printings > 0) return `${plural(h.printings, "printing")} in ${plural(h.sets, "set")}`;
  return h.next ? "None out yet" : "No paper printing for play";
}

/**
 * The first and last printed ("Mar 2018, Masters 25"), as one row when they're the same printing,
 * then one announced for a later day, with its day.
 */
export function historyDates(h: PrintingHistory): HistoryRow[] {
  const rows: HistoryRow[] = [];
  const same = h.first && h.last && h.first.set_code === h.last.set_code && h.first.released_at === h.last.released_at;
  if (h.first && same) rows.push({ label: "Printed", value: printed(h.first) });
  else {
    if (h.first) rows.push({ label: "First printed", value: printed(h.first) });
    if (h.last) rows.push({ label: "Last printed", value: printed(h.last) });
  }
  if (h.next) rows.push({ label: "Announced", value: `${fmtDate(h.next.released_at)}, ${h.next.set_name}` });
  return rows;
}

/** The history as one line of sentences, for a small sheet: "14 printings in 9 sets. First printed Aug 1993, Limited Edition Alpha. …" */
export function historyLine(h: PrintingHistory): string {
  return [historyCount(h), ...historyDates(h).map((r) => `${r.label}${r.label === "Announced" ? ":" : ""} ${r.value}`)].map((t) => `${t}.`).join(" ");
}

/** What the history counts, said where it shows. */
export const HISTORY_COUNTS = "Paper printings made for play, per Scryfall: no Arena or MTGO, gold-bordered or other collectors' sets.";
