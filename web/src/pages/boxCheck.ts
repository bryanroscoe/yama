// Scanning a box or section (BoxCheckPage, /collection/check/:id): the cards physically in it are
// scanned, and each one is compared with what Yama has filed there. Identity first, like Check
// this deck: cards are matched by name, and a move takes Yama's own recorded copy. With Read
// printings on, the scanner reads each card's printing too, and a copy Yama has filed as another
// printing is called out with its fix (swap it with the box it's filed in, or change its printing);
// a card whose printing wasn't read still counts by name, never claiming a printing.
// The check in progress is kept on this device only.

import type { CollectionItem, Container } from "../api";
import { addCard, fixCard, removeCard, setPrinting, type ScannedCard, type ScannedPrinting } from "../decks/deckScan";
import { cardKey, VERDICT_SHOWN_MS } from "../decks/deckCheck";
import { placeLabel, subtreeIds } from "./containerTree";

export { addCard, fixCard, removeCard, setPrinting, cardKey };
export type { ScannedPrinting };

/** What the check needs of a collection row. */
export type Row = Pick<CollectionItem, "id" | "qty" | "name" | "printed_name" | "proxy" | "container_id" | "container_kind" | "spares_of_deck" | "scryfall_id" | "set_code" | "collector_number" | "finish" | "lang">;

/** A check in progress for one container. `sections`: its sections count as inside it. */
export interface BoxCheckDraft {
  v: 1;
  /** The container's id; also `deckId`, so the deck scan's add, fix and remove work on it. */
  deckId: string;
  cards: ScannedCard[];
  commanders: string[];
  sections: boolean;
}

export const newBoxCheck = (boxId: string): BoxCheckDraft => ({ v: 1, deckId: boxId, cards: [], commanders: [], sections: true });

/** Where a copy that's elsewhere would come from, and how many it gives. */
export interface Source {
  row: Row;
  take: number;
  /** "Loose", or the container's path. */
  from: string;
  /**
   * The printing the scan read, where Yama has this copy filed as another printing of the card:
   * moving it here files it as this one too.
   */
  as?: ScannedPrinting;
}

/**
 * A card scanned as one printing where Yama has another printing of it here that wasn't seen: the
 * copy is filed under the wrong printing (Bryan, 5 Dec 2026: "It's inevitable that the wrong
 * printing is going to get put in the wrong box").
 */
export interface WrongPrinting {
  /** The printing the card in the box is. */
  scanned: ScannedPrinting;
  /** Yama's copy here, filed as another printing: one copy of it is this card. */
  row: Row;
  /**
   * A copy of the scanned printing Yama has filed somewhere else: the two were swapped, so each
   * goes where the other is filed. Absent: Yama's copy here just changes printing.
   */
  swap?: Source;
}

/** One card, as the check sees it. */
export interface BoxLine {
  key: string;
  name: string;
  /** Copies scanned. */
  scanned: number;
  /** Copies Yama has here (in the container, and its sections when they count). */
  here: number;
  /** Scanned and here, in the printing filed (or by name, for a card whose printing wasn't read). */
  ok: number;
  /** Scanned and here, but filed as another printing: one entry per copy. */
  wrong: WrongPrinting[];
  /** Scanned beyond what's here, that Yama has elsewhere: the copies a move would bring. */
  elsewhere: Source[];
  /** Scanned beyond what Yama has anywhere: copies to add. */
  unknown: number;
  /** The printings read of the copies to add, each once with how many of the copies it is, to offer first. */
  unknownPrintings: { printing: ScannedPrinting; n: number }[];
  /** Here but not scanned. */
  missing: number;
  /** The rows here a "Mark missing" would move, and how many from each. */
  missingRows: { row: Row; take: number }[];
  /** Newest scan of the card, for newest-first lists. */
  last: number;
  /** What became of each copy scanned, by its key in the draft: what's said of one copy, among others of its name. */
  fates: Map<string, Fate>;
}

/** What one scanned copy turned out to be: here, filed as another printing, filed elsewhere (`from`), or not known. */
export type Fate = { kind: "ok" | "unknown" } | { kind: "wrong"; wrong: WrongPrinting } | { kind: "elsewhere"; from: string };

export interface BoxResult {
  lines: BoxLine[];
  /** The containers that count as here. */
  here: Set<string>;
  tally: { scanned: number; ok: number; wrong: number; elsewhere: number; unknown: number; missing: number; filed: number };
}

/** Where copies come from first: real copies before proxies; loose, then boxes and binders, deck
 *  boxes and a deck's swappable spares last (a deck's copy is more likely where Yama says); then the row with the most. */
