// "Pick decks" on the life counter's setup page: decks of yours for the seats that need one, close
// to each other in Yama's power level, leaning to the ones that haven't been out for a while
// (Bryan plays mostly one on one and lends the other deck, 45 decks deep, 31 Dec 2026).

import type { DeckPower } from "@yama/core";
import type { DeckSummary, GameRow } from "../api";
import { toDeckPower } from "./deckPower";
import { splitPair } from "./logEdit";
import { fold } from "./playedDecks";
import type { SeatDraft } from "./seats";

export interface MatchDeck {
  deck: DeckSummary;
  power: DeckPower;
  /** When it was last at a table, by the games this account can see; null when none is known. */
  last: string | null;
}

/** Decks this far apart are called close; past the power level's own margin they aren't. */
export const CLOSE = 0.4;
export const FAR = 0.7;
/** After this many days a deck is as rested as it gets. */
const RESTED_DAYS = 60;
/** A list this short is still being built, not a deck with a slot open. */
const FEWEST_CARDS = 95;
/** The share of a deck's cards, proxies included, that says it's built; for accounts that record copies. */
const BUILT = 0.8;

const sameCards = (a: string[], b: string[]) => a.length === b.length && a.every((n) => b.includes(n));

/**
 * Which seat of a game held this deck of yours: its own version, its name on a seat you lent it to,
 * or its commanders when no other deck of yours has them. A saved version on another account's
 * seat, or a stock precon's, is a deck of theirs whatever it's called; the server keeps no version
 * for a deck lent to an account. Two commanders are saved as the seat's label, so a lent pair is
 * known by them; a lone commander on someone else's seat says too little.
 */
function seatOf(deck: DeckSummary, decks: DeckSummary[], g: GameRow, me?: string): GameRow["seats"][number] | undefined {
  const alone = !decks.some((d) => d.id !== deck.id && !d.parent_id && sameCards(d.commanders, deck.commanders));
  return g.seats.find((s) => {
    if (s.ai_kind) return false;
    if (s.deck_version_id && s.deck_version_id === deck.current_version_id) return true;
    const mine = !!me && s.user_id === me;
    if (!mine && (s.precon_id || (s.user_id && s.deck_version_id))) return false;
    const { commander, partner } = splitPair(s);
    const led = [commander, partner].filter((c): c is string => !!c);
    if (s.deck_label && fold(s.deck_label) === fold(deck.name)) return true;
    return alone && sameCards(led, deck.commanders) && (mine || led.length === 2);
  });
}

/** The newest finished game a deck sat at. */
function lastPlayed(deck: DeckSummary, decks: DeckSummary[], games: GameRow[], me?: string): string | null {
  let last: string | null = null;
  for (const g of games) if (g.status === "finished" && (!last || g.started_at > last) && seatOf(deck, decks, g, me)) last = g.started_at;
  return last;
}

/**
 * The decks that can be picked: your Commander decks as built (not their other configurations, nor
 * a deck only planned or mostly missing), with a whole list and a power level to compare by.
 */
export function matchDecks(decks: DeckSummary[] | undefined, games: GameRow[] | undefined, me?: string): MatchDeck[] {
  const copies = (d: DeckSummary) => (d.owned ?? 0) + (d.proxies ?? 0);
  const records = (decks ?? []).some((d) => copies(d) > 0);
  return (decks ?? []).flatMap((deck) => {
    if (records && copies(deck) < BUILT * deck.card_count) return [];
    const power = toDeckPower(deck.power);
    if (deck.parent_id || deck.format !== "commander" || deck.acquisition_status === "planned" || deck.card_count < FEWEST_CARDS || !deck.commanders.length || !power) return [];
    return [{ deck, power, last: lastPlayed(deck, decks ?? [], games ?? [], me) }];
  });
}

/** A seat to find a deck for (null), or one that keeps what it has, with its power when known. */
export type MatchSeat = null | { deckId?: string; power?: number };

const days = (since: string | null, now: number) => (since ? Math.max(0, (now - Date.parse(since)) / 86_400_000) : RESTED_DAYS);

/** One of the decks at random, a rested one likelier: a deck out last night comes up seldom. */
function draw(from: MatchDeck[], now: number, random: () => number): MatchDeck {
  const weights = from.map((d) => (Math.min(days(d.last, now), RESTED_DAYS) + 1) ** 2);
  let at = random() * weights.reduce((a, b) => a + b, 0);
  for (let i = 0; i < from.length; i++) {
    at -= weights[i]!;
    if (at < 0) return from[i]!;
  }
  return from[from.length - 1]!;
}

