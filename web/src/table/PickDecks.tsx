import { fmtDate, formatDeckPower, type DeckPower } from "@yama/core";
import { useState } from "react";
import type { DeckSummary, GameRow } from "../api";
import { artCredits, ArtPanel } from "../components/ArtPanel";
import { ActionBar, Button, CheckRow, Dialog } from "../components/ui";
import { FAR, lastMet, pickMatch, type MatchDeck, type MatchSeat } from "./deckMatch";
import type { SeatDraft } from "./seats";

/** A seat's line: the deck it keeps, or the one picked for it. */
interface Line {
  /** Null: what the seat already has. */
  pick: MatchDeck | null;
  keep: boolean;
}

const spread = (levels: number[]) => (levels.length > 1 ? Math.max(...levels) - Math.min(...levels) : 0);

const seatHasDeck = (s: SeatDraft) => !!(s.deckId || s.deckLabel || s.commanderName);

/**
 * Whether a seat starts by keeping what it has. A deck of yours, played or lent last time, is
 * drawn again; a friend's own deck stays, and sets the level. A seat with no deck gets one when
 * it's yours or there are two of you; at a bigger table the others bring their own.
 */
export function startsKept(s: SeatDraft, seats: number, me?: string): boolean {
  if (s.deckId) return false;
  return seatHasDeck(s) || (seats > 2 && !(me && s.userId === me));
}

/**
 * Decks for the table: close in power, rested ones first. A ticked line stays as it is while
 * Another match draws the rest again; clearing one that has no pick draws it a deck of yours.
 * Nothing is seated until Use these decks.
 */
export function PickDecks({ seats, powers, decks, all, games, me, onUse, onClose }: {
  seats: SeatDraft[];
  /** Each seat's power as it stands, when known. */
  powers: (DeckPower | undefined)[];
  decks: MatchDeck[];
  /** Every deck of yours: a game is one deck's only when its commanders are no other's. */
  all: DeckSummary[];
  /** Undefined when they couldn't be read: then nothing is said about when a deck was played. */
  games?: GameRow[];
  me?: string;
  onUse: (picks: (DeckSummary | null)[]) => void;
  onClose: () => void;
}) {
  const deal = (lines: Line[], avoid: string[]): Line[] => {
    const plan: MatchSeat[] = lines.map((l, i) => (!l.keep ? null : l.pick ? { deckId: l.pick.deck.id, power: l.pick.power.power } : { deckId: seats[i]!.deckId, power: powers[i]?.power }));
    // Seats holding a deck that can be dealt come first: one left over would still hold a deck now
    // on another seat.
    const first = seats.flatMap((s, i) => (decks.some((d) => d.deck.id === s.deckId) ? [i] : []));
    const drawn = pickMatch(plan, decks, { avoid, first });
    // No deck left for a seat: it goes back to bringing its own.
    return lines.map((l, i) => (l.keep ? l : { pick: drawn[i]!, keep: !drawn[i] }));
  };
  const levelsOf = (now: Line[]) => now.flatMap((l, i) => (l.pick?.power ?? powers[i])?.power ?? []);
  const apartIn = (now: Line[]) => spread(levelsOf(now));
  const [lines, setLines] = useState<Line[]>(() => {
    // Opening again after a game shouldn't offer the same decks.
    const now = seats.flatMap((s) => (s.deckId ? [s.deckId] : []));
    return deal(seats.map((s) => ({ pick: null, keep: startsKept(s, seats.length, me) })), now);
  });
  const shown = lines.map((l, i) => {
    const s = seats[i]!;
    const d = l.pick?.deck;
    return {
      who: s.name.trim() || `Player ${i + 1}`,
      deck: d?.name ?? s.deckLabel ?? s.commanderName,
      art: d ? (d.commander_image ?? undefined) : s.art,
      artist: d ? (d.commander_artist ?? undefined) : s.artist,
      power: l.pick?.power ?? powers[i],
    };
  });
  const levels = levelsOf(lines);
  const apart = spread(levels);
  const pair = lines.length === 2 && lines[0]!.pick && lines[1]!.pick ? lastMet(lines[0]!.pick.deck, lines[1]!.pick.deck, all, games, me) : null;
  const open = lines.some((l) => !l.keep);
  // Every deck of yours is at the table and a seat still has none: say why it can't be lent one.
  const out = lines.some((l) => !l.pick) && lines.filter((l) => l.pick).length >= decks.length;
  const credits = shown.filter((s) => s.art).map((s) => s.artist);
  return (
    <Dialog title="Pick decks" onClose={onClose}>
      <div className="stack pick-decks">
        <ul className="pick-decks-lines">
          {lines.map((l, i) => {
            const s = shown[i]!;
            const last = l.pick && games && (l.pick.last ? `last played ${fmtDate(l.pick.last, { year: false })}` : l.pick.deck.games ? "not played lately" : "no games recorded");
            return (
              <li key={seats[i]!.draftId ?? i}>
                <ArtPanel className="seat-row-art" art={s.art} artist={s.artist} wash="left" empty={!s.deck} credit={false}>
                  <span className="seat-row-text">
                    <span className="seat-row-n">{s.who}</span>
                    <span className="seat-row-name pick-decks-name">{s.deck || "Their own deck"}</span>
                    <span className="seat-row-what">{[s.power && formatDeckPower(s.power), last].filter(Boolean).join(", ")}</span>
                  </span>
                </ArtPanel>
                <CheckRow
                  className="check-row"
                  checked={l.keep}
                  aria-label={s.deck ? `Keep ${s.deck} for ${s.who}` : `${s.who} brings their own deck`}
                  onChange={(e) => {
                    const keep = e.target.checked;
                    setLines((now) => {
                      const next = now.map((x, j) => (j === i ? { ...x, keep } : x));
                      if (keep || l.pick) return next;
                      // A deck that was the seat's own gives way to one of yours at once. The rest
                      // stay, unless nothing comes near them: then the ones not kept are drawn again.
                      const one = deal(next.map((x, j) => (j === i ? x : { ...x, keep: true })), []).map((x, j) => (j === i ? x : next[j]!));
                      return apartIn(one) > FAR + 1e-9 ? deal(next, []) : one;
                    });
                  }}
                >
                  {s.deck ? "Keep" : "Own deck"}
                </CheckRow>
              </li>
            );
          })}
        </ul>
        <p className="small dim pick-decks-note" role="status">
          {levels.length < 2 ? "" : apart > FAR + 1e-9 ? `${apart.toFixed(1)} apart in power, so not an even match.` : `Within ${Math.max(apart, 0.1).toFixed(1)} of each other in power.`}
          {pair && ` These two last met ${fmtDate(pair.at, { year: false })}${pair.winner ? `, and ${pair.winner} won` : ""}.`}
          {out && " No other deck of yours is ready to lend."}
        </p>
        <ActionBar>
          <Button variant="primary" onClick={() => onUse(lines.map((l) => l.pick?.deck ?? null))}>Use these decks</Button>
          <Button disabled={!open} onClick={() => setLines((now) => deal(now, now.flatMap((l) => (l.pick && !l.keep ? [l.pick.deck.id] : []))))}>Another match</Button>
        </ActionBar>
        {credits.length > 0 && <p className="small dim pick-decks-note">{artCredits(credits)}</p>}
      </div>
    </Dialog>
  );
}
