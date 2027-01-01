// The order Print proxies lists projects in (Bryan, 1 Jan 2027: "make it possible to order by most
// recently printed or most recently changed, etc."). The choice is this device's, in localStorage.
import type { ProjectRow } from "./api";

export const PROJECT_SORTS = [
  ["changed", "Last changed"],
  ["printed", "Last printed"],
  ["created", "Newest"],
  ["name", "Name"],
  ["cards", "Most cards"],
  ["reprints", "Most to reprint"],
] as const;
export type ProjectSort = (typeof PROJECT_SORTS)[number][0];

const KEY = "yama.printSort";

export function storedSort(): ProjectSort {
  try {
    const v = localStorage.getItem(KEY);
    return PROJECT_SORTS.find(([k]) => k === v)?.[0] ?? "changed";
  } catch {
    return "changed";
  }
}

export function storeSort(sort: ProjectSort): void {
  try {
    localStorage.setItem(KEY, sort);
  } catch {
    // Storage blocked or full: it holds until the page is left.
  }
}

/** Newest first; none at the end. The server's times are all UTC in one format, so they compare as text. */
const latest = (a: string | null, b: string | null) => (a === b ? 0 : a === null ? 1 : b === null ? -1 : a < b ? 1 : -1);

const ORDER: Record<ProjectSort, (a: ProjectRow, b: ProjectRow) => number> = {
  changed: () => 0,
  printed: (a, b) => latest(a.last_printed, b.last_printed),
  created: (a, b) => latest(a.created_at, b.created_at),
  // "Finish 2" before "Finish 10".
  name: (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }),
  cards: (a, b) => b.copies - a.copies,
  reprints: (a, b) => (b.reprints ?? 0) - (a.reprints ?? 0),
};

/** `rows` in that order; ones it can't tell apart (never printed, say) go by when they were last changed. */
export const sortProjects = (rows: ProjectRow[], sort: ProjectSort): ProjectRow[] =>
  [...rows].sort((a, b) => ORDER[sort](a, b) || latest(a.updated_at, b.updated_at));