function sourceOrder(a: Row, b: Row): number {
  // A deck's swappable spares are kept with its deck, like the deck box itself.
  const tier = (r: Row) => (r.container_id == null ? 0 : r.container_kind === "deck" || r.spares_of_deck ? 2 : 1);
  return Number(a.proxy) - Number(b.proxy) || tier(a) - tier(b) || b.qty - a.qty || a.id.localeCompare(b.id);
}

/** Copies left to give, row by row, as copies are matched. */
class Pool {
  private left = new Map<string, number>();
  constructor(readonly rows: Row[]) {
    for (const r of rows) this.left.set(r.id, r.qty);
  }
  has(r: Row): number {
    return this.left.get(r.id) ?? 0;
  }
  /** Take one copy of the first row (in this pool's order) that `want` accepts and has one left. */
  take(want: (r: Row) => boolean = () => true): Row | null {
    const r = this.rows.find((x) => want(x) && this.has(x) > 0);
    if (!r) return null;
    this.left.set(r.id, this.has(r) - 1);
    return r;
  }
}

/** A scanned card whose printing was read. */
type ReadCard = ScannedCard & { printing: ScannedPrinting };
const isRead = (c: ScannedCard): c is ReadCard => !!c.printing;

/** The same row (and printing to file it as) once, with the copies counted. */
function addSource(list: Source[], row: Row, from: string, as?: ScannedPrinting): void {
  const had = list.find((s) => s.row.id === row.id && s.as?.scryfall_id === as?.scryfall_id);
  if (had) had.take += 1;
  else list.push({ row, take: 1, from, ...(as ? { as } : {}) });
}

/**
 * Compare the scanned cards with the rows Yama has, for container `boxId`. Cards are matched by
 * name; a card whose printing was read (Read printings, or picked) is matched to a copy filed in
 * that printing first, so a copy filed here as another printing is a wrong printing, not a match.
 */
