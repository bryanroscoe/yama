// The cards added in one scanning session, so a mistake can be fixed on the spot. An add merges
// into a row the person may already have (same printing, finish, condition, box), so a fix takes
// back exactly the copies this session added and adds them again the new way: copies owned
// before the session are never touched.
//
// Every write is kept on its entry until the server confirms it. A failed or unanswered write is
// only ever sent again as it was (same op ids, so the server applies it once), and the entry
// takes no other change meanwhile.

import { pickFinish, type Treated } from "@yama/core";
import type { CollectionItem } from "../api";
import type { Provisional } from "./later";
import type { Prices } from "./price";

export type Finish = "nonfoil" | "foil" | "etched" | "proxy";

export interface Added {
  /** This entry's own id (one per Add). */
  key: string;
  name: string;
  scryfall_id: string;
  /** The card's oracle id, for its playability (playable.ts); absent for entries made before it was kept. */
  oracle_id?: string;
  set: string;
  number: string;
  image: string | null;
  finish: Finish;
  /** The finishes its printing comes in (Scryfall's), for the Finish choice; absent: unknown. */
  finishes?: string[];
  /** What makes its printing special (surge foil, showcase), to name it. */
  treatment?: Treated;
  /** The box it went in; null for "not filed anywhere". */
  container: string | null;
  copies: number;
  /** Added by Keep adding, without a tap. */
  auto: boolean;
  /** The printing's dated market prices by finish, for "Recent" in the scanner (price.ts). */
  prices?: Prices | null;
  /** A write not yet confirmed: the add itself (`fix` null) or a fix. */
  pending?: Pending;
  /** A fix is finding the entry's row (a token for that lookup); the entry is locked meanwhile. */
  checking?: string;
  /**
   * Card first, printing after (later.ts): the provisional row this entry is while its printing
   * isn't settled. It holds no printing yet (`scryfall_id` empty) and nothing of it is saved; once
   * the row settles the entry takes its printing and saves, and the field goes.
   */
  later?: Provisional;
  /** The finish chosen in the scanner when the card was scanned: it's filed in that (or its printing's own). */
  wanted?: Finish;
  /** The person changed its finish since (Foil or Not foil, or in its own view): a correction leaves it. */
  finishSet?: boolean;
  /** Filed as the dearest of printings the scanner couldn't tell apart (Tie by price), until its printing is changed. */
  byPrice?: boolean;
}

export interface Pending {
  ops: CollectionOp[];
  /** What the entry becomes once these ops are applied; null for the entry's own add. */
  fix: Fix | null;
  /** Set when the last send failed: the ops may or may not have been applied. */
  error?: string;
  /** For a fix: the row's quantity it was planned from. */
  base?: number;
}

/** The row an entry's copies are in, as a key: printing, finish (proxy apart) and box. */
export const identity = (a: Pick<Added, "scryfall_id" | "finish" | "container">) => `${a.scryfall_id}|${a.finish}|${a.container ?? ""}`;

/**
 * What the session expects its rows to hold, after its own writes. Copies of one printing are
 * interchangeable, so if a row holds fewer than expected (some removed on another page or
 * device), there's no telling whether those were this session's or older ones: a fix is refused
 * then (`changedElsewhere`) rather than risk taking an older copy.
 *
 * Update `seen` once `a`'s pending write is confirmed. Returns the rows whose count isn't known
 * yet, to look up.
 */
export function noteWrite(seen: Map<string, number>, a: Added): Pick<Added, "name" | "scryfall_id" | "finish" | "container">[] {
  const p = a.pending;
  if (!p) return [];
  const unknown: Pick<Added, "name" | "scryfall_id" | "finish" | "container">[] = [];
  const grow = (row: Pick<Added, "name" | "scryfall_id" | "finish" | "container">, n: number) => {
    const k = identity(row);
    const was = seen.get(k);
    if (was === undefined) unknown.push(row);
    else seen.set(k, was + n);
  };
  if (!p.fix) {
    grow(a, a.copies);
    return unknown;
  }
  const taken = p.ops.reduce((n, o) => n + (o.kind === "adjust" ? o.delta : 0), 0);
  if (p.base !== undefined) seen.set(identity(a), p.base + taken);
  else seen.delete(identity(a));
  const to = { name: p.fix.name, scryfall_id: p.fix.scryfall_id, finish: p.fix.finish, container: boxOf(a, p.fix) };
  if (identity(to) !== identity(a) && p.fix.copies > 0) grow(to, p.fix.copies);
  return unknown;
}

