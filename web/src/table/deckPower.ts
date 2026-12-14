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
 * Reconcile a restored setup seat backed by one of your saved decks (`seat.deckId`) against the
 * live `/api/decks` list before starting a game:
 * - If `/api/decks` loaded and the deck is gone/archived, drops `deckId`, `deckVersionId`, and `deckPower`.
 * - If the deck was edited to a new `current_version_id`, advances `deckVersionId` and `deckPower`
 *   AND reconciles commanders/colors/art whenever the saved commanders no longer match the current
 *   list's commanders (so the new deck version is never paired with the old version's commander).
 */
export async function reconcileRestoredSeat(
  seat: SeatDraft,
  decks: DeckSummary[] | undefined,
  meId: string | undefined,
  resolveCommanders: (d: DeckSummary) => Promise<Partial<SeatDraft> | null>,
): Promise<SeatDraft> {
  if (!seat.deckId) {
    return { ...seat, deckPower: toDeckPower(seat.deckPower) };
  }
  if (!decks) {
    return { ...seat, deckPower: toDeckPower(seat.deckPower) };
  }
  const chosen = decks.find((d) => d.id === seat.deckId);
  if (!chosen) {
    return { ...seat, deckId: undefined, deckVersionId: undefined, deckPower: undefined, commanderChoices: undefined };
  }
  const versionChanged = chosen.current_version_id !== seat.deckVersionId;
  const savedCmdrs = [seat.commanderName, seat.partnerName].map((n) => n?.trim() ?? "").filter(Boolean);
  const prevChoices = seat.commanderChoices ?? [];
  const choicesChanged =
    versionChanged &&
    (prevChoices.length !== (chosen.commanders.length > 1 ? chosen.commanders.length : 0) ||
      (chosen.commanders.length > 1 && chosen.commanders.some((c, i) => prevChoices[i] !== c)));
  const commandersChanged =
    versionChanged &&
    (savedCmdrs.length === 0 ||
      !savedCmdrs.every((n) => chosen.commanders.includes(n)) ||
      (chosen.commanders.length === 2 && savedCmdrs.length === 1 && !prevChoices.length));

  let cmdrPatch: Partial<SeatDraft> = {};
  if (commandersChanged) {
    const resolved = chosen.commanders.length ? await resolveCommanders(chosen) : null;
    cmdrPatch = resolved ?? {
      commanderName: chosen.commanders[0] ?? "",
      partnerName: undefined,
      partnerArt: undefined,
      partnerArtist: undefined,
      partnerIdentity: undefined,
      ownIdentity: undefined,
      pairs: undefined,
      pairsWith: undefined,
      pairScope: undefined,
      colorIdentity: chosen.color_identity,
      art: chosen.commander_image ?? undefined,
      artist: chosen.commander_artist ?? undefined,
      commanderChoices: chosen.commanders.length > 1 ? chosen.commanders : undefined,
    };
  } else if (choicesChanged) {
    const resolved = chosen.commanders.length > 1 ? await resolveCommanders(chosen) : null;
    if (resolved?.partnerName) {
      cmdrPatch = resolved;
    } else {
      cmdrPatch = {
        colorIdentity: chosen.color_identity,
        commanderChoices: chosen.commanders.length > 1 ? chosen.commanders : undefined,
      };
    }
  } else if (versionChanged) {
    cmdrPatch = { colorIdentity: chosen.color_identity };
  }

  return {
    ...seat,
    ...cmdrPatch,
    deckVersionId: chosen.current_version_id ?? undefined,
    preconId: undefined,
    deckLabel: meId && seat.userId === meId ? undefined : chosen.name,
    deckPower: toDeckPower(chosen.power),
  };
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