/**
 * A deck for each open seat (null for a seat that keeps its own, and for one left when your decks
 * run out). The seats that keep a deck set the level when their power is known. Otherwise the
 * first deck drawn does, and only one with company near its level is drawn while there is any, so
 * a deck far above the rest never forces a lopsided game. `avoid` names the decks just shown, left
 * out while there are others as close.
 */
export function pickMatch(seats: MatchSeat[], decks: MatchDeck[], { avoid = [], now = Date.now(), random = Math.random }: { avoid?: string[]; now?: number; random?: () => number } = {}): (MatchDeck | null)[] {
  const taken = new Set(seats.flatMap((s) => (s?.deckId ? [s.deckId] : [])));
  const known = seats.flatMap((s) => (s?.power != null ? [s.power] : []));
  let level = known.length ? known.reduce((a, b) => a + b, 0) / known.length : null;
  let left = seats.filter((s) => !s).length;
  const near = (d: MatchDeck, to: number, reach: number) => Math.abs(d.power.power - to) <= reach + 1e-9;
  return seats.map((s) => {
    if (s) return null;
    const free = decks.filter((d) => !taken.has(d.deck.id));
    if (!free.length) return null;
    const fresh = free.filter((d) => !avoid.includes(d.deck.id));
    /** How far a deck is from what it has to match: the level, or the company it would need. */
    const others = Math.min(left, free.length) - 1;
    const to = level;
    const fits = (d: MatchDeck, reach: number, among: MatchDeck[]) => (to !== null ? near(d, to, reach) : among.filter((o) => o !== d && near(o, d.power.power, reach)).length >= others);
    const gap = (d: MatchDeck) => (to !== null ? Math.abs(d.power.power - to) : (free.filter((o) => o !== d).map((o) => Math.abs(o.power.power - d.power.power)).sort((a, b) => a - b)[others - 1] ?? 0));
    // Decks not shown just now first, then any, before looking further off.
    let pool: MatchDeck[] = [];
    for (const [reach, from] of [[CLOSE, fresh], [CLOSE, free], [FAR, fresh], [FAR, free]] as const) {
      pool = from.filter((d) => fits(d, reach, from));
      if (pool.length) break;
    }
    if (!pool.length) {
      const nearest = Math.min(...free.map(gap));
      pool = free.filter((d) => gap(d) <= nearest + 1e-9);
    }
    const d = draw(pool, now, random);
    taken.add(d.deck.id);
    left--;
    level ??= d.power.power;
    return d;
  });
}

/** The last finished game two of your decks both sat at, and which of them won it, if either did. */
export function lastMet(a: DeckSummary, b: DeckSummary, decks: DeckSummary[], games: GameRow[] | undefined, me?: string): { at: string; winner: string | null } | null {
  let met: { at: string; winner: string | null } | null = null;
  for (const g of games ?? []) {
    if (g.status !== "finished" || (met && g.started_at <= met.at)) continue;
    const sa = seatOf(a, decks, g, me);
    const sb = seatOf(b, decks, g, me);
    if (!sa || !sb || sa === sb) continue;
    met = { at: g.started_at, winner: g.winner_seat === sa.seat ? a.name : g.winner_seat === sb.seat ? b.name : null };
  }
  return met;
}

/**
 * One of your decks on a seat, yours or lent. Nothing of the deck or partner before it carries
 * over; two commanders are a choice until the cards say they pair (`deckCommanders`).
 */
export function yourDeckPatch(d: DeckSummary, yourSeat: boolean): Partial<SeatDraft> & Pick<SeatDraft, "commanderName"> {
  return {
    deckId: d.id,
    deckVersionId: d.current_version_id ?? undefined,
    preconId: undefined,
    // A deck you lend keeps its name on the seat, which says what was played.
    deckLabel: yourSeat ? undefined : d.name,
    deckTyped: undefined,
    deckPower: toDeckPower(d.power),
    commanderName: d.commanders[0] ?? "",
    colorIdentity: d.color_identity,
    art: d.commander_image ?? undefined,
    artist: d.commander_artist ?? undefined,
    partnerName: undefined,
    partnerArt: undefined,
    partnerArtist: undefined,
    partnerIdentity: undefined,
    ownIdentity: undefined,
    pairs: undefined,
    pairsWith: undefined,
    pairScope: undefined,
    commanderChoices: d.commanders.length > 1 ? d.commanders : undefined,
  };
}
