import { count, plural, usd, usdWhole } from "@yama/core";
import type { CollectionItem } from "../api";
// The Collection page's filters (set, color, type, rarity, finish, the Reserve List) and the
// totals of what they leave. The page has every row of the current view already, so filtering happens on the device.

export interface Filters {
  /** A set code, or "" for any. */
  set: string;
  /** W, U, B, R or G (the card's color identity includes it), "C" (colorless), "M" (two or more), or "". */
  color: string;
  /** A card type as the type line writes it ("Creature"), or "". */
  type: string;
  /** common, uncommon, rare, mythic…, or "". */
  rarity: string;
  /** nonfoil, foil or etched, or "". */
  finish: string;
  /** "yes": only cards on the Reserve List (Wizards won't reprint them); "no": only cards that
   *  aren't; "" for any. A card whose flag isn't known passes neither. */
  reserved: string;
}

export const NO_FILTERS: Filters = { set: "", color: "", type: "", rarity: "", finish: "", reserved: "" };

/** The Reserve List filter's choices. */
export const RESERVED_OPTIONS: [string, string][] = [["yes", "Reserve List only"], ["no", "Not on the Reserve List"]];

export const COLOR_OPTIONS: [string, string][] = [["W", "White"], ["U", "Blue"], ["B", "Black"], ["R", "Red"], ["G", "Green"], ["C", "Colorless"], ["M", "Multicolor"]];
/** The card types offered, in the order players list them. */
const TYPES = ["Creature", "Instant", "Sorcery", "Artifact", "Enchantment", "Planeswalker", "Battle", "Land"];
const RARITIES = ["common", "uncommon", "rare", "mythic", "special", "bonus"];
const FINISHES = ["nonfoil", "foil", "etched"];
export const FINISH_LABEL: Record<string, string> = { nonfoil: "Regular", foil: "Foil", etched: "Etched" };

type Row = Pick<CollectionItem, "set_code" | "set_name" | "color_identity" | "type_line" | "rarity" | "finish" | "qty" | "proxy" | "unit_price_usd" | "reserved">;

export function activeFilters(f: Filters): number {
  return Object.values(f).filter(Boolean).length;
}

/** Whether a row passes every filter that is set. A printing Yama doesn't know passes none of the card filters. */
export function passes(i: Row, f: Filters): boolean {
  if (f.set && i.set_code !== f.set) return false;
  if (f.color) {
    if (i.color_identity == null) return false;
    const id = i.color_identity;
    if (f.color === "C" ? id !== "" : f.color === "M" ? id.length < 2 : !id.includes(f.color)) return false;
  }
  if (f.type && !(i.type_line ?? "").includes(f.type)) return false;
  if (f.rarity && i.rarity !== f.rarity) return false;
  if (f.finish && i.finish !== f.finish) return false;
  if (f.reserved && i.reserved !== (f.reserved === "yes")) return false;
  return true;
}

export interface FilterOptions {
  /** Sets with at least one row, by name. */
  sets: { code: string; name: string }[];
  types: string[];
  rarities: string[];
  finishes: string[];
  /** Some row in view is on the Reserve List: the filter is offered only then. */
  reserved: boolean;
}

/** What can be chosen: only what the rows in view hold, so no choice leads to an empty list on its own. */
export function filterOptions(items: Row[]): FilterOptions {
  const sets = new Map<string, string>();
  const types = new Set<string>();
  const rarities = new Set<string>();
  const finishes = new Set<string>();
  let reserved = false;
  for (const i of items) {
    if (i.reserved === true) reserved = true;
    if (i.set_code) sets.set(i.set_code, i.set_name ?? i.set_code.toUpperCase());
    for (const t of TYPES) if ((i.type_line ?? "").includes(t)) types.add(t);
    if (i.rarity) rarities.add(i.rarity);
    finishes.add(i.finish);
  }
  return {
    sets: [...sets].map(([code, name]) => ({ code, name })).sort((a, b) => a.name.localeCompare(b.name) || a.code.localeCompare(b.code)),
    types: TYPES.filter((t) => types.has(t)),
    // Known rarities in their order, then anything new Scryfall adds.
    rarities: [...RARITIES.filter((r) => rarities.has(r)), ...[...rarities].filter((r) => !RARITIES.includes(r)).sort()],
    finishes: FINISHES.filter((x) => finishes.has(x)),
    reserved,
  };
}

export interface Totals {
  /** Copies in view, proxies included. */
  copies: number;
  proxies: number;
  /** Market value of the real copies that have a price. */
  value: number;
  /** Real copies with no price: counted, never added in as $0. */
  unpriced: number;
}

