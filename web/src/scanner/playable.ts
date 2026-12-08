// Which scanned cards see play in Commander (Bryan, 16 Nov 2026: "It'd be great to have those
// flagged"), so a playable card stands out from bulk while scanning, and which are on the Reserve
// List (8 Dec 2026), so a card Wizards won't reprint does too. Read from the offline card
// list the scanner already keeps (its Game Changer and Reserve List flags and each card's rating
// mark), on the device, with no request per card.
//
// Since 8 Dec 2026 the tag is Yama's card rating (server rating/, docs/card-rating.md) in place of
// the raw EDHREC rank's Staple and Played: Top, Strong or Playable by how much players want the
// card in the decks that can run it, Looks playable for a new card whose rank, read for its age,
// points into the top 5,000, and Not out yet for a card from a set still to come. Game Changer
// stays its own mark (Bryan's decision 2).

import { useEffect, useState } from "react";
import type { RatingMark } from "../api";
import { TIER_WORD } from "../components/RatingMark";
import { offlineCard } from "../offline/cards";

export interface Playability {
  /** Scryfall's EDHREC rank: 1 is the card in the most Commander decks. Null when unranked. */
  rank: number | null;
  /** On the Game Changer list; null when the saved card list doesn't carry the flags. */
  gameChanger: boolean | null;
  /** On the Reserve List (Wizards won't reprint it); null when the saved list doesn't carry the flags. */
  reserved?: boolean | null;
  /** The card's rating; null when it has none, or the saved list predates ratings. */
  mark?: RatingMark | null;
}

export type PlayTag = "game-changer" | "top" | "strong" | "playable" | "looks-playable" | "not-out";

/** The one tag a card's tile wears, strongest first; null for a card rated under Playable. */
export function playTag(p: Playability | null | undefined): PlayTag | null {
  if (!p) return null;
  if (p.gameChanger) return "game-changer";
  const m = p.mark;
  if (!m) return null;
  if (m.status === "prerelease") return "not-out";
  if (m.tier) return m.tier;
  if (m.looks_playable) return "looks-playable";
  return null;
}

export const PLAY_WORD: Record<PlayTag, string> = {
  "game-changer": "Game Changer",
  ...TIER_WORD,
  "looks-playable": "Looks playable",
  "not-out": "Not out yet",
};

/** The sentence under the card: why it rates as it does, in words. Null with nothing to say. */
export function playLine(p: Playability | null | undefined): string | null {
  if (!p) return null;
  const gc = p.gameChanger ? "On the Game Changer list." : null;
  return [gc, p.mark?.why || null].filter(Boolean).join(" ") || null;
}

const known = new Map<string, Promise<Playability | null>>();

/** One card's playability from the saved card list; null when the list or the card isn't there. */
export function playabilityOf(oracleId: string): Promise<Playability | null> {
  let p = known.get(oracleId);
  if (!p) {
    p = offlineCard(oracleId).then(
      (c) => (c ? { rank: c.edhrec_rank ?? null, gameChanger: c.game_changer ?? null, reserved: c.reserved ?? null, mark: c.rating ?? null } : null),
      () => null,
    );
    // A miss (no saved list yet) is asked again next time, rather than remembered.
    void p.then((v) => {
      if (!v) known.delete(oracleId);
    });
    known.set(oracleId, p);
  }
  return p;
}

/** Playability for each oracle id given, filled in as the saved list answers. */
export function usePlayability(ids: readonly (string | null | undefined)[]): ReadonlyMap<string, Playability> {
  const [found, setFound] = useState<ReadonlyMap<string, Playability>>(() => new Map());
  const key = [...new Set(ids.filter((x): x is string => !!x))].sort().join(",");
  useEffect(() => {
    let live = true;
    for (const id of key ? key.split(",") : []) {
      if (found.has(id)) continue;
      void playabilityOf(id).then((p) => {
        if (live && p) setFound((m) => (m.has(id) ? m : new Map(m).set(id, p)));
      });
    }
    return () => {
      live = false;
    };
    // `found` is read to skip what's known; asking again on its change would loop.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return found;
}

/** Remember a card's playability without asking the saved list: the scanner's dev page only. */
export function rememberPlayability(oracleId: string, p: Playability) {
  known.set(oracleId, Promise.resolve(p));
}
