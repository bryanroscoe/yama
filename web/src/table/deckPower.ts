// Helpers for converting server PowerSummary objects into @yama/core DeckPower and resolving a
// seat's live deck power in its current form.

import { parseDeckPower, type DeckPower, type PlayerState } from "@yama/core";
import type { DeckSummary, PowerSummary } from "../api";
import type { SeatDraft } from "./seats";

/** Convert an API PowerSummary (snake_case) or stored DeckPower (camelCase) into a validated DeckPower. */
export function toDeckPower(raw: PowerSummary | DeckPower | null | undefined): DeckPower | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  if ("power_bracket" in raw || "plays_like" in raw) {
    const p = raw as PowerSummary;
    return parseDeckPower({
      power: p.power,
      margin: p.margin,
      powerBracket: p.power_bracket,
      playsLike: p.plays_like,
      label: p.label,
    });
  }
  return parseDeckPower(raw);
}

/**
 * The computed power of the exact list currently on this seat, if known:
 * - For one of your own decks (`deckId` set), prefers the live `/api/decks` reading once loaded
 *   so restored setups reflect the deck's current version, falling back to the saved `deckPower`
 *   while offline or loading. If `/api/decks` loaded and the deck is gone, returns undefined.
 * - For a friend's public deck or a stock precon, uses the seat's `deckPower`.
 * - For commander-only or custom-typed decks, returns undefined.
 */
export function seatDeckPower(
  seat: Pick<SeatDraft, "deckId" | "deckPower">,
  decks?: DeckSummary[],
): DeckPower | undefined {
  if (seat.deckId) {
    if (decks) {
      const chosen = decks.find((d) => d.id === seat.deckId);
      return chosen ? toDeckPower(chosen.power) : undefined;
    }
    return toDeckPower(seat.deckPower);
  }
  return toDeckPower(seat.deckPower);
}

/**
 * The deck's name for PlayerSheet when it adds information beyond the commander line (e.g. a
 * precon name, a lent deck, or a friend's configuration like "Riders of Rohan (stock)").
 */
export function seatDeckTitle(p: Pick<PlayerState, "deckLabel" | "commanderName" | "partnerName">): string | undefined {
  const label = p.deckLabel?.trim();
  if (!label) return undefined;
  const pair = p.commanderName && p.partnerName ? `${p.commanderName} and ${p.partnerName}` : undefined;
  if (label === p.commanderName || (pair && label === pair)) return undefined;
  return label;
}
