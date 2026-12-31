import { BUILD_COMMIT, clientString, type NativeBuild } from "./clientBuild";

export interface SinglesValue {
  usd: number | null;
  priced_copies: number;
  unpriced_copies: number;
  oldest_date: string | null;
  newest_date: string | null;
  source: string;
}
/** A deck at its own printings (servers from 2026-12-08 on): each copy at the market price of
 *  the printing the deck has for it, in that printing's finish; a copy with no printing of its own
 *  at its card's cheapest. `singles_value` beside it is the same list at the cheapest printings. */
export interface PrintingsValue extends SinglesValue {
  /** Whose printings: "deck" (your deck: your real copies', then the list's), "shared" (a shared
   *  page: the list's, else the owner's real copies when their collection is shared) or "box" (a
   *  precon: its own set's). */
  basis: "deck" | "shared" | "box";
  /** Copies priced at your real copies' printings, at the ones the list names (or the box's), and
   *  at the cheapest printing for copies with no printing of their own (proxies, unnamed cards). */
  own_copies: number;
  listed_copies: number;
  cheapest_copies: number;
}
/** One deck line at its printings: its copies with a price together (null when none has one),
 *  how many have none, the newest price date, each printing of its own with one copy's price, and
 *  how many copies count at the cheapest printing. */
export interface LinePrice {
  usd: number | null;
  unpriced: number;
  date: string | null;
  printings: { qty: number; set_code: string; collector_number: string; finish: string; from: string; usd_each: number | null }[];
  cheapest_copies: number;
}
export interface SealedPrice {
  product_id: number;
  product_name: string;
  usd: number | null;
  price_date: string;
  source: string;
  url: string;
}

// Thin client for the Rust server. Types mirror the server's JSON.


export class ApiError extends Error {
  /** The JSON error body, when there was one: some 400s add details beside `error`. */
  constructor(public status: number, message: string, public body?: Record<string, unknown>) {
    super(message);
  }
}

const TOKEN_KEY = "yama.token";

/** Empty on the web (same origin). The phone apps load from the device, so they set the server URL. */
export const API_BASE: string = (import.meta.env.VITE_API_BASE as string | undefined)?.replace(/\/$/, "") ?? "";

/** Links people open elsewhere (shared decks, profiles, join links, the MCP address) always point at
 * the web app on the server, never at the Android app's own origin. */
export function publicOrigin(): string {
  return (import.meta.env.VITE_PUBLIC_URL as string | undefined) ?? (API_BASE || location.origin);
}

/**
 * The web app sends its session cookie. The Android app calls the server from its own origin with
 * the bearer token alone: credentialed requests would need the server to allow credentials for
 * that origin, which it deliberately doesn't (routes.rs).
 */
export const FETCH_CREDENTIALS: RequestCredentials = API_BASE ? "omit" : "include";

/**
 * Only the native apps keep the bearer token: they can't share the web cookie. On the web the
 * HttpOnly session cookie is the sign-in, and a 90-day token readable by any script on the page
 * has no business in localStorage (project review, 11 Nov 2026).
 */
const KEEPS_TOKEN = !!API_BASE;

/**
 * Drop a token an older web build stored. It did more than sit there: the server reads
 * `Authorization` before the cookie and doesn't fall back, so a token whose session had ended
 * turned every request into a 401 even with a good cookie.
 */
function dropWebToken() {
  if (KEEPS_TOKEN) return;
  try {
    localStorage.removeItem(TOKEN_KEY);
  } catch {
    // No storage (blocked, or not a browser): nothing is stored there either.
  }
}
dropWebToken();

