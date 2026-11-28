// Which printing is in front of the camera. The art says which card (and narrows reprints to
// those sharing the artwork); the collector line, when it's needed, picks among those few. When
// neither settles it, the person picks: a scan never files a guessed printing.

import { api, type Printing } from "../api";
import { normaliseNumber, parseCollector } from "./parse";
import { pickPrinting } from "./pick";
import type { CatalogPrinting } from "./types";

export interface PrintingOptions {
  /** True when these are exactly the printings that share the scanned artwork. */
  sameArt: boolean;
  printings: Printing[];
}

const cache = new Map<string, Promise<PrintingOptions>>();

/** Printings for a recognised artwork (`art` + `id`), or every printing of a card read by `name`. */
export function printingOptions(q: { art?: string | null; id?: string; name?: string }): Promise<PrintingOptions> {
  const params = new URLSearchParams();
  if (q.art) params.set("art", q.art);
  if (q.id) params.set("id", q.id);
  if (q.name) params.set("name", q.name);
  const key = params.toString();
  let hit = cache.get(key);
  if (!hit) {
    hit = api<{ same_art: boolean; printings: Printing[] }>(`/api/scan/printings?${key}`).then((r) => ({ sameArt: r.same_art, printings: r.printings }));
    hit.catch(() => cache.delete(key));
    cache.set(key, hit);
  }
  return hit;
}

/**
 * The first set to print collector numbers was Exodus (15 June 1998); every printing before it
 * (Alpha to Revised, Collectors' Edition, Arabian Nights to Tempest) has only "Illus. Artist" on its
 * bottom line. A printing with no release date is taken to print one.
 */
export const FIRST_NUMBERED = "1998-06-15";

/** Whether a printing carries a collector number on the card to read. */
export function printsNumber(p: Pick<Printing, "released_at">): boolean {
  return !p.released_at || p.released_at >= FIRST_NUMBERED;
}

/**
 * No printing in the list has a number on the card, so reading the collector line can't tell them
 * apart (docs/scanner.md, "Old cards"): the look orders them and the person picks.
 */
export function nothingToRead(printings: readonly Pick<Printing, "released_at">[]): boolean {
  return printings.length > 1 && !printings.some(printsNumber);
}

export interface Choice {
  /** The printing to file, or null when the person has to pick. */
  chosen: Printing | null;
  /** "only": the one printing with this art, or of the card. "collector": read from the collector line. */
  how: "only" | "collector" | null;
  /** What to offer in the picker: English first, the best guesses at the top. */
  options: Printing[];
  /**
   * How many of `options`, at the top, a collector-line read put there (the printing it settled, or
   * those matching what it read). The printing look orders the rest (look.ts, `lookOrder`).
   */
  readFirst?: number;
  /**
   * The read alone is proof: the set code read exactly as printed (no lookalike repair), and
   * either the number matched or that set has only one of these printings. Anything less
   * (a repaired set code, a number alone) is a guess: shown first, but confirmed by a second
   * close-up read or picked by the person.
   */
  certain?: boolean;
}

const asCatalog = (p: Printing): CatalogPrinting & { p: Printing } => ({ p, scryfall_id: p.scryfall_id, name: p.name, set: p.set_code, number: p.collector_number, lang: p.lang, image: p.image_normal });

/**
 * Settle the printing when it can be settled. `collector` is the OCR text of the collector line,
 * when it was read. English printings are preferred: the card data keeps other languages only
 * where Scryfall has no English printing.
 */
export function choosePrinting(o: PrintingOptions, collector?: string): Choice {
  const english = o.printings.filter((p) => p.lang === "en");
  const pool = english.length > 0 ? english : o.printings;
  const options = [...pool, ...o.printings.filter((p) => !pool.includes(p))];
  // One printing (of this art, or of the card at all) leaves nothing to tell apart.
  if (pool.length === 1) return { chosen: pool[0]!, how: "only", options };
  if (collector) {
    const sets = new Set(pool.map((p) => p.set_code));
    const read = parseCollector(collector, (code) => sets.has(code));
    const pick = pickPrinting(pool.map(asCatalog), read.sets.slice(0, 3), read.numbers.slice(0, 3), read.rawSets);
    const chosen = pick ? (pick.printing as ReturnType<typeof asCatalog>).p : null;
    const exactSet = !!chosen && read.exactSets.includes(chosen.set_code);
    // Among a card's every printing (not just one artwork's), only an exactly read set code counts.
    if (chosen && (o.sameArt || exactSet)) {
      const numberRead = read.numbers.includes(normaliseNumber(chosen.collector_number));
      const onlyInSet = pool.filter((p) => p.set_code === chosen.set_code).length === 1;
      return { chosen, how: "collector", options: [chosen, ...options.filter((p) => p !== chosen)], readFirst: 1, certain: exactSet && (numberRead || onlyInSet) };
    }
    // Not settled, but put printings matching what was read first.
    const near = (p: Printing) => read.sets.includes(p.set_code) || read.rawSets.includes(p.set_code) || read.numbers.includes(p.collector_number.replace(/^0+/, ""));
    const matched = options.filter(near);
    return { chosen: null, how: null, options: [...matched, ...options.filter((p) => !near(p))], readFirst: matched.length };
  }
  return { chosen: null, how: null, options };
}