export function checkBox(boxId: string, sections: boolean, cards: ScannedCard[], rows: Row[], containers: Container[]): BoxResult {
  const here = sections ? subtreeIds(boxId, containers) : new Set([boxId]);
  const isHere = (r: Row) => r.container_id != null && here.has(r.container_id);
  const placeOf = (r: Row) => placeLabel(r.container_id, containers) ?? "Loose (not filed)";
  const scanned = new Map<string, { name: string; cards: ScannedCard[]; last: number }>();
  for (const c of cards) {
    const k = cardKey(c.name);
    const s = scanned.get(k) ?? { name: c.name, cards: [], last: 0 };
    s.cards.push(c);
    s.last = Math.max(s.last, c.at);
    scanned.set(k, s);
  }
  const byKey = new Map<string, Row[]>();
  for (const r of rows) {
    if (!r.name || r.qty <= 0) continue;
    const k = cardKey(r.name);
    byKey.set(k, [...(byKey.get(k) ?? []), r]);
  }
  const keys = new Set([...scanned.keys(), ...[...byKey.entries()].filter(([, rs]) => rs.some(isHere)).map(([k]) => k)]);
  const lines: BoxLine[] = [];
  for (const k of keys) {
    const s = scanned.get(k);
    const all = byKey.get(k) ?? [];
    // Copies seen come off the smallest rows here first, so what's left unseen stays in the
    // largest rows and Mark missing splits fewer of them.
    const mine = new Pool(all.filter(isHere).sort((a, b) => a.qty - b.qty || a.id.localeCompare(b.id)));
    const away = new Pool(all.filter((r) => !isHere(r)).sort(sourceOrder));
    const hereQty = mine.rows.reduce((n, r) => n + r.qty, 0);
    const fates = new Map<string, Fate>();
    let ok = 0;
    // 1. A copy here in the printing read.
    const unmatched: ReadCard[] = [];
    for (const c of s?.cards ?? []) {
      if (!isRead(c)) continue;
      if (mine.take((r) => r.scryfall_id === c.printing.scryfall_id)) {
        ok += 1;
        fates.set(c.key, { kind: "ok" });
      } else unmatched.push(c);
    }
    // 2. A card whose printing wasn't read matches any copy here, as before printings were read.
    const byNameLeft: ScannedCard[] = [];
    for (const c of s?.cards ?? []) {
      if (c.printing) continue;
      if (mine.take()) {
        ok += 1;
        fates.set(c.key, { kind: "ok" });
      } else byNameLeft.push(c);
    }
    // 3. A printing read that Yama has here only as another printing: that copy is filed wrong.
    const wrong: WrongPrinting[] = [];
    const extra: ReadCard[] = [];
    for (const c of unmatched) {
      // A real copy before a proxy: the scanner can't tell a proxy, and a real card is likelier.
      const row = mine.take((r) => !r.proxy) ?? mine.take();
      if (row) {
        const w: WrongPrinting = { scanned: c.printing, row };
        wrong.push(w);
        fates.set(c.key, { kind: "wrong", wrong: w });
      } else extra.push(c);
    }
    // 4. Copies beyond what's here: a copy of the printing read filed elsewhere, for every such
    //    card before anything else takes one (a swap or another card's fallback), else any copy
    //    elsewhere (filed as the printing read when it moves), else one to add.
    const elsewhere: Source[] = [];
    const unknownPrintings: { printing: ScannedPrinting; n: number }[] = [];
    let unknown = 0;
    const comesFrom = (c: ScannedCard, r: Row, as?: ScannedPrinting) => {
      addSource(elsewhere, r, placeOf(r), as);
      fates.set(c.key, { kind: "elsewhere", from: placeOf(r) });
    };
    const inexact: ReadCard[] = [];
    for (const c of extra) {
      const exact = away.take((r) => r.scryfall_id === c.printing.scryfall_id);
      if (exact) comesFrom(c, exact);
      else inexact.push(c);
    }
    // 3b. A wrong copy here swaps with a copy of the scanned printing still filed elsewhere, when
    //     Yama has one. Only a copy of the same kind swaps: swapping a proxy's record with a real
    //     copy's would leave both boxes wrong about which is real.
    for (const w of wrong) {
      const other = away.take((r) => r.scryfall_id === w.scanned.scryfall_id && r.proxy === w.row.proxy);
      if (other) w.swap = { row: other, take: 1, from: placeOf(other) };
    }
    for (const c of inexact) {
      const p = c.printing;
      const any = away.take();
      if (any) comesFrom(c, any, p);
      else {
        unknown += 1;
        fates.set(c.key, { kind: "unknown" });
        const had = unknownPrintings.find((u) => u.printing.scryfall_id === p.scryfall_id);
        if (had) had.n += 1;
        else unknownPrintings.push({ printing: p, n: 1 });
      }
    }
    for (const c of byNameLeft) {
      const any = away.take();
      if (any) comesFrom(c, any);
      else {
        unknown += 1;
        fates.set(c.key, { kind: "unknown" });
      }
    }
    // 5. What's left here wasn't seen; the largest rows first.
    const missingRows: { row: Row; take: number }[] = [];
    for (const r of [...mine.rows].reverse()) if (mine.has(r) > 0) missingRows.push({ row: r, take: mine.has(r) });
    lines.push({
      key: k,
      name: s?.name ?? mine.rows[0]?.name ?? k,
      scanned: s?.cards.length ?? 0,
      here: hereQty,
      ok,
      wrong,
      elsewhere,
      unknown,
      unknownPrintings,
      missing: missingRows.reduce((n, m) => n + m.take, 0),
      missingRows,
      last: s?.last ?? 0,
      fates,
    });
  }
  lines.sort((a, b) => b.last - a.last || a.name.localeCompare(b.name));
  const sum = (f: (l: BoxLine) => number) => lines.reduce((n, l) => n + f(l), 0);
  return {
    lines,
    here,
    tally: {
      scanned: cards.length,
      ok: sum((l) => l.ok),
      wrong: sum((l) => l.wrong.length),
      elsewhere: sum((l) => l.elsewhere.reduce((m, s) => m + s.take, 0)),
      unknown: sum((l) => l.unknown),
      missing: sum((l) => l.missing),
      filed: sum((l) => l.here),
    },
  };
}

/**
 * How many copies Add here files as printing `id`: the copies read as it, when the scan read it;
 * else the copies whose printing wasn't read, or every copy to add when all were read as others
 * (the person knows better than the read).
 */
export function addQty(line: Pick<BoxLine, "unknown" | "unknownPrintings">, id: string): number {
  const read = line.unknownPrintings.find((u) => u.printing.scryfall_id === id);
  if (read) return read.n;
  const unread = line.unknown - line.unknownPrintings.reduce((n, u) => n + u.n, 0);
  return unread > 0 ? unread : line.unknown;
}

/** A collection op, as POST /api/collection/ops takes it. */
export type Op = Record<string, unknown> & { op_id: string; kind: string };