/** The rows a pending write changes: the entry's own, and the one a fix moves its copies to. */
export function touched(a: Added): string[] {
  const keys = [identity(a)];
  const fix = a.pending?.fix;
  if (fix && fix.copies > 0) {
    const to = identity({ scryfall_id: fix.scryfall_id, finish: fix.finish, container: boxOf(a, fix) });
    if (to !== keys[0]) keys.push(to);
  }
  return keys;
}

/** The row holds fewer copies than this session's own writes left in it. */
export const changedElsewhere = (seen: Map<string, number>, a: Pick<Added, "scryfall_id" | "finish" | "container">, rowQty: number) => {
  const expected = seen.get(identity(a));
  return expected !== undefined && rowQty < expected;
};

/** The box a fix leaves an entry's copies in: the one it moves them to, else their own. */
export const boxOf = (a: Pick<Added, "container">, fix: Pick<Fix, "container">): string | null => (fix.container === undefined ? a.container : fix.container);

/** The entry once its pending write is confirmed. */
export function settled(a: Added): Added {
  const fix = a.pending?.fix;
  const { pending: _, ...rest } = a;
  if (!fix) return rest;
  // Another printing than the one a tie by price chose: it's no longer "by price".
  const byPrice = fix.scryfall_id === a.scryfall_id ? a.byPrice : undefined;
  const finishSet = (fix.scryfall_id === a.scryfall_id && fix.finish !== a.finish) || a.finishSet;
  return { ...rest, ...fix, container: boxOf(rest, fix), byPrice, finishSet };
}

/** The new state of an entry after a fix. 0 copies takes it back out. */
export interface Fix {
  scryfall_id: string;
  set: string;
  number: string;
  name: string;
  image: string | null;
  finish: Finish;
  finishes?: string[];
  treatment?: Treated;
  copies: number;
  /** The new printing's prices, when the printing changes. */
  prices?: Prices | null;
  /** The box to move the copies to (null: not filed anywhere); absent, they stay where they are. */
  container?: string | null;
}

export type CollectionOp =
  | { op_id: string; kind: "add"; scryfall_id: string; qty: number; finish: "nonfoil" | "foil" | "etched"; proxy: boolean; container_id: string | null }
  | { op_id: string; kind: "adjust"; item_id: string; delta: number };

type Row = Pick<CollectionItem, "id" | "scryfall_id" | "qty" | "condition" | "finish" | "lang" | "proxy" | "container_id"> & {
  altered?: boolean;
  signed?: boolean;
  misprint?: boolean;
};

/** A printing's treatment fields alone, to carry on an entry (or a scanned card). */
export const treatmentOf = (p: Treated): Treated => ({ promo_types: p.promo_types, frame_effects: p.frame_effects, border_color: p.border_color, full_art: p.full_art });

/** The fix that takes an entry's copies back out: Remove in the Added list, and Undo on the scanner. */
export const removeFix = (a: Added): Fix => ({ scryfall_id: a.scryfall_id, set: a.set, number: a.number, name: a.name, image: a.image, finish: a.finish, finishes: a.finishes, treatment: a.treatment, copies: 0 });

/**
 * The fix that moves an entry's copies to another box (Bryan, 22 Nov 2026: "an easy way to add all
 * the things recently scanned to a different box"): the same printing, finish and copies.
 */
export const boxFix = (a: Added, container: string | null): Fix => ({ ...removeFix(a), prices: a.prices, copies: a.copies, container });

/**
 * The fix that moves an entry's copies to another printing (Wrong printing, after filing): the same
 * copies and box, so the copy filed is changed, never a second one added. The finish (`finish`, else
 * the entry's) stays unless the new printing doesn't come that way (a surge-foil-only printing:
 * foil); a proxy stays a proxy.
 */
export const printingFix = (
  a: Added,
  to: { scryfall_id: string; set?: string; number?: string; name: string; image?: string | null; prices?: Prices | null; finishes?: string[]; treatment?: Treated },
  finish: Finish = a.finish,
): Fix => ({
  scryfall_id: to.scryfall_id,
  set: to.set ?? "",
  number: to.number ?? "",
  name: to.name,
  image: to.image ?? null,
  finish: finish === "proxy" ? "proxy" : (pickFinish({ finishes: to.finishes }, finish) as Finish),
  finishes: to.finishes,
  treatment: to.treatment,
  copies: a.copies,
  prices: to.prices ?? null,
});

