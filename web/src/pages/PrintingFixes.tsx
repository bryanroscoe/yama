// Printings checked while scanning (Bryan, 5 Dec 2026: "If a printing is missing, or it's an extra
// printing or wrong printing, we need to have the ability, by the time I finish the scanning, to
// correct all the wrong printings"). With Read printings on, Scan this box, Check this deck and
// Scan this deck read each card's printing as the collection scanner does, and the cards are
// compared with the copies Yama has filed in the box (or the deck's box) by printing (boxCheck.ts).
// A copy filed as another printing is listed here with its fix: swap it with the copy of the
// scanned printing Yama has filed elsewhere, or file it as the printing scanned.

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef, useState } from "react";
import { api, type CollectionItem, type Container, type Printing } from "../api";
import { ActionBar, Button, ErrorText, Loading } from "../components/ui";
import { opIds, printingLabel } from "./collectionEdit";
import { plural } from "@yama/core";
import type { ScanCandidate } from "../scanner";
import { addCard, deviceFlag, fixCard, newKey, removeCard, sameCard, setDeviceFlag, setPrinting, type ScanDraft, type ScannedPrinting } from "../decks/deckScan";
import { checkBox, copyShort, fixOps, printingShort, type BoxLine, type Op, type WrongPrinting } from "./boxCheck";
import "./printingFixes.css";

/** Read printings, per device, on unless turned off: the same switch on every page that has it. */
export const READ_PRINTINGS = "yama.scan.readPrintings";
export const readPrintingsOn = (): boolean => deviceFlag(READ_PRINTINGS, true);
export const setReadPrintings = (on: boolean): void => setDeviceFlag(READ_PRINTINGS, on);

/** Ops in one request: the server's MAX_OPS. */
const OPS_PER_REQUEST = 500;

/** Send collection ops, 500 a request; each keeps its id, so a retry after a part went through applies nothing twice. */
export async function postOps(ops: Op[]): Promise<void> {
  for (let i = 0; i < ops.length; i += OPS_PER_REQUEST) await api("/api/collection/ops", { method: "POST", json: ops.slice(i, i + OPS_PER_REQUEST) });
}

/** What the collection's pages read again after a change. */
export const refreshCollection = (qc: ReturnType<typeof useQueryClient>) =>
  qc.invalidateQueries({ predicate: (q) => String(q.queryKey[0]).startsWith("collection") || ["containers", "decks", "deck"].includes(String(q.queryKey[0])) });

/**
 * The printing of a card the scanner filed, when it settled one: read from the card, picked, or
 * settled by its look. Not one filed as the dearest of printings it couldn't tell apart (Tie by
 * price): that's a guess, and the card counts by name.
 */
export function scannedPrinting(card: ScanCandidate): ScannedPrinting | undefined {
  if (!card.scryfall_id || !card.set || !card.number || card.byPrice || card.inferredPrinting) return undefined;
  return { scryfall_id: card.scryfall_id, set: card.set, number: card.number, ...(card.finishes?.length ? { finishes: card.finishes } : {}), ...(card.lang ? { lang: card.lang } : {}) };
}

/**
 * The scanner's callbacks for a page whose scan is a draft of cards: each card accepted goes in
 * (one entry per copy, with its printing when `printings`), Undo takes those entries back out, and
 * Wrong printing changes their printing. `added` is told each card after it goes in.
 */
export function useDraftFiling<D extends ScanDraft>(
  setDraft: (next: (d: D) => D) => void,
  printings: boolean,
  added?: (next: (d: D) => D, card: ScanCandidate) => void,
) {
  const filed = useRef(new WeakMap<ScanCandidate, string[]>());
  return {
    onAccept: (card: ScanCandidate, copies = 1) => {
      const keys = Array.from({ length: Math.max(1, copies) }, () => newKey());
      filed.current.set(card, keys);
      const printing = printings ? scannedPrinting(card) : undefined;
      const next = (d: D) => keys.reduce((x, key) => addCard(x, card.name, { key, ...(printing ? { printing } : {}) }), d);
      if (added) added(next, card);
      else setDraft(next);
    },
    onUndo: async (card: ScanCandidate) => {
      const keys = filed.current.get(card) ?? [];
      setDraft((d) => keys.reduce((x, k) => removeCard(x, k), d));
    },
    onCorrect: async (was: ScanCandidate, to: ScanCandidate): Promise<"changed" | "kept"> => {
      const keys = filed.current.get(was) ?? [];
      const same = !!was.scryfall_id && was.scryfall_id === to.scryfall_id && sameCard(was.name, to.name);
      filed.current.set(to, keys);
      const printing = printings ? scannedPrinting(to) : undefined;
      setDraft((d) =>
        keys.reduce((x, k) => {
          const card = x.cards.find((c) => c.key === k);
          const named = card && !sameCard(card.name, to.name) ? fixCard(x, k, to.name) : x;
          return setPrinting(named, k, printing ?? null);
        }, d),
      );
      return same ? "kept" : "changed";
    },
  };
}

