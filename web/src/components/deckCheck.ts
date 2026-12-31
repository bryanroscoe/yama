// Pure helpers for the deck page's Commander Spellbook check: what the status line says, how
// often to ask again, and how its dates read. Kept apart from the components so they're tested
// without a browser.

import type { DeckCheck } from "../api";
import { fmtWhen, gameChangerFloorText } from "@yama/core";

/** What Yama sends where, said wherever a check can start. */
export const SENDS_LIST = "Yama sends this deck's card list (commander and main deck) to Commander Spellbook after each save, for the card flags and combos used in the suggestion.";

/** The ordinary deck-building limits, not a complete assessment of a deck's bracket.
 *  Pass card names to account for Permanent Fast Mana; a plain count falls back to count caps. */
export function gameChangerFloor(cardsOrCount: readonly string[] | number): string {
  if (typeof cardsOrCount !== "number") return gameChangerFloorText(cardsOrCount);
  const count = cardsOrCount;
  if (count === 0) return "No Game Changers. That alone doesn't establish a bracket: speed, consistency and combos still matter.";
  if (count <= 3) return `${count} Game ${count === 1 ? "Changer" : "Changers"}: within Bracket 3's limit if none are Permanent Fast Mana, but the deck may belong higher.`;
  if (count <= 6) return `${count} Game Changers: within Bracket 4's limit of six (up to three Permanent Fast Mana), so Bracket 4 or 5 under the usual guidelines.`;
  return `${count} Game Changers: above Bracket 4's limit of six, so Bracket 5 (Unlimited) under the usual guidelines.`;
}

/** Whether Spellbook counted the commander as a combo piece in this check. It started to on
 * 30 December 2026; Yama has read its new answers since the 31st. */
export function commanderAsPiece(checkedAt: string): string {
  return checkedAt < "2026-12-31"
    ? "Commander Spellbook counted your commander as always available when it made this check, so it isn't counted as a combo piece."
    : "Your commander counts as a combo piece, though people disagree on that: your commander and two more cards show as arguably two-card.";
}

const RAW_TAG_BRACKET: Record<string, number> = { E: 2, C: 2, O: 2, P: 3, S: 3, R: 4, 3: 3, 4: 4, 5: 5 };

/** Tags are 3, 4 and 5 for Spellbook's verdicts, E when they ask for nothing, and the letters
 * Spellbook itself sent on checks from before 30 December 2026.
 * E is a fallback, not proof of Exhibition intent. Handle it before the numeric
 * field so old cached E/1 responses also show Yama's provisional Battlecruiser starting point. */
export function estimateValue(tag: string, bracket: number | null): { value: string; sub: (label: string) => string } {
  if (tag === "E") {
    if (bracket == null || bracket <= 2) return { value: "2", sub: () => "Battlecruiser starting point, confirm speed and intent" };
    if (bracket >= 3 && bracket <= 5) return { value: String(bracket), sub: () => "From Commander Spellbook's signals and December 2026 rules" };
    return { value: "Unknown", sub: () => `Commander Spellbook answered with a tag Yama doesn't know yet ("${tag}")` };
  }
  if (tag in RAW_TAG_BRACKET && bracket != null && bracket >= 2 && bracket <= 5) {
    const signals = (label: string) => (/^\d$/.test(tag) ? "signals" : `"${label}" signals`);
    const raised = bracket > (RAW_TAG_BRACKET[tag] ?? bracket);
    return {
      value: String(bracket),
      sub: (label) => `From Commander Spellbook's ${signals(label)}${raised ? " and December 2026 rules" : ""}`,
    };
  }
  if (tag === "B") return { value: "Banned", sub: () => "A card is banned in Commander" };
  return { value: "Unknown", sub: () => `Commander Spellbook answered with a tag Yama doesn't know yet ("${tag}")` };
}

/** The starting suggestion as a number, 2-5, when the check gives one (E is the provisional
 *  Battlecruiser starting point); null for a banned card or a tag Yama doesn't know. */
export function suggestedBracket(tag: string, bracket: number | null): number | null {
  const v = Number(estimateValue(tag, bracket).value);
  return Number.isInteger(v) ? v : null;
}

export function estimateExplanation(tag: string, bracket: number | null = null): string {
  if (tag === "E" && (bracket == null || bracket <= 2)) {
    return "Start with Battlecruiser (2): the card-list check found no signals that suggest a higher bracket among the cards it recognized. This doesn't prove the deck's power or speed. Exhibition (1) is for decks deliberately built around theme over power, so Yama never assigns it automatically. A highly tuned deck may still belong above Battlecruiser without any Game Changers.";
  }
  if (tag === "B") return "The card-list check found a card banned in Commander. Review it before choosing a bracket; a bracket doesn't override card legality.";
  if (!(tag in RAW_TAG_BRACKET)) return "The card-list check returned a result Yama can't interpret yet. No starting bracket is available from this check; use the bracket guide and review the deck before declaring one.";
  return "This starting suggestion uses the Game Changers (including Permanent Fast Mana), mass land denial, extra turns and known two-card combos found by Commander Spellbook under Wizards' December 2026 rules. Confirm how early and consistently the deck can win before choosing your bracket. Yama never assigns Exhibition (1) automatically, and only suggests Unlimited (5) when card-list signals exceed Bracket 4's limits: choose it yourself for cEDH or other no-holds-barred builds under those counts.";
}

/** How soon to ask about a check again: every few seconds while a try is due or running, then
 *  just after a failed try's pause ends (at most every 15 minutes), else not at all. */
export function pollAfter(c: DeckCheck | undefined, now = Date.now()): number | false {
  if (!c) return false;
  if (c.pending) return 3000;
  if (c.retrying && c.next_try_at) {
    const wait = new Date(c.next_try_at).getTime() - now + 2000;
    return Number.isNaN(wait) ? 60_000 : Math.min(Math.max(wait, 5000), 15 * 60_000);
  }
  return false;
}

/** The line under the bracket pair: why there's no fresh answer, when that's the case. The
 *  error comes before "checking", so a failing check never reads as one about to answer. */
export function checkStatus(c: DeckCheck | undefined, now = new Date()): string | null {
  if (!c) return null;
  const failed = c.result ? "The last re-check failed" : "Couldn't check";
  if (!c.enabled) return "Outside checks are off on this server.";
  if (c.archived) return "This deck is archived, so Commander Spellbook isn't asked about it.";
  if (c.error && c.gave_up) return `${failed}: ${c.error}. Stopped trying until you ask again.`;
  if (c.error && c.retrying && c.next_try_at) return `${failed}: ${c.error}. Trying again at ${fmtWhen(c.next_try_at, now)}.`;
  if (c.error && c.pending) return `${failed}: ${c.error}. Trying again now.`;
  if (c.pending) return c.result ? "Checking again with Commander Spellbook." : "Checking with Commander Spellbook. This takes a few seconds after a save.";
  if (!c.result && !c.requested_at) return "Not checked yet.";
  return null;
}