/** Remember the session token after signing in (native apps only), or forget it (null). */
export function setToken(token: string | null) {
  if (token && KEEPS_TOKEN) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

/** The bearer token a request carries: the native apps' stored one; none on the web. */
export function currentToken(): string | null {
  return KEEPS_TOKEN ? localStorage.getItem(TOKEN_KEY) : null;
}

/**
 * Every request still out belongs to the account that was signed in when it was made. When the
 * account changes (session.ts), they are all stopped: a save made of several requests (adding
 * many decks one after another) fails at the one in flight instead of carrying on as whoever
 * signed in next, and nothing of the old account's comes back into the new one's cache.
 */
let requests = new AbortController();

export function abortRequests() {
  const stopped = requests;
  requests = new AbortController();
  stopped.abort(new DOMException("The signed-in account changed, so this was stopped.", "AbortError"));
}

/**
 * The signal for a request made as the account signed in now, joined with the caller's own. For
 * the few requests that don't go through `api()` (a streamed answer).
 */
export function accountSignal(own?: AbortSignal | null): AbortSignal {
  return either(requests.signal, own);
}

/**
 * The account signed in, as the session knows it (session.ts keeps it in step); undefined until
 * the session has started. Work kept for one account (the plan outbox) checks it before sending,
 * so nothing queued for one account goes out under another's sign-in.
 */
let signedIn: string | null | undefined;

export function setSignedInAccount(id: string | null) {
  signedIn = id;
}

export function signedInAccount(): string | null | undefined {
  return signedIn;
}

/** Whether `userId`'s own work may be sent now: that account is the one signed in (or the session hasn't said yet). */
export function isSignedInAs(userId: string): boolean {
  return signedIn === undefined || signedIn === userId;
}

/** Stops when either signal does. */
function either(a: AbortSignal, b: AbortSignal | null | undefined): AbortSignal {
  if (!b) return a;
  if (typeof AbortSignal.any === "function") return AbortSignal.any([a, b]);
  const both = new AbortController();
  for (const s of [a, b]) {
    if (s.aborted) both.abort(s.reason);
    else s.addEventListener("abort", () => both.abort(s.reason), { once: true });
  }
  return both.signal;
}

/**
 * Which build this is, sent as `X-Yama-Client` (clientBuild.ts). A browser says its web build from
 * the start. The Android app says nothing until it knows its own version (`setClientBuild`, from
 * AppUpdate), so one start never reports two builds; and it sends it only with its bearer token,
 * on requests that are already cross-origin preflighted, so it costs no extra round trip.
 */
let clientBuild: string | null = API_BASE ? null : clientString(BUILD_COMMIT, null);

/** The Android app's own version is known: say it from now on. */
export function setClientBuild(native: NativeBuild) {
  clientBuild = clientString(BUILD_COMMIT, native);
}

async function apiResponse(path: string, init: RequestInit & { json?: unknown } = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  const token = currentToken();
  if (token) headers.set("Authorization", `Bearer ${token}`);
  if (clientBuild && (token || !API_BASE)) headers.set("X-Yama-Client", clientBuild);
  let body = init.body;
  if (init.json !== undefined) {
    headers.set("Content-Type", "application/json");
    body = JSON.stringify(init.json);
  }
  const res = await fetch(API_BASE + path, { ...init, headers, body, credentials: FETCH_CREDENTIALS, signal: either(requests.signal, init.signal) });
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`;
    let data: Record<string, unknown> | undefined;
    try {
      data = await res.json();
      if (typeof data?.error === "string") message = data.error;
    } catch {
      /* not JSON */
    }
    throw new ApiError(res.status, message, data);
  }
  return res;
}

/** Binary exports need the same cookie/bearer authentication and error handling as JSON reads. */
export async function apiBlob(path: string): Promise<Blob> {
  return (await apiResponse(path)).blob();
}

/** fetch never got an answer: offline, or the server is down. */
export function unanswered(e: unknown): boolean {
  return e instanceof TypeError && /failed to fetch|load failed|networkerror/i.test(e.message);
}

/**
 * An error in words for a person. fetch's own "Failed to fetch" (Chrome) or "Load failed"
 * (Safari) means the request never got an answer: say that, not the browser's words.
 */
export function errorMessage(e: unknown): string {
  if (unanswered(e)) return "Yama didn't answer. Check the connection and try again.";
  return e instanceof Error ? e.message : String(e);
}

/**
 * A JSON (or text) answer from Yama's server. Pass a query's `signal` in `init` (React Query gives
 * one to every query function) so a search that's been typed past, or a page that's been left, stops
 * its request instead of finishing it for nobody.
 */
export async function api<T>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
  const res = await apiResponse(path, init);
  const type = res.headers.get("content-type") ?? "";
  if (type.includes("application/json")) return (await res.json()) as T;
  return (await res.text()) as unknown as T;
}

export interface User {
  id: string;
  email: string;
  display_name: string;
  is_admin: boolean;
  /**
   * Signed up with Google and not invited: the standard allowance (an invite gives the larger one).
   * Missing from a user cached by an older build, which reads as false.
   */
  limited?: boolean;
  /**
   * An admin, or an account an admin made a power user: may use Ask Claude, and gets the larger
   * simulation allowance and no daily limit on watched games. Missing from a user cached by an
   * older build, which reads as false.
   */
  power?: boolean;
  /**
   * Advanced is on: the app shows the Workshop (plans, getting the cards, swap sheets,
   * simulations, datasets, Mythic Tools). The account's own choice in Settings, or, until it
   * makes one, on for an admin, a power user and an account that already has something there.
   * Missing from a user cached by an older build: `advancedOf` in auth.tsx reads that.
   */
  advanced?: boolean;
  /** Set while an admin views Yama as this person, read only (viewing.ts). */
  viewing?: import("./viewing").Viewing;
}

/** An account in the admin area's People list. */
export interface AccountInfo {
  id: string;
  email: string;
  display_name: string;
  is_admin: boolean;
  limited: boolean;
  invited: boolean;
  /** Made a power user by an admin (admins are power users without it). */
  power_user: boolean;
  google: boolean;
  password: boolean;
  disabled_at: string | null;
  created_at: string;
  last_sign_in: string | null;
  /** When the account last used Yama, to the hour. Null before the admin area existed. */
  last_seen_at?: string | null;
  /** The Yama build its most recently seen device reported ("android/0.2.100 (100) web/…"), that device and when. */
  last_client?: string | null;
  last_client_device?: string | null;
  last_client_at?: string | null;
}

export interface Card {
  oracle_id: string;
  name: string;
  mana_cost: string | null;
  cmc: number;
  type_line: string;
  oracle_text: string;
  colors: string;
  color_identity: string;
  power: string | null;
  toughness: string | null;
  loyalty: string | null;
  rarity: string | null;
  layout: string | null;
  legalities: Record<string, string>;
  image_small: string | null;
  image_normal: string | null;
  image_art_crop: string | null;
  back_image_normal: string | null;
  artist: string | null;
  default_printing: string | null;
  edhrec_rank: number | null;
  /** On the Commander Game Changers list, per Scryfall. null until the server has loaded the
   *  flags (or the saved offline list lacks them): unknown, not false. */
  game_changer: boolean | null;
  /** On Wizards' Reserve List, per Scryfall: Wizards has promised never to reprint it. null until
   *  the server has loaded the flags, and in an offline copy on this device saved before it
   *  carried them: unknown, not false. */
  reserved?: boolean | null;
  /** Yama's card rating (server rating/): null for a card it leaves out (basic lands, banned
   *  cards, old cards without a rank), and missing from an offline copy saved before ratings. */
  rating?: RatingMark | null;
}

/** What every card list shows beside a card: its rating, tier and the sentence or two saying why. */
export interface RatingMark {
  /** rated: out 16 weeks or more; new: under 16 weeks, its rank read for its age; unranked:
   *  new and not ranked on EDHREC yet; prerelease: not out yet. */
  status: "rated" | "new" | "unranked" | "prerelease";
  /** 0–100, one decimal; null while there's nothing to rate it by. */
  rating: number | null;
  tier: "top" | "strong" | "playable" | null;
  why: string;
  looks_playable?: boolean;
  /** Under six months out: still settling. */
  provisional?: boolean;
  weeks_out?: number;
  /** A card not out yet: its release date, YYYY-MM-DD. */
  releases_on?: string;
  /** A card under six months out or not out yet: what the established cards it plays most
   *  like, and cards of its kind, rate. An estimate, not a rating: alone before a card has a
   *  rank, beside its rating after. */
  estimate?: number;
}

/** One of a card's closest established cards (the look-alike estimate). */
export interface LookAlike {
  oracle_id: string;
  name: string;
  /** 0 to 1. */
  closeness: number;
  rating: number;
}

/** A card's whole rating row, for its page (server `rating::Row`). */
export interface RatingDetail {
  status: RatingMark["status"];
  rating: number | null;
  tier: RatingMark["tier"];
  edhrec_rank: number | null;
  /** The rank its play share was read from: today's, or a new card's rank read for its age. */
  read_rank: number | null;
  play_share: number | null;
  color_share: number | null;
  age_share: number | null;
  /** The cheapest paper printing's market price in any finish, and its date; null is none. */
  price_usd: number | null;
  price_date: string | null;
  /** Combos of two or three cards it is part of that enough decks run (Commander Spellbook). */
  combos: number;
  precon_printings: number;
  land: boolean;
  first_printed: string | null;
  weeks_out: number | null;
  set_name: string | null;
  set_place: number | null;
  set_size: number | null;
  looks_playable: boolean;
  provisional: boolean;
  why: string;
  method: string;
  computed_at: string;
  /** The look-alike estimate (0–100), for a card under six months out or not out yet. */
  estimate?: number | null;
  looks_like?: LookAlike[] | null;
  /**
   * Card Kingdom's best buylist offer for a nonfoil copy and its day, for a card under six months
   * out or not out yet: beside the rating, not part of it. Null is no offer on file, never 0.
   */
  ck_offer_usd?: number | null;
  ck_offer_date?: string | null;
  /**
   * The kind of deck it is for, as Scryfall's role tag ("typal-elf"), and what it rates read
   * against how often those decks are played: beside the rating, not part of it. Null when it has
   * no such theme, or one that doesn't raise it.
   */
  theme?: string | null;
  theme_rating?: number | null;
}

/** One printing's set and the day it came out (YYYY-MM-DD). */
export interface Release {
  set_code: string;
  set_name: string;
  released_at: string;
}

/**
 * What a card's printings say (server/src/cards/history.rs): its paper printings made for play
 * (no Arena or MTGO, gold-bordered or other memorabilia), out on or before today, in how many
 * sets, the first and the last of them, and the next one already announced. It says what was
 * printed, never whether a card is "in print": Scryfall doesn't publish that.
 */
export interface PrintingHistory {
  printings: number;
  sets: number;
  first: Release | null;
  last: Release | null;
  next: Release | null;
}

/** A ruling from Scryfall's rulings file. */
export interface Ruling {
  /** "wotc" (Wizards of the Coast) or "scryfall" */
  source: string;
  /** YYYY-MM-DD */
  published_at: string;
  comment: string;
}

export interface CardDetail {
  card: Card;
  printings: Printing[];
  /** null when the server hasn't loaded rulings yet; missing when the card came from the
   *  offline copy on this device. */
  rulings?: Ruling[] | null;
  /** Servers from 8 Dec 2026 on; missing from the offline copy on this device. */
  printing_history?: PrintingHistory;
  /** The card's whole rating row; null when the rating leaves it out, missing offline. */
  rating_detail?: RatingDetail | null;
}

export interface Printing {
  scryfall_id: string;
  oracle_id: string;
  name: string;
  set_code: string;
  set_name: string;
  collector_number: string;
  lang: string;
  rarity: string | null;
  finishes: string[];
  released_at: string | null;
  /** Arena or MTGO only; absent where the server doesn't know. */
  digital?: boolean;
  /** Scryfall's kind of set (core, expansion, memorabilia, promo…); absent where the server doesn't know. */
  set_type?: string;
  image_normal: string | null;
  image_small: string | null;
  back_image_normal: string | null;
  artist: string | null;
  /** Present on `/api/scan/printings` and `/api/scan/set` responses. */
  illustration_id?: string | null;
  back_illustration_id?: string | null;
  /** What makes it special (Scryfall's; absent when none or not imported yet): `treatmentLabel` names it. */
  promo_types?: string[];
  frame_effects?: string[];
  border_color?: string | null;
  full_art?: boolean;
  price_date: string | null;
  usd: number | null;
  usd_foil: number | null;
  usd_etched: number | null;
  eur: number | null;
  eur_foil: number | null;
}

export interface SearchResult {
  total: number;
  page: number;
  page_size: number;
  cards: Card[];
}

/** A card like another, or one that fits a deck (server/src/similar.rs). */
export interface Found extends Card {
  usd: number | null;
  price_date: string | null;
  owned: number;
  owned_in: string | null;
  /** Real copies no deck holds, in its box or its spares. */
  free: number;
  /** How close it is to the card asked about, 0 to 1. */
  closeness?: number;
  /** The same words, colors, cost, type and size under another name. */
  same?: boolean;
  /** For a deck: its cards this one is most like. */
  like?: string[];
  /** For a deck: what it is about that this card has too, and how many of its cards do. */
  shares?: { what: string; cards: number }[];
  /** For a deck: the cheapest paper printing's market price in any finish, and its day. */
  cheapest_usd?: number;
  cheapest_date?: string;
}

/** Cards with a free copy, then the rest, each best first (`/api/cards/{id}/similar`). */
export interface SimilarAnswer {
  yours: Found[];
  others: Found[];
}

/** Cards a deck could take (`/api/decks/{id}/fits`). A server from before 31 Dec 2026 gives only the two halves. */
export interface FitsAnswer extends SimilarAnswer {
  /** Strong in most decks of its colors, whatever this one is about. */
  staples?: Found[];
  /** The deck's bracket: its owner's, else the least its Game Changers allow. */
  bracket?: number;
  /** Every Game Changer is left out: one more would take the deck past that. */
  no_game_changers?: boolean;
}

/** What a deck does: its lands, or a job its other cards are counted by. */
export type DeckJobName = "lands" | "ramp" | "draw" | "removal" | "wipes" | "protection";

export interface DeckJob {
  job: DeckJobName;
  count: number;
  /** A quarter of decks in its colors run fewer than `low`, a quarter more than `high`. */
  low: number;
  typical: number;
  high: number;
  /** The cards that do it. Lands aren't listed. */
  cards: string[];
}

/** A card that could come out of a deck, and why. */
export interface DeckCut extends Found {
  why: { kind: "apart" } | { kind: "crowded"; job: DeckJobName; count: number; high: number } | { kind: "weaker" };
  /** It has little in common with the rest of the deck. */
  little: boolean;
  /** How many of the deck's other cards compared are rated higher, of how many. */
  rated_above: number;
  of: number;
}

/** What a deck has of each job, and what could come out (`/api/decks/{id}/jobs`, server/src/similar/cuts.rs). */
export interface DeckJobs {
  cards: number;
  /** Enough cards to hold to what whole decks run, and to cut from. */
  whole: boolean;
  jobs: DeckJob[];
  usual_as_of: string;
  /** Likeliest first. */
  cuts: DeckCut[];
  /** Cards left out because a combo the deck has uses them. */
  in_combos: number;
  /** False when nothing could say what combos the deck has: `cuts` may then name a piece of one. */
  combos_known: boolean;
}

export interface CollectionItem {
  id: string;
  scryfall_id: string;
  qty: number;
  condition: string;
  finish: string;
  lang: string;
  proxy: boolean;
  altered?: boolean;
  signed?: boolean;
  misprint?: boolean;
  container_id: string | null;
  container_name: string | null;
  container_kind: string | null;
  /** The deck whose swappable spares this copy is: in that deck's box, on top of its 100. */
  spares_of_deck_id?: string | null;
  spares_of_deck?: string | null;
  purchase_price: number | null;
  oracle_id: string | null;
  name: string | null;
  /** The name on the card itself, when it isn't `name` (an alternate-name or non-English printing). */
  printed_name?: string | null;
  set_code: string | null;
  set_name: string | null;
  collector_number: string | null;
  rarity: string | null;
  image_small: string | null;
  image_normal: string | null;
  type_line: string | null;
  color_identity: string | null;
  /** The card is on the Reserve List (servers from 8 Dec 2026 on). null: not loaded, or a printing Yama doesn't know. */
  reserved?: boolean | null;
  /** The printing's special treatment, as on `Printing` (absent when none). */
  promo_types?: string[];
  frame_effects?: string[];
  border_color?: string | null;
  full_art?: boolean;
  unit_price_usd: number | null;
  price_date: string | null;
  /** The card's EDHREC rank and rating, for the mark beside it; missing from older servers. */
  edhrec_rank?: number | null;
  rating?: RatingMark | null;
}

/** One recently scanned / added collection entry (GET /api/collection/recent), resolved to its live row and folder. */
export interface RecentScan {
  op_id: string;
  add_op_id?: string;
  applied_at: string;
  item_id: string;
  scryfall_id: string;
  oracle_id: string | null;
  name: string | null;
  printed_name?: string | null;
  set_code: string | null;
  set_name: string | null;
  collector_number: string | null;
  image_small: string | null;
  qty: number;
  condition: string;
  finish: string;
  lang: string;
  altered: boolean;
  signed: boolean;
  misprint: boolean;
  proxy: boolean;
  container_id: string | null;
  container_name: string | null;
  unit_price_usd: number | null;
  price_date: string | null;
  promo_types?: string[];
  frame_effects?: string[];
  border_color?: string | null;
  full_art?: boolean;
}

export interface Container {
  id: string;
  kind: string;
  name: string;
  copies: number;
  /** The deck whose swappable spares it holds (in that deck's box, outside its 100). */
  spares_of_deck_id?: string | null;
  spares_of_deck?: string | null;
  /** Market value of the copies that have a price; the others are counted separately. */
  market_value_usd?: number;
  copies_without_price?: number;
  /** Art crop of the most valuable card inside (its sections included), and its artist, for the container's tile. */
  art?: string | null;
  artist?: string | null;
  /** The container this one is a section of; null at the top level. */
  parent_id?: string | null;
  /** Names from the top-level container down to this one. */
  path?: string[];
  /** 0 at the top level, 1 for a section of one, and so on. */
  depth?: number;
  /** How many sections sit directly in it. */
  sections?: number;
  /** Copies, value and unpriced copies with every section under it counted in. `copies` is its own. */
  total_copies?: number;
  total_market_value_usd?: number;
  total_copies_without_price?: number;
}

export interface CollectionSummary {
  copies: number;
  /** Proxies among copies; they have no market value and aren't counted in it. */
  proxies?: number;
  distinct_printings: number;
  market_value_usd: number;
  copies_without_price: number;
  price_date: string | null;
  /** Dollars paid, over real copies with a dollar purchase price; the two counts are what it leaves out. */
  purchase_total_usd: number;
  copies_without_purchase_price?: number;
  copies_paid_in_other_currency?: number;
}

export type Board = "commander" | "main" | "side";

export interface DeckCard {
  oracle_id: string;
  name: string;
  qty: number;
  board: Board;
}

/** Compact computed 1–10 power reading for one exact list (server/src/analysis/summary.rs). */
export interface PowerSummary {
  power: number;
  margin: number;
  power_bracket: number;
  plays_like: [number, number];
  label: string;
}

export interface DeckSummary {
  /** Owner-confirmed deck acquisition, independent of collection overlap. Private. */
  acquisition_status?: "owned" | "planned" | null;
  /** The current list at the cheapest printings, and at its printings. */
  singles_value?: SinglesValue;
  printings_value?: PrintingsValue;
  id: string;
  name: string;
  folder: string | null;
  format: string;
  container_id: string | null;
  current_version_id: string | null;
  updated_at: string;
  commanders: string[];
  color_identity: string;
  card_count: number;
  commander_image: string | null;
  /** Who painted commander_image; credit them wherever the art shows. */
  commander_artist: string | null;
  /** Real copies you own of the main deck and commanders, out of card_count. */
  owned?: number;
  /** Further copies covered by proxies (real copies count first). */
  proxies?: number;
  /** Finished games played with any version of this deck. */
  games?: number;
  wins?: number;
  draws?: number;
  /** The precon the current list reads as started from (at least half its own cards still in
   *  it), by the id that precon's list is filed under (`preconKey`). */
  precon_id?: string | null;
  /** The bracket the owner declares (1-5). */
  bracket: number | null;
  /** Commander Spellbook's estimate for the current version, once it has answered. */
  estimate: Estimated | null;
  /** Computed 1–10 power reading for the current version's exact list; null when empty or unassessed. */
  power?: PowerSummary | null;
  /** The main deck this is a configuration of, and its label ("stock"). */
  parent_id: string | null;
  configuration: string | null;
  visibility: Visibility;
  /** The token in its share link, /d/<token>. */
  share_token: string | null;
}

/** private: only you. link: anyone with the link. public: that, and listed on your profile. */
export type Visibility = "private" | "link" | "public";

/** One deck of a configuration group. */
export interface ConfigurationRef {
  id: string;
  name: string;
  configuration: string | null;
  visibility: Visibility;
  share_token: string | null;
}

/** Your sharing settings (`/api/me/sharing`). */
export interface Sharing {
  handle: string | null;
  new_deck_visibility: Visibility;
  collection_public: boolean;
  /** Your shopping list's cards on your profile, as "looking for" (`/u/<handle>/wants`). */
  wants_public: boolean;
  /** Publish upgrade ideas without approving the plans. Off by default. */
  wants_include_pending: boolean;
  /** Shared decks show their plan's simulated win rates. */
  share_lab_results: boolean;
  /** When your public decks became listed publicly (Browse, commander and precon pages, search
   *  engines); null for an account from before public-by-default that hasn't answered yet. */
  public_listed_at: string | null;
  /** Live decks by visibility. */
  decks: Record<Visibility, number>;
}

/** One card two people could trade (`/api/sharing/compare/<handle>`). */
export interface TradeMatch {
  name: string;
  /** Included pending upgrade copies, when the owner opted to share them. */
  pending_qty?: number;
  /** Copies wanted. */
  qty: number;
  /** A reason to go to a store, not just along the way or the wishlist. */
  needed: boolean;
  image: string | null;
  type_line: string | null;
  /** The cheapest non-foil market price, dated; null is unknown, never $0. */
  market: number | null;
  market_date: string | null;
  /** Real copies the one who has it owns. */
  copies: number;
  /** Of your copies, those in a deck box (only on yours). */
  in_decks?: number;
  /** Their printings, as their collection page lists them (only on theirs). */
  printings?: { set_code: string; set_name: string | null; collector_number: string; finish: string; lang: string; condition: string; qty: number }[];
}

/** What you and a friend's profile could trade, through what they share. */
export interface TradeCompare {
  handle: string;
  yourself: boolean;
  wants_public: boolean;
  collection_public: boolean;
  their_wants: number;
  /** Cards on their want list you own. */
  you_have: TradeMatch[];
  your_wants: number;
  /** Cards on your shopping list in their shared collection. */
  they_have: TradeMatch[];
}

/** A deck someone shared, as "Save a copy in Yama" reads it (`/api/public/decks/<token>`). */
export interface PublicDeck {
  name: string;
  handle: string | null;
  commanders: string[];
  /** Moxfield format. */
  text: string;
}

/** "https://yama.example/d/abc…" for a share token, on this site. */
export function shareUrl(token: string): string {
  return `${publicOrigin()}/d/${token}`;
}

/** An outside bracket estimate, shown beside the declared bracket and never instead of it. */
export interface Estimated {
  /** Commander Spellbook's tag: E C O P S R, or B for a banned card. Any other tag is one Yama
   *  doesn't know yet. */
  tag: string;
  /** Yama's label for the signals; E is "Core starting point". */
  label: string;
  /** Yama's starting suggestion, 2-4; null for a banned card or unknown tag.
   * Older cached E answers can contain 1; presentation must normalize these to provisional 2. */
  bracket: number | null;
  checked_at: string | null;
}

/** The printing an export names: your copy, else a paper printing (Scryfall's default when it's
 *  on paper). */
export interface PrintRef {
  set_code: string;
  collector_number: string;
  finish: string;
  /** Your copy's, the one the imported list named, or Yama's usual paper printing. */
  from: "owned" | "chosen" | "default";
}

/** The printing behind a card's cheapest market price. */
export interface CheapestPrinting {
  scryfall_id: string;
  set_code: string;
  set_name: string;
  collector_number: string;
  /** The date of that price (YYYY-MM-DD). */
  date?: string;
}

/** A card on a deck's Considering list. */
export interface MaybeCard {
  oracle_id: string;
  name: string;
  qty: number;
}
export interface MaybeEntry extends MaybeCard {
  card: Card | null;
  /** Real copies you own anywhere, and proxies. */
  owned: number;
  proxies: number;
}

export interface DeckEntry extends DeckCard {
  card: Card | null;
  owned: number;
  in_deck_container: number;
  proxies: number;
  locations: Record<string, number>;
  needed: number;
  cheapest_usd: number | null;
  /** Servers from 2026-11-07 on; null with no price. */
  cheapest_printing?: CheapestPrinting | null;
  printing: PrintRef | null;
  /** The line at its printings (servers from 2026-12-08 on), as `printings_value` counts it; null
   *  for the sideboard. */
  at_printings?: LinePrice | null;
  /** Colors of mana the card makes ("WUBRGC" letters), "" for none, null until loaded. */
  produced_mana: string | null;
}

/** What Card Kingdom was buying your real copies of a deck's cards for, each by its own printing and finish, on one
 *  date (via MTGJSON). Individual references, without an unverified resale total; missing stays unknown. */
export interface BuylistValue {
  provider: string;
  date: string | null;
  copies: number;
  offered_copies: number;
  no_offer_copies: number;
  /** Not near-mint English (or altered, signed, misprinted): the price doesn't apply. */
  unmatched_copies: number;
  basics: number;
  cards: { name: string; set_code: string | null; collector_number: string | null; finish: string; qty: number; offer_usd: number; basic: boolean }[];
}

export interface DeckView {
  acquisition_status?: "owned" | "planned" | null;
  /** The deck at the cheapest printings, and at its printings (each card's `printing`). */
  singles_value?: SinglesValue;
  printings_value?: PrintingsValue;
  id: string;
  name: string;
  container_id: string | null;
  version_id: string | null;
  /** The declared bracket (1-5). */
  bracket: number | null;
  parent_id: string | null;
  configuration: string | null;
  visibility: Visibility;
  share_token: string | null;
  /** What the owner wrote about the deck. Not private like a version's note: the deck's shared
   *  page shows it to anyone who can see the deck. */
  description?: string | null;
  /** The main deck and every configuration of it, this one included, main deck first. */
  configurations: ConfigurationRef[];
  cards: DeckEntry[];
  /** The Considering list (a maybeboard): not in the deck, so in none of its counts, checks or prices. */
  maybe?: MaybeEntry[];
  validation: { ok: boolean; total: number; color_identity: string; errors: string[]; warnings: string[]; prerelease?: string[] };
  ownership: {
    cards: number;
    /** Real copies. */
    owned: number;
    /** Copies covered by proxies beyond the real ones; a proxied card isn't needed. */
    proxies?: number;
    needed: number;
    /** Cheapest prices of the cards still needed, basics excluded. */
    needed_cost_usd: number;
    needed_without_price: number;
    /** The same prices for your real copies, and for the copies proxies stand in for. */
    /** null while none of those copies has a price. */
    owned_value_usd?: number | null;
    owned_without_price?: number;
    proxy_value_usd?: number | null;
    proxies_without_price?: number;
    /** The Scryfall price snapshot behind those prices (YYYY-MM-DD). */
    price_date?: string | null;
  };
  /** Game Changers in the commander and main deck, by name. null while any of those cards has
   *  no flag loaded yet. */
  game_changers: string[] | null;
  /** Date of the Scryfall data behind the flags (YYYY-MM-DD). */
  game_changers_as_of: string | null;
  /** Reserve List cards in the commander and main deck, by name (servers from 2026-11-07 on).
   *  null while any of those cards has no flag loaded yet. */
  reserved_list?: string[] | null;
  /** Date of the Scryfall data behind the Reserve List flags (YYYY-MM-DD). */
  reserved_list_as_of?: string | null;
  /** What Card Kingdom was buying your copies for (servers from 2026-11-03 on; null before its prices are in). */
  buylist?: BuylistValue | null;
}

/** GET /api/decks/:id/check: Commander Spellbook's check of the current version. */
export interface DeckCheck {
  /** Whether this server runs checks (YAMA_DECK_CHECKS). */
  enabled: boolean;
  version_id: string | null;
  source: string;
  source_url: string;
  /** A try is due now or running; an answer or an error comes within seconds. */
  pending: boolean;
  /** The last try failed and the next one waits until next_try_at. */
  retrying: boolean;
  /** RFC 3339; set while retrying. */
  next_try_at: string | null;
  /** The last try failed. */
  error: string | null;
  /** Tries stopped until someone asks again. */
  gave_up: boolean;
  /** The deck is archived, so it isn't checked. */
  archived: boolean;
  requested_at: string | null;
  /** The newest answer; can be older than a pending re-check. */
  result: DeckCheckResult | null;
}

export interface DeckCheckResult {
  checked_at: string;
  bracket_tag: string;
  bracket_label: string;
  bracket: number | null;
  game_changers: string[];
  mld: string[];
  extra_turns: string[];
  combos: Combo[];
  /** Deck cards Spellbook didn't know; always empty on checks since 30 Dec 2026. */
  unrecognized: string[];
}

export interface Combo {
  id: string;
  cards: string[];
  templates: string[];
  results: string[];
  /** Spellbook's own count: two pieces at most, the commander among them (checks before
   *  30 Dec 2026 left it out). */
  definitely_two_card: boolean;
  /** Two cards and one more thing: the commander, a card in the library, a prerequisite, or a
   *  result that needs context. */
  arguably_two_card: boolean;
  mana_needed: string | null;
  flags: string[];
  bracket_tag: string | null;
}

export interface DeckVersionRow {
  id: string;
  note: string | null;
  created_at: string;
  /** Saved for History only (a deck scan not made the deck's list): never the deck's list itself. */
  history_only?: boolean;
}

export interface DeckVersion extends DeckVersionRow {
  cards: DeckCard[];
}

/** GET /api/decks/:id/online-support: what the rules engine can play of a deck. */
export interface OnlineSupport {
  /** "starting" while the engine loads its card data; "off" when online play is off. */
  state: "ready" | "starting" | "off";
  reason: string | null;
  engine_version: string;
  version_id: string | null;
  support: {
    /** Copies in the commander and main deck. */
    total: number;
    supported: number;
    /** Not in the engine's card data; left out of online games. */
    missing: string[];
    /** Loaded, but some abilities aren't implemented. */
    partial: string[];
    /** Nothing marked unimplemented, but the engine had trouble reading part of the text. */
    uncertain: string[];
  } | null;
}

export interface Member {
  id: string;
  user_id: string | null;
  guest_name: string | null;
  display_name: string;
  /** Their profile handle, if they picked one: their seat can offer their public decks. */
  handle: string | null;
}

/** Someone on Yama found by their profile handle (`/api/people`). */
export interface FoundPerson {
  handle: string;
}

/** A public deck of someone's profile (`/api/people/{handle}/decks`). */
export interface ProfileDeck {
  name: string;
  commanders: string[];
  color_identity: string;
  art: string | null;
  artist: string | null;
  card_count: number;
  version_id: string | null;
  /** Computed 1–10 power reading for this public deck's current version; null when unassessed. */
  power?: PowerSummary | null;
}

export interface Playgroup {
  id: string;
  name: string;
  owner_id: string;
  join_code: string;
  members: Member[];
}

/** A count with what it's out of: every rate on the Group page travels with its n. */
export interface Average {
  value: number;
  games: number;
}

export interface PlayerStat {
  key: string;
  name: string;
  member_id: string | null;
  games: number;
  wins: number;
  draws: number;
  /** The share they'd win by chance: 1/N averaged over their pods (0 to 1). */
  expected: number;
  streak: { kind: "win" | "no_win"; games: number } | null;
  /** Out of knockout_games: their games with at least one recorded knockout. */
  first_out: number;
  knockout_games: number;
  /** Out of last_out_games: their games with a recorded knockout and a winner. */
  last_out: number;
  last_out_games: number;
  knockouts: number;
  archnemesis: { names: string[]; knockouts: number; of: number } | null;
  fun: number | null;
  fun_ratings: number;
}

export interface PodSeats {
  players: number;
  /** Games of this size with a known first player and a winner. */
  games: number;
  positions: { position: number; wins: number }[];
}

export interface PlaygroupStats {
  /** Finished games between people by total seats, including computer seats. */
  player_counts?: { players: number; games: number }[];
  player_count?: number | null;
  /** Finished games between people: what every figure is computed from. */
  games: number;
  /** Finished games against only the computer, left out of every figure. Absent from older servers. */
  solo_games?: number;
  players: PlayerStat[];
  commanders: { commander: string; games: number; wins: number; expected: number }[];
  /** Rounds, from games at the table and logged ones. */
  average_turns: Average | null;
  /** Online games, counting every player's turn. Absent from older servers. */
  average_online_turns?: Average | null;
  average_minutes: Average | null;
  seats: PodSeats[];
  /** Games with a winner but no recorded first player. */
  seats_unknown: number;
  seat_reference: {
    players: number;
    /** Percent, first player first. */
    rates: number[];
    games: number;
    source: string;
    url: string;
    computed: string;
    show_until_games: number;
  };
  win_conditions: { decided: number; recorded: { condition: string; games: number }[]; not_recorded: number };
  head_to_head: { a: string; a_name: string; b: string; b_name: string; a_over_b: number; b_over_a: number }[];
  /** Games with at least one recorded knockout. */
  knockout_games: number;
  provisional_under: number;
  computed_at: string;
}

export interface GameSeat {
  seat: number;
  member_id: string | null;
  user_id: string | null;
  guest_name: string | null;
  /** Set for a computer seat in an online game ("phase-ai easy"). */
  ai_kind?: string | null;
  deck_version_id?: string | null;
  precon_id?: string | null;
  deck_label: string | null;
  commander_name: string | null;
  final_life: number | null;
  eliminated_turn: number | null;
  eliminated_by_seat: number | null;
  fun: number | null;
  display_name: string | null;
  /** Outside Commander, the deck colors picked for the seat ("WU"). Absent from older servers. */
  colors?: string | null;
  /** Computed 1–10 power reading for this seat's recorded `deck_version_id` on `GET /api/games/:id`
   *  when the caller owns the deck or that version is currently public. Absent on game lists. */
  deck_power?: PowerSummary | null;
}

export interface GameRow {
  /** Recorder-only online group/player corrections for finished table games. */
  can_manage_history?: boolean;
  id: string;
  mode: string;
  playgroup_id: string | null;
  format?: string;
  starting_life?: number;
  note?: string | null;
  status: string;
  started_at: string;
  ended_at: string | null;
  turns: number | null;
  winner_seat: number | null;
  first_seat: number | null;
  win_condition: string | null;
  seats: GameSeat[];
  /** One game of a match (best of three, say): the match, which game of it, and its length. Absent from older servers. */
  match_id?: string | null;
  match_game?: number | null;
  match_best_of?: number | null;
  /** The games each seat had won before this one, by this game's seats, and the drawn ones. */
  match_wins?: number[] | null;
  match_draws?: number | null;
}

/** One game of a match, as a game's page lists them. */
export interface MatchGame {
  id: string;
  game: number;
  status: string;
  /** The winner's name; null for a draw or a game still going. */
  winner: string | null;
}

/** GET /api/games/:id: a game, its logged events, and whether this account can carry it on. */
export interface GameDetail extends GameRow {
  events: { seq: number; actor_seat: number | null; kind: string; payload: unknown; created_at: string | null }[];
  can_continue: boolean;
  /** Still going and handed to another account's device at the table: whose. */
  kept_by_name?: string | null;
  /** This account started it and handed it to another device: it may take it back. */
  can_take_back?: boolean;
  /** This account recorded this table game, so it may delete it. Absent from older servers. */
  can_delete?: boolean;
  /** Logged after it was played, by this account: Log a game can open it again. */
  can_edit?: boolean;
  /** Seat number to deck id, for seats that played one of your own decks. */
  your_decks?: Record<number, string>;
  /** The games of this game's match you can see, this one included, in order. Empty or absent for a single game. */
  match_games?: MatchGame[];
}

export type VectorKey = "speed" | "consistency" | "interaction" | "mana" | "threats";

/** One deck's analysis (server/src/analysis): an unofficial 1-10 power level, five 0-100
 *  vectors with every card's points, themes and Spellbook combos. */
export interface DeckAnalysis {
  method: string;
  power: number;
  margin: number;
  confidence: "high" | "medium" | "low";
  label: string;
  description: string;
  /** The bracket whose usual power range holds the score (2 up to 5, 3 up to 7, 4 above). */
  power_bracket: number;
  /** Two readings kept apart: the brackets power ± margin reaches, and the least bracket
   *  Wizards' card rules allow (null when it can't be read), with what the rules look at
   *  that the list holds. Absent from older servers. */
  bracket?: { plays_like: [number, number]; rules: number | null; flags: string[] };
  vectors: {
    key: VectorKey;
    label: string;
    score: number;
    band: string;
    /** Points are each copy's; copies all count. */
    groups: { key: string; label: string; cards: { name: string; points: number; copies: number }[] }[];
  }[];
  caps: { at: number; reason: string; note: string }[];
  /** How widely Commander decks play the nonland cards (Scryfall's EDHREC rank): `average` 0-1,
   *  the power level that reads as on its own, and how far it moved this one. Null when too few
   *  cards are ranked; absent from older servers. */
  quality?: { average: number; reading: number; moved: number; ranked: number; nonland: number } | null;
  combos: { checked: boolean; lines: { cards: string[]; results: string[]; weight: number }[]; score: number; families: number; compact: number; unrecognized: number };
  themes: { key: string; label: string; strength: "core" | "major" | "minor"; count: number; description: string; cards: string[] }[];
  average_mana_value: number | null;
  lands: number;
  unscored: number;
  nonland: number;
  unknown_cards: string[];
}

export interface AnalysisSummary {
  power: number;
  margin: number;
  scores: Record<VectorKey, number>;
  checked: boolean;
}

/** GET /api/decks/:id/analysis: the current list's analysis, saved versions (newest first,
 *  the newest 60, scans kept only for History left out) and every configuration of the deck. */
/** How a commander has done over every list recorded under it on the public sources
 *  (server/src/public_commanders.rs, Record): the commander's record, never one list's. */
export interface CommanderRecord {
  name: string;
  /** Share of recorded games won, 0 to 1: stock and tuned lists and every pod size together. */
  win_rate: number;
  games: number;
  sources: string[];
  /** 1 is the best; null under `min_games` games. */
  place: number | null;
  placed: number;
  /** The middle placed commander's win rate. */
  typical: number | null;
  min_games: number;
}

export interface DeckAnalysisView {
  method: string;
  current: DeckAnalysis | null;
  /** Absent from an older server; null with no commander or no recorded games. */
  commander?: CommanderRecord | null;
  versions: ({ id: string; number: number; note: string | null; created_at: string; current: boolean } & AnalysisSummary)[];
  configurations: ({ id: string; name: string; configuration: string | null; this: boolean; version_id: string | null } & Partial<AnalysisSummary>)[];
  computed_at: string;
}

/** GET /api/decks/:id/results: finished games per deck version, newest version first. */
export interface DeckResults {
  versions: {
    id: string;
    number: number;
    note: string | null;
    created_at: string;
    current: boolean;
    /** Games against other people. */
    games: number;
    wins: number;
    losses: number;
    draws: number;
    /** Solo games against the computer alone, apart from the record. Absent from older servers. */
    vs_computer?: { games: number; wins: number; losses: number; draws: number };
  }[];
  provisional_under: number;
  computed_at: string;
}

/** A Commander precon MTGJSON has a list for (GET /api/calendar). */
export interface PreconSummary {
  file_name: string;
  set_code: string;
  name: string;
  release_date: string | null;
  /** Where MTGJSON got the list, usually Wizards' decklist announcement. */
  source_url: string | null;
  first_seen_at: string;
  /** null until Yama has downloaded the list. */
  commanders: string[] | null;
  list_cards: number | null;
  /** The deck's Collector's Edition, which MTGJSON lists separately: same deck, its own list. */
  variants: PreconVariant[];
}

export interface PreconVariant {
  file_name: string;
  name: string;
}

/** A set from Scryfall's /sets that releases today or later, or one the reader watches. */
export interface CalendarSet {
  code: string;
  name: string;
  set_type: string;
  released_at: string | null;
  /** Cards Scryfall has in the set so far. */
  card_count: number;
  /** The printed set size, when Scryfall knows it. */
  printed_size: number | null;
  parent_set_code: string | null;
  parent_name: string | null;
  digital: boolean;
  scryfall_uri: string | null;
  checked_at: string;
  watched: boolean;
  /** The reader watches the set this one sits under. */
  parent_watched: boolean;
  precons: PreconSummary[];
}

export interface CalendarRun {
  checked_at: string | null;
  source_date: string | null;
  error: string | null;
}

export interface CalendarView {
  today: string;
  sets: CalendarRun;
  precons: CalendarRun;
  auto_refresh: boolean;
  upcoming: CalendarSet[];
}

/** GET /api/calendar/precons/:file_name: an MTGJSON precon's stock list, ready to paste into a new deck. */
export interface PreconList {
  file_name: string;
  name: string;
  set_code: string;
  release_date: string | null;
  source_url: string | null;
  commanders: string[];
  text: string;
  cards: number | null;
  fetched_at: string;
  /** Names Yama's card data doesn't match (new cards, or a name written differently); a deck
   *  made now leaves them out. */
  unknown: string[];
}


/** What one of a deck's swappable spares comes in for. */
export interface SpareSwap {
  out: string | null;
  bracket: number | null;
  note: string | null;
  /** "plan": the plan's bracket bag; "owner": their own note. */
  from: "plan" | "owner";
}

/** A deck's swappable spares (server/src/decks/spares.rs): copies kept in its box on top of the 100. */
export interface DeckSpares {
  deck_id: string;
  deck_name: string;
  container_id: string | null;
  container_name: string | null;
  place: string;
  copies: number;
  cards: { oracle_id: string; name: string; qty: number; proxies: number; image_small: string | null; swaps: SpareSwap[] }[];
  planned_missing: { name: string; swaps: SpareSwap[] }[];
}

/** Where a copy is, as the collection says it: a deck's swappable spares by their deck. */
export function placeName(c: { container_name: string | null; spares_of_deck?: string | null }, none = "Not filed"): string {
  if (c.spares_of_deck) return `${c.spares_of_deck}'s box (swappable)`;
  return c.container_name ?? none;
}

/** A container in a picker: its name and kind, or which deck's swappable spares it holds. */
export function containerOption(c: Pick<Container, "name" | "kind" | "spares_of_deck">): string {
  return c.spares_of_deck ? `${c.spares_of_deck}'s box (swappable): ${c.name}` : `${c.name} (${c.kind})`;
}
