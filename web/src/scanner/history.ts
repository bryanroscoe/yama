// A scanned card's printing history (8 Dec 2026), for its large sheet: how many printings, the
// first, the last and one announced (server/src/cards/history.rs). Asked once when a card's sheet
// opens, never per tile, and kept for the session; offline it says nothing, and the Reserve List
// mark still shows from the saved card list (playable.ts).

import { useEffect, useState } from "react";
import { api, type CardDetail, type PrintingHistory } from "../api";

export interface CardFacts {
  history: PrintingHistory | null;
  /** The server's Reserve List flag, for a saved list that doesn't carry the flags yet. */
  reserved: boolean | null;
}

const known = new Map<string, Promise<CardFacts | null>>();

/** One card's facts from the server; null when it can't be asked (offline), asked again next time. */
export function cardFacts(oracleId: string): Promise<CardFacts | null> {
  let p = known.get(oracleId);
  if (!p) {
    p = api<CardDetail>(`/api/cards/${encodeURIComponent(oracleId)}`).then(
      (d) => ({ history: d.printing_history ?? null, reserved: d.card.reserved ?? null }),
      () => null,
    );
    void p.then((v) => {
      if (!v) known.delete(oracleId);
    });
    known.set(oracleId, p);
  }
  return p;
}

/** The facts for the card on a sheet, once the server answers; null until then, or without one. */
export function useCardFacts(oracleId: string | null | undefined): CardFacts | null {
  const [found, setFound] = useState<{ id: string; facts: CardFacts } | null>(null);
  useEffect(() => {
    if (!oracleId) return;
    let live = true;
    void cardFacts(oracleId).then((facts) => {
      if (live && facts) setFound({ id: oracleId, facts });
    });
    return () => {
      live = false;
    };
  }, [oracleId]);
  return found && found.id === oracleId ? found.facts : null;
}