/** The finish a copy keeps when it changes to printing `p`: its own if `p` comes in it, else `p`'s first. */
const finishAs = (row: Row, p: ScannedPrinting): string | undefined => (!p.finishes?.length || p.finishes.includes(row.finish) ? undefined : p.finishes[0]);

/**
 * What changes on a copy filed as printing `p`: the printing, a finish it comes in, and its language
 * when it isn't English. Card data has a card in English wherever it was printed in it, so an English
 * printing says nothing of the copy, whose own language stays.
 */
function reprint(row: Row, p: ScannedPrinting): { scryfall_id: string; lang?: string; finish?: string } {
  const finish = finishAs(row, p);
  return { scryfall_id: p.scryfall_id, ...(p.lang && p.lang !== "en" && p.lang !== row.lang ? { lang: p.lang } : {}), ...(finish ? { finish } : {}) };
}

/** Move `take` copies of each source row into `to`, filed as the printing read where it differs. */
export function moveOps(sources: { row: Row; take: number; as?: ScannedPrinting }[], to: string, idFor: (action: string) => string): Op[] {
  return sources.map(({ row, take, as }) => {
    const other = as && as.scryfall_id !== row.scryfall_id ? as : undefined;
    return {
      op_id: idFor(`move:${row.id}:${take}:${to}${other ? `:as:${other.scryfall_id}` : ""}`),
      kind: "update",
      item_id: row.id,
      container_id: to,
      split: take,
      ...(other ? reprint(row, other) : {}),
    };
  });
}

/**
 * The ops that fix wrong printings. With a copy of the scanned printing filed elsewhere, the two
 * copies change places (each goes where the other is filed, keeping its own price paid, condition
 * and note); otherwise the copy here is filed as the printing scanned. One copy each; `n` tells
 * apart two fixes of the same row.
 */
export function fixOps(wrong: WrongPrinting[], idFor: (action: string) => string): Op[] {
  const seen = new Map<string, number>();
  return wrong.flatMap((w): Op[] => {
    const tag = `${w.row.id}:${w.scanned.scryfall_id}:${w.swap?.row.id ?? ""}`;
    const n = (seen.get(tag) ?? 0) + 1;
    seen.set(tag, n);
    if (w.swap) {
      return [
        { op_id: idFor(`swap-in:${tag}:${n}`), kind: "update", item_id: w.swap.row.id, container_id: w.row.container_id, split: 1 },
        { op_id: idFor(`swap-out:${tag}:${n}`), kind: "update", item_id: w.row.id, container_id: w.swap.row.container_id, split: 1 },
      ];
    }
    return [{ op_id: idFor(`reprint:${tag}:${n}`), kind: "update", item_id: w.row.id, split: 1, ...reprint(w.row, w.scanned) }];
  });
}

/** "C21 #263": a printing in a few characters. */
export const printingShort = (p: { set?: string | null; number?: string | null; set_code?: string | null; collector_number?: string | null }): string =>
  `${(p.set ?? p.set_code ?? "?").toUpperCase()} #${p.number ?? p.collector_number ?? "?"}`;

/** The name on the card itself, when it isn't the card's own name: "Intendant Kira Nerys" for a Drivnod. */
export const printedAs = (r: Pick<Row, "name" | "printed_name">): string | null => {
  const printed = r.printed_name?.trim();
  return printed && printed !== r.name ? printed : null;
};

/**
 * A filed copy, told from the same printing's other copies, by the name printed on it when that's
 * another: "C21 #263 foil", "C21 #263 proxy", "Intendant Kira Nerys TRK #12".
 */
export const copyShort = (r: Pick<Row, "name" | "printed_name" | "set_code" | "collector_number" | "finish" | "proxy">): string => {
  const kind = r.proxy ? "proxy" : r.finish === "etched" ? "etched foil" : r.finish === "foil" ? "foil" : "";
  const printed = printedAs(r);
  return `${printed ? `${printed} ` : ""}${printingShort(r)}${kind ? ` ${kind}` : ""}`;
};

/**
 * Where the copies not seen are filed, each place once. A copy with another name printed on it says
 * so beside its own place, with how many when they aren't all like it.
 */
export function missingPlaces(line: Pick<BoxLine, "missing" | "missingRows">, placeOf: (r: Row) => string): string {
  const places = new Map<string, { copies: number; renamed: boolean }>();
  for (const { row, take } of line.missingRows) {
    const renamed = printedAs(row) != null;
    const place = renamed ? `printed as ${copyShort(row)} in ${placeOf(row)}` : placeOf(row);
    places.set(place, { copies: (places.get(place)?.copies ?? 0) + take, renamed });
  }
  return [...places].map(([place, { copies, renamed }]) => (renamed && copies < line.missing ? `${copies} ${place}` : place)).join(", ");
}

