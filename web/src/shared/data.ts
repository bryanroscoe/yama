// What the public deck page and the profile show, as the server sends it
// (server/src/sharing/pages.rs): a deck's list and what is worked out from it, never anything of
// its owner's account. The pages draw it with the deck page's own components.
import { useQuery, type QueryClient } from "@tanstack/react-query";
import { api, type Card, type CheapestPrinting, type CommanderRecord, type DeckAnalysis, type DeckCard, type DeckCheckResult, type DeckEntry, type DeckSummary, type DeckView, type LinePrice, type PrintingsValue, type PrintRef, type SinglesValue } from "../api";
import { useMe } from "../auth";
import { gone } from "../components/QueryError";
import type { DeckGroup } from "../decks/deckIndex";

export interface DeckArt {
  url: string;
  artist: string;
  card: string;
}

/** One list of a deck, by its own link. */
export interface SharedConfiguration {
  token: string;
  label: string;
  current: boolean;
  /** An old snapshot, listed apart. */
  legacy: boolean;
}

export interface SharedCard extends DeckCard {
  card: Card | null;
  cheapest_usd: number | null;
  cheapest_printing: CheapestPrinting | null;
  printing: PrintRef | null;
  at_printings: LinePrice | null;
  produced_mana: string | null;
}

/** The deck's simulated games, when its owner shares them. */
export interface Simulated {
  engine: string | null;
  difficulty: string;
  runner: string | null;
  card_data: string | null;
  analysed_at: string;
  games: number;
  pod: number;
  /** The intervals' level, in percent. */
  level: number;
  rows: { label: string; current: boolean; win_rate: number | null; wins: number; games: number; interval: [number, number] | null; caution: string | null }[];
  differences: { text: string; caution: string | null }[];
  /** This page's own list is one of the rows. */
  matches: boolean;
}

/** `GET /api/public/decks/<token>/page`. */
export interface SharedDeck {
  token: string;
  name: string;
  handle: string | null;
  listed: boolean;
  bracket: number | null;
  description: string | null;
  updated_at: string;
  configurations: SharedConfiguration[];
  cards: SharedCard[];
  validation: DeckView["validation"];
  game_changers: string[] | null;
  game_changers_as_of: string | null;
  reserved_list: string[] | null;
  reserved_list_as_of: string | null;
  singles_value: SinglesValue;
  printings_value: PrintingsValue;
  check: DeckCheckResult | null;
  analysis: DeckAnalysis | null;
  commander_record: CommanderRecord | null;
  simulated: Simulated | null;
}

export interface ProfileDeck {
  token: string;
  name: string;
  commanders: string[];
  color_identity: string;
  art: DeckArt | null;
  bracket: number | null;
  card_count: number;
  updated_at: string;
  label: string;
  configurations: SharedConfiguration[];
}

/** `GET /api/public/people/<handle>`. */
export interface Profile {
  handle: string;
  decks: ProfileDeck[];
  collection: boolean;
  wants: boolean;
  plans: { token: string; title: string; decks: number; saved_at: string; art: DeckArt[] }[];
  proxy_sheets: { token: string; name: string; copies: number; saved_at: string }[];
}

/** `GET /api/public/people`. */
export interface People {
  people: { handle: string; decks: number; updated_at: string; newest: { token: string; name: string; commanders: string[]; art: DeckArt | null }[] }[];
  page: number;
  pages: number;
  total: number;
}

/** A link that isn't shared (any more) won't be on a second asking. */
const retry = (tries: number, error: unknown) => !gone(error) && tries < 2;

/** What anyone may read is asked for again each time it is opened: its owner may have stopped
 *  sharing it since. */
const FRESH = 0;

/** The public pages' answers, and the importer's own copy of a shared list (ImportPage.tsx). */
const PUBLIC_QUERIES: ReadonlySet<unknown> = new Set(["shared-deck-page", "shared-deck", "shared-profile", "browse", "browse-people"]);

/** After a change to what an account shares: nothing read before it is shown again. */
export function forgetPublicPages(client: QueryClient) {
  client.removeQueries({ predicate: (q) => PUBLIC_QUERIES.has(q.queryKey[0]) });
}

export function useSharedDeck(token: string) {
  return useQuery({
    // Not the importer's ["shared-deck", token]: that is another answer, the list as text.
    queryKey: ["shared-deck-page", token],
    staleTime: FRESH,
    queryFn: ({ signal }) => api<SharedDeck>(`/api/public/decks/${encodeURIComponent(token)}/page`, { signal }),
    retry,
    // Another list of the same deck keeps this one on screen until it arrives.
    placeholderData: (prev) => (prev?.configurations.some((c) => c.token === token) ? prev : undefined),
  });
}

export function useProfile(handle: string) {
  return useQuery({
    queryKey: ["shared-profile", handle.toLowerCase()],
    staleTime: FRESH,
    queryFn: ({ signal }) => api<Profile>(`/api/public/people/${encodeURIComponent(handle)}`, { signal }),
    retry,
  });
}

/** Your own deck behind a shared link, when you are its owner. */
export function useOwnDeck(token: string): DeckSummary | undefined {
  const me = useMe();
  const decks = useQuery({ queryKey: ["decks"], queryFn: ({ signal }) => api<DeckSummary[]>("/api/decks", { signal }), enabled: !!me.data });
  return me.data ? decks.data?.find((d) => d.share_token === token) : undefined;
}

/** A shared deck as the deck page's components read one: no copies owned, no saved version. */
export function asDeckView(d: SharedDeck): DeckView {
  const cards: DeckEntry[] = d.cards.map((c) => ({ ...c, owned: 0, in_deck_container: 0, proxies: 0, locations: {}, needed: 0 }));
  return {
    id: "",
    name: d.name,
    container_id: null,
    version_id: null,
    bracket: d.bracket,
    parent_id: null,
    configuration: null,
    visibility: "public",
    share_token: d.token,
    description: d.description,
    configurations: [],
    cards,
    validation: d.validation,
    ownership: { cards: d.validation.total, owned: 0, needed: 0, needed_cost_usd: 0, needed_without_price: 0, price_date: d.singles_value.newest_date },
    game_changers: d.game_changers,
    game_changers_as_of: d.game_changers_as_of,
    reserved_list: d.reserved_list,
    reserved_list_as_of: d.reserved_list_as_of,
    singles_value: d.singles_value,
    printings_value: d.printings_value,
  };
}

type IndexedDeck = ProfileDeck & Pick<DeckSummary, "id" | "folder" | "games" | "wins" | "configuration">;

/** A profile's deck as the Decks list's own search, filters and sorts read one (deckIndex.ts). */
export function indexed(d: ProfileDeck): DeckGroup<IndexedDeck> {
  return {
    main: { ...d, id: d.token, folder: null, games: 0, wins: 0, configuration: null },
    configurations: d.configurations.map((c) => ({ ...d, id: c.token, name: c.label, commanders: [], folder: null, games: 0, wins: 0, configuration: c.label })),
  };
}

/** Where a shared page's back link goes: the list someone came from, kept in the link's state. */
export interface CameFrom {
  to: string;
  text: string;
}

export function cameFrom(state: unknown): CameFrom | null {
  const from = (state as { from?: Partial<CameFrom> } | null)?.from;
  // Only a place in the app: the state is the browser's, but a link target is still checked.
  return typeof from?.to === "string" && /^\/(?!\/)/.test(from.to) && typeof from.text === "string" ? { to: from.to, text: from.text } : null;
}