/**
 * The finish an entry goes in when its printing is corrected (Wrong printing, after filing), before
 * what the new printing comes in is weighed (`printingFix`). A misread printing that only comes in
 * regular forced a foil into regular, so it's decided again: the finish the person changed it to,
 * else Foil or Etched chosen in the scanner when it was scanned, else what the scanner judged for the
 * right printing (`to`), else as filed. A proxy stays one, and a card said to be one now becomes one.
 */
export function correctedFinish(a: Pick<Added, "finish" | "wanted" | "finishSet">, from: { finish?: Finish }, to: { finish?: Finish }): Finish {
  if (a.finish === "proxy" || (to.finish === "proxy" && from.finish !== "proxy")) return "proxy";
  if (a.finishSet || to.finish === "proxy") return a.finish;
  if (a.wanted === "foil" || a.wanted === "etched") return a.wanted;
  return to.finish ?? a.finish;
}

/** The op that adds `copies` of a printing the way the scanner does (Near Mint, English). */
export function addOp(scryfall_id: string, copies: number, finish: Finish, container: string | null, opId: string): CollectionOp {
  return { op_id: opId, kind: "add", scryfall_id, qty: copies, finish: finish === "proxy" ? "nonfoil" : finish, proxy: finish === "proxy", container_id: container };
}

/** The collection row an entry's copies went into (the server's defaults: Near Mint, English, plain). */
export function findRow<R extends Row>(rows: R[], a: Pick<Added, "scryfall_id" | "finish" | "container">): R | undefined {
  const finish = a.finish === "proxy" ? "nonfoil" : a.finish;
  return rows.find(
    (r) =>
      r.scryfall_id === a.scryfall_id &&
      r.finish === finish &&
      r.proxy === (a.finish === "proxy") &&
      (r.container_id ?? null) === a.container &&
      r.condition === "NM" &&
      r.lang === "en" &&
      !r.altered &&
      !r.signed &&
      !r.misprint,
  );
}

/**
 * The ops that turn what an entry added into `fix`. Only the copy count changed: one adjust.
 * Anything else (another printing, finish or box): take this session's copies back out of their
 * row, and add them the new way.
 * `row` is the entry's row (findRow); `newId` makes op ids.
 */
export function planFix(a: Added, fix: Fix, row: Row, newId: () => string): CollectionOp[] {
  // Never take back more than the row still holds (some may have been removed elsewhere).
  const mine = Math.min(a.copies, row.qty);
  const box = boxOf(a, fix);
  const same = fix.scryfall_id === a.scryfall_id && fix.finish === a.finish && box === a.container;
  if (same) {
    const delta = Math.max(fix.copies, 0) - a.copies;
    if (delta === 0) return [];
    return [{ op_id: newId(), kind: "adjust", item_id: row.id, delta: Math.max(delta, -mine) }];
  }
  const ops: CollectionOp[] = [];
  if (mine > 0) ops.push({ op_id: newId(), kind: "adjust", item_id: row.id, delta: -mine });
  if (fix.copies > 0) ops.push(addOp(fix.scryfall_id, fix.copies, fix.finish, box, newId()));
  return ops;
}

/**
 * Move all to another box: the entries to move (their copies are elsewhere and nothing is waiting
 * on them), and how many can't move now (a save or a change still on its way, or one to try again).
 */
export function toMove(added: readonly Added[], container: string | null): { move: Added[]; busy: number; later: Added[] } {
  const elsewhere = added.filter((a) => a.copies > 0 && a.container !== container);
  // A row still waiting for its printing (card first) has nothing saved to move: it's saved into
  // the new box when it settles (`later`).
  const later = elsewhere.filter((a) => a.later?.open);
  const move = elsewhere.filter((a) => !a.pending && !a.checking && !a.later);
  return { move, busy: elsewhere.length - move.length - later.length, later };
}

/**
 * Clear the list: the entries to keep, the ones whose write isn't confirmed (their only record is
 * here, so they stay until saved or given up), and rows still waiting for their printing (card
 * first: not saved yet either). Cleared entries stay in the collection.
 */
export const afterClear = (added: readonly Added[]): Added[] => added.filter((a) => !!a.pending || !!a.checking || !!a.later?.open);