export function totals(items: Row[]): Totals {
  const t: Totals = { copies: 0, proxies: 0, value: 0, unpriced: 0 };
  for (const i of items) {
    t.copies += i.qty;
    if (i.proxy) t.proxies += i.qty;
    else if (i.unit_price_usd == null) t.unpriced += i.qty;
    else t.value += i.unit_price_usd * i.qty;
  }
  return t;
}

const cap = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1) : s);
export const rarityLabel = (r: string) => cap(r);

/** The filters with any choice the rows in view no longer offer taken out (another box was opened, say). */
export function clampFilters(f: Filters, o: FilterOptions): Filters {
  return {
    set: o.sets.some((s) => s.code === f.set) ? f.set : "",
    color: f.color,
    type: o.types.includes(f.type) ? f.type : "",
    rarity: o.rarities.includes(f.rarity) ? f.rarity : "",
    finish: o.finishes.includes(f.finish) ? f.finish : "",
    reserved: o.reserved ? f.reserved : "",
  };
}

/**
 * What the filtered rows add up to: "12 cards match, $340 market value. 2 have no price and
 * aren't counted. 1 proxy isn't counted." `money` formats the value (usdWhole).
 */
export function totalsText(t: Totals, money: (v: number) => string): string {
  const real = t.copies - t.proxies;
  const out = [`${count(t.copies)} ${t.copies === 1 ? "card matches" : "cards match"}${real > t.unpriced ? `, ${money(t.value)} market value` : ""}.`];
  if (t.unpriced) out.push(`${count(t.unpriced)} ${t.unpriced === 1 ? "has" : "have"} no price and ${t.unpriced === 1 ? "isn't" : "aren't"} counted.`);
  if (t.proxies) out.push(`${count(t.proxies)} ${t.proxies === 1 ? "proxy isn't" : "proxies aren't"} counted.`);
  return out.join(" ");
}

/** A total for a head or a tile: cents while it is small ("$4.50"), whole dollars from $100 ("$1,631"). */
export function money(v: number): string {
  return Math.abs(v) < 100 ? usd(v) : usdWhole(v);
}

/**
 * Most valuable first, by the price of one real copy. A proxy has no value of its own (its price
 * is the real card's), so proxies come after every priced real card, the dearest to replace
 * first; copies with no price at all go last, by name.
 */
/**
 * By the card rating, best first (8 Dec 2026); cards without one after, by EDHREC rank, then
 * by name. A proxy sorts with its card: the rating is the card's, not the copy's.
 */
export function byRating(a: Pick<CollectionItem, "name" | "rating" | "edhrec_rank">, b: Pick<CollectionItem, "name" | "rating" | "edhrec_rank">): number {
  const r = (i: typeof a) => i.rating?.rating ?? -1;
  if (r(a) !== r(b)) return r(b) - r(a);
  const e = (i: typeof a) => i.edhrec_rank ?? Infinity;
  if (e(a) !== e(b)) return e(a) - e(b);
  return (a.name ?? "").localeCompare(b.name ?? "");
}

export function byValue(a: Pick<CollectionItem, "name" | "proxy" | "unit_price_usd">, b: Pick<CollectionItem, "name" | "proxy" | "unit_price_usd">): number {
  const rank = (i: typeof a) => (i.unit_price_usd == null ? 2 : i.proxy ? 1 : 0);
  if (rank(a) !== rank(b)) return rank(a) - rank(b);
  if (a.unit_price_usd != null && b.unit_price_usd != null && a.unit_price_usd !== b.unit_price_usd) return b.unit_price_usd - a.unit_price_usd;
  return (a.name ?? "").localeCompare(b.name ?? "");
}

/**
 * "5 cards and 1 proxy": how many real cards and how many proxies, said the same way in the
 * page's head and on each tile. Nothing at all is "Empty".
 */
export function cardsAndProxies(copies: number, proxies = 0): string {
  const real = copies - proxies;
  if (copies <= 0) return "Empty";
  if (proxies <= 0) return plural(real, "card");
  if (real <= 0) return plural(proxies, "proxy", "proxies");
  return `${plural(real, "card")} and ${plural(proxies, "proxy", "proxies")}`;
}

/**
 * What a search found, said under the search box: "15 cards called “sol ring”", "in Trade bulk"
 * inside a box. Proxies are counted apart, in the head's words ("1 card and 2 proxies called…"):
 * a proxy isn't a card you own.
 */
export function foundText(found: Pick<Totals, "copies" | "proxies">, query: string, place?: string | null): string {
  const what = found.copies > 0 ? cardsAndProxies(found.copies, found.proxies) : plural(0, "card");
  return `${what} called “${query}”${place ? ` in ${place}` : ""}`;
}
