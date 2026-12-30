// The Browse page's filters, kept in the address (`/decks/browse?q=…&colors=…`), and the same
// filters as the listing API takes them (server/src/sharing/browse.rs).

/** "": newest first. */
export type BrowseSort = "" | "name" | "commander" | "bracket";
export const BROWSE_SORTS: { value: BrowseSort; label: string }[] = [
  { value: "", label: "Newest" },
  { value: "name", label: "Deck name" },
  { value: "commander", label: "Commander" },
  { value: "bracket", label: "Bracket" },
];

export interface BrowseFilter {
  /** Part of a deck's, a commander's or its builder's name; "@name" is the builder's alone. */
  q: string;
  /** Part of a commander's name. */
  commander: string;
  /** Colors the deck includes, in WUBRG order; "C" alone is colorless. */
  colors: string;
  /** The declared bracket, "1" to "5"; "" is any. */
  bracket: string;
  /** "": any deck. "any": started from some precon. Otherwise one precon's id. */
  precon: string;
  sort: BrowseSort;
  /** From 0. */
  page: number;
}

export const NO_FILTER: BrowseFilter = { q: "", commander: "", colors: "", bracket: "", precon: "", sort: "", page: 0 };

const COLOR_ORDER = "WUBRG";

/** "bu" as "UB"; "C" stays "C"; letters that aren't colors are dropped. */
export function colorsOf(raw: string): string {
  const upper = raw.toUpperCase();
  if (upper === "C") return "C";
  return [...COLOR_ORDER].filter((c) => upper.includes(c)).join("");
}

/** Turn a color on or off. Colorless stands alone: picking it clears the colors, and a color clears it. */
export function toggleColor(colors: string, key: string): string {
  if (key === "C") return colors === "C" ? "" : "C";
  const base = colors === "C" ? "" : colors;
  return colorsOf(base.includes(key) ? base.replace(key, "") : base + key);
}

export function readFilter(params: URLSearchParams): BrowseFilter {
  const bracket = params.get("bracket") ?? "";
  const sort = params.get("sort");
  return {
    q: params.get("q") ?? "",
    commander: params.get("commander") ?? "",
    colors: colorsOf(params.get("colors") ?? ""),
    bracket: /^[1-5]$/.test(bracket) ? bracket : "",
    precon: (params.get("precon") ?? "").trim(),
    sort: BROWSE_SORTS.find((s) => s.value === sort)?.value ?? "",
    page: pageOf(params),
  };
}

/** The address counts pages from 1, as the pager says them. */
function pageOf(params: URLSearchParams): number {
  const page = Number.parseInt(params.get("page") ?? "", 10);
  return Number.isFinite(page) && page > 1 ? page - 1 : 0;
}

/** The address for a filter: only what is set, so a plain `/decks/browse` stays plain. */
export function writeFilter(filter: BrowseFilter): URLSearchParams {
  const out = new URLSearchParams();
  if (filter.q.trim()) out.set("q", filter.q);
  if (filter.commander.trim()) out.set("commander", filter.commander);
  if (filter.colors) out.set("colors", filter.colors);
  if (filter.bracket) out.set("bracket", filter.bracket);
  if (filter.precon) out.set("precon", filter.precon);
  if (filter.sort) out.set("sort", filter.sort);
  if (filter.page > 0) out.set("page", String(filter.page + 1));
  return out;
}

/** The listing API's query for a filter (its pages count from 0). */
export function apiQuery(filter: BrowseFilter): string {
  const out = new URLSearchParams();
  if (filter.q.trim()) out.set("q", filter.q.trim());
  if (filter.commander.trim()) out.set("commander", filter.commander.trim());
  if (filter.colors) out.set("colors", filter.colors);
  if (filter.bracket) out.set("bracket", filter.bracket);
  if (filter.precon) out.set("precon", filter.precon);
  if (filter.sort) out.set("sort", filter.sort);
  if (filter.page > 0) out.set("page", String(filter.page));
  const text = out.toString();
  return text ? `?${text}` : "";
}

export function isFiltered(filter: BrowseFilter): boolean {
  return !!(filter.q.trim() || filter.commander.trim() || filter.colors || filter.bracket || filter.precon);
}

/** The People list's search and sort (`/decks/browse/people?q=…&sort=…`). */
export interface PeopleFilter {
  /** Part of a handle. */
  q: string;
  /** "": whoever has the newest deck first. */
  sort: "" | "decks" | "name";
  /** From 0. */
  page: number;
}

export function readPeople(params: URLSearchParams): PeopleFilter {
  const sort = params.get("sort");
  return { q: params.get("q") ?? "", sort: sort === "decks" || sort === "name" ? sort : "", page: pageOf(params) };
}

export function writePeople(filter: PeopleFilter): URLSearchParams {
  const out = new URLSearchParams();
  if (filter.q.trim()) out.set("q", filter.q);
  if (filter.sort) out.set("sort", filter.sort);
  if (filter.page > 0) out.set("page", String(filter.page + 1));
  return out;
}

/** The people API's query (its pages count from 0). */
export function peopleQuery(filter: PeopleFilter): string {
  const out = writePeople({ ...filter, q: filter.q.trim(), page: 0 });
  if (filter.page > 0) out.set("page", String(filter.page));
  return out.size ? `?${out}` : "";
}