export type DraftFiling = ReturnType<typeof useDraftFiling>;

/**
 * Pick a scanned card's printing by hand: one the scanner couldn't read, or read wrong. "Not sure"
 * forgets it, and the card counts by name only.
 */
export function PrintingChoice({ name, chosen, onPick }: { name: string; chosen: string | null; onPick: (p: ScannedPrinting | null) => void }) {
  const [open, setOpen] = useState(false);
  const printings = useQuery({
    queryKey: ["printings-named", name],
    queryFn: ({ signal }) => api<{ printings: Printing[] }>(`/api/scan/printings?name=${encodeURIComponent(name)}`, { signal }).then((r) => r.printings),
    staleTime: 60 * 60 * 1000,
    enabled: open,
  });
  if (!open) {
    return (
      <Button variant="outline" size="small" onClick={() => setOpen(true)}>
        {chosen ? "Wrong printing" : "Pick its printing"}
      </Button>
    );
  }
  return (
    <div className="stack printing-choice">
      <span className="small dim">Which printing is it?</span>
      {printings.isPending && <Loading small>Finding the printings…</Loading>}
      <ErrorText error={printings.error} />
      <ul className="printing-choice-list">
        {printings.data?.map((p) => (
          <li key={p.scryfall_id}>
            <Button
              size="small"
              variant={p.scryfall_id === chosen ? "primary" : "quiet"}
              aria-pressed={p.scryfall_id === chosen}
              onClick={() => onPick({ scryfall_id: p.scryfall_id, set: p.set_code, number: p.collector_number, ...(p.finishes.length ? { finishes: p.finishes } : {}), lang: p.lang })}
            >
              {printingLabel(p)}
              {p.released_at ? `, ${p.released_at.slice(0, 4)}` : ""}
            </Button>
          </li>
        ))}
      </ul>
      {chosen && <Button size="small" variant="quiet" onClick={() => onPick(null)}>Not sure: count it by name</Button>}
    </div>
  );
}

/** The Read printings switch, for Scan settings and the page. */
export function ReadPrintingsSetting({ on, onChange, where }: { on: boolean; onChange: (on: boolean) => void; where: string }) {
  return (
    <label className="scan-keep">
      <input type="checkbox" checked={on} onChange={(e) => onChange(e.target.checked)} />
      <span>
        <strong>Read printings.</strong> Read each card's set and number too, and say when Yama has it in {where} as another printing, with the fix. Slower: a card waits until its printing is read or tapped. Off: cards count by name only.
      </span>
    </label>
  );
}

/** One wrong printing, in words. */
function wrongText(name: string, w: WrongPrinting): string {
  return `${name}: the card is ${printingShort(w.scanned)}; Yama has it here as ${copyShort(w.row)}${w.swap ? ` and ${copyShort(w.swap.row)} in ${w.swap.from}` : ""}.`;
}

/** The fix's button words. */
const fixLabel = (w: WrongPrinting) => (w.swap ? `Swap with ${w.swap.from}` : `File as ${printingShort(w.scanned)}`);

/**
 * The copies filed as another printing, each with its fix, and Fix all. `onFix` sends the ops and
 * says what was done.
 */