/** The name printed on a scanned card, when it's another and Yama has a copy of that printing. */
export function scannedPrintedAs(c: Pick<ScannedCard, "printing">, rows: Row[]): string | null {
  const row = c.printing && rows.find((r) => r.scryfall_id === c.printing!.scryfall_id);
  return row ? printedAs(row) : null;
}

export type VerdictKind = "ok" | "wrong" | "elsewhere" | "unknown";

/**
 * The verdict for the cards of one name scanned so far; with `key`, for that one copy of them, so a
 * copy in the printing filed here isn't told to fix another copy's. `todo`: what to press on the
 * page, which isn't there to press over the camera.
 */
export function verdictFor(line: BoxLine | undefined, key?: string): { kind: VerdictKind; title: string; detail: string; todo?: string } {
  if (!line || line.scanned === 0) return { kind: "unknown", title: "Not in your collection", detail: "Yama has no copy of it." };
  const fate = key == null ? undefined : line.fates.get(key);
  if (fate ? fate.kind === "unknown" : line.unknown > 0) {
    return line.here + line.elsewhere.length + line.wrong.length === 0
      ? { kind: "unknown", title: "Not in your collection", detail: "Yama has no copy of it.", todo: "Add it here below." }
      : { kind: "unknown", title: "More than Yama has", detail: `You scanned ${line.scanned}; Yama knows of ${line.scanned - line.unknown}.` };
  }
  const w = !fate ? line.wrong.at(-1) : fate.kind === "wrong" ? fate.wrong : undefined;
  if (w) {
    return {
      kind: "wrong",
      title: "Wrong printing in Yama",
      detail: w.swap
        ? `It's ${printingShort(w.scanned)}; Yama has ${copyShort(w.row)} here and ${copyShort(w.swap.row)} in ${w.swap.from}.`
        : `It's ${printingShort(w.scanned)}; Yama has it here as ${copyShort(w.row)}.`,
      todo: w.swap ? "Swap them below." : "Fix it below.",
    };
  }
  const from = !fate ? [...new Set(line.elsewhere.map((s) => s.from))].join(", ") : fate.kind === "elsewhere" ? fate.from : "";
  if (from) {
    return { kind: "elsewhere", title: "Filed elsewhere", detail: `Yama has it in ${from}.`, todo: "Move it here below." };
  }
  return { kind: "ok", title: "Here", detail: line.here > 1 ? `${line.ok} of ${line.here} seen.` : "Yama has it here." };
}

/** The last copy counted: copies counted together share a time, and the last of them is the one put in last. */
export const lastCounted = (cards: ScannedCard[]): ScannedCard | undefined =>
  cards.reduce<ScannedCard | undefined>((a, b) => (a && a.at > b.at ? a : b), undefined);

/**
 * Whether the last card counted keeps its verdict over the camera. One filed here clears after a
 * moment, or once the scanner reads another card. One to put right stays until the next card's
 * verdict takes its place: with Keep going on, where it should be was gone before it could be read
 * (Bryan, 24 Dec 2026).
 */
export const keepsVerdict = (kind: VerdictKind, countedAt: number, scanner: { another: boolean; now: number }): boolean =>
  kind !== "ok" || (!scanner.another && scanner.now - countedAt < VERDICT_SHOWN_MS);

const KEY = (boxId: string) => `yama.boxCheck.${boxId}`;
const local = (): Storage | null => (typeof localStorage === "undefined" ? null : localStorage);

export function loadBoxCheck(boxId: string, storage: Pick<Storage, "getItem"> | null = local()): BoxCheckDraft | null {
  try {
    const raw = storage?.getItem(KEY(boxId));
    if (!raw) return null;
    const d = JSON.parse(raw) as BoxCheckDraft;
    if (d?.v !== 1 || d.deckId !== boxId || !Array.isArray(d.cards)) return null;
    return { ...d, commanders: [], sections: d.sections !== false };
  } catch {
    return null;
  }
}

/** Kept while it has cards or sections turned off; dropped otherwise. */
export function storeBoxCheck(d: BoxCheckDraft, storage: Pick<Storage, "setItem" | "removeItem"> | null = local()): void {
  try {
    if (d.cards.length === 0 && d.sections) storage?.removeItem(KEY(d.deckId));
    else storage?.setItem(KEY(d.deckId), JSON.stringify(d));
  } catch {
    // Not kept (private browsing, a full disk): the check still works until a reload.
  }
}