export function WrongPrintings({ lines, onFix, busy, heading = "Wrong printing in Yama" }: { lines: BoxLine[]; onFix: (wrong: WrongPrinting[], said: string) => void; busy: boolean; heading?: string }) {
  const all = lines.flatMap((l) => l.wrong.map((w, i) => ({ line: l, w, key: `${l.key}:${i}` })));
  if (!all.length) return null;
  const fixAll = () => {
    const swaps = all.filter((x) => x.w.swap).length;
    const reprints = all.length - swaps;
    onFix(all.map((x) => x.w), `Fixed ${plural(all.length, "printing")}${swaps && reprints ? ` (${swaps} swapped, ${reprints} changed)` : swaps ? ", swapping each with where Yama had it" : ""}.`);
  };
  return (
    <section className="stack printing-fixes" aria-label={heading}>
      <div className="row">
        <h2>{heading}: {all.length}</h2>
        {all.length > 1 && <Button size="small" variant="primary" disabled={busy} onClick={fixAll}>Fix all</Button>}
      </div>
      <ul className="deck-scan-plain printing-fixes-list">
        {all.map(({ line, w, key }) => (
          <li key={key}>
            <span>{wrongText(line.name, w)}</span>
            <ActionBar as="span">
              <Button size="small" variant="outline" disabled={busy} onClick={() => onFix([w], w.swap ? `Swapped ${line.name}: ${copyShort(w.swap.row)} is filed here now, ${copyShort(w.row)} in ${w.swap.from}.` : `${line.name} here is filed as ${printingShort(w.scanned)} now.`)}>
                {fixLabel(w)}
              </Button>
              {w.swap && (
                <Button size="small" variant="quiet" disabled={busy} onClick={() => onFix([{ scanned: w.scanned, row: w.row }], `${line.name} here is filed as ${printingShort(w.scanned)} now.`)}>
                  Just change it here
                </Button>
              )}
            </ActionBar>
          </li>
        ))}
      </ul>
      <p className="small dim">
        Swap: Yama had the two copies the wrong way round, so each goes where the other is filed, keeping its own price paid and condition. Otherwise the copy here changes printing.
      </p>
    </section>
  );
}

/** Send the fixes for wrong printings, with op ids kept until the server has them. */
export function useFixPrintings(onDone: (said: string) => void) {
  const qc = useQueryClient();
  const [ids] = useState(() => opIds());
  const send = useMutation({
    mutationFn: ({ ops }: { ops: Op[]; said: string }) => postOps(ops),
    // Pending until the collection is read again, so the fix's button can't be tapped twice
    // against the list from before it (a second tap would split off another copy).
    onSuccess: (_, { said }) => {
      ids.saved();
      onDone(said);
      return refreshCollection(qc);
    },
  });
  return {
    fix: (wrong: WrongPrinting[], said: string) => send.mutate({ ops: fixOps(wrong, ids.idFor), said }),
    send,
    ids,
  };
}

/**
 * A deck's printings against its box in the collection (Check this deck, Scan this deck): the cards
 * scanned with their printing read are compared with the copies Yama has filed in the deck's box,
 * and copies filed there as another printing are listed with their fix. Nothing without a box.
 */
export function DeckBoxPrintings({ boxId, cards, reading, deckName }: { boxId: string | null; cards: ScanDraft["cards"]; reading: boolean; deckName: string }) {
  const containers = useQuery({ queryKey: ["containers"], queryFn: ({ signal }) => api<Container[]>("/api/containers", { signal }), enabled: !!boxId });
  const items = useQuery({ queryKey: ["collection", "box-check"], queryFn: ({ signal }) => api<CollectionItem[]>("/api/collection", { signal }), enabled: !!boxId });
  const [done, setDone] = useState<string | null>(null);
  const { fix, send } = useFixPrintings(setDone);
  const read = cards.filter((c) => c.printing).length;
  const lines = useMemo(
    () => (boxId && items.data && containers.data && read ? checkBox(boxId, true, cards, items.data, containers.data).lines : []),
    [boxId, items.data, containers.data, cards, read],
  );
  if (!boxId) return null;
  const wrong = lines.reduce((n, l) => n + l.wrong.length, 0);
  return (
    <div className="stack">
      {done && <p className="coll-done" role="status">{done} <Button variant="quiet" size="small" onClick={() => setDone(null)}>OK</Button></p>}
      <ErrorText error={send.error ?? items.error ?? containers.error} />
      <WrongPrintings lines={lines} busy={send.isPending} onFix={(w, said) => { setDone(null); fix(w, said); }} heading={`Wrong printing in ${deckName}'s box`} />
      {read > 0 && wrong === 0 && items.data && containers.data && (
        <p className="small deck-scan-good">Printings: every card read so far is filed in {deckName}'s box as its own printing (or isn't filed there).</p>
      )}
      {!reading && read === 0 && cards.length > 0 && (
        <p className="small dim">Turn on Read printings in Scan settings to check the printings Yama has filed in {deckName}'s box.</p>
      )}
    </div>
  );
}
