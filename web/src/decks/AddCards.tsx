// Add cards (Edit the list): search Yama's cards and put one in the list, or take it out, with
// one press. The list stays text: a press changes a line of it (addToList, removeFromList), so
// typing, pasting and searching all edit the same thing and the unsaved-changes guard sees them.
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { addToList, countInList, identityName, MAYBE, removeFromList, usd } from "@yama/core";
import { Fragment, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { api, type DeckCut, type Found, type FitsAnswer, type SearchResult } from "../api";
import { HelpPopover } from "../components/HelpPopover";
import { priceDay } from "../components/PriceHistory";
import { RatingMark } from "../components/RatingMark";
import { Button, CardImage, EmptyState, ErrorText, Loading, ManaCost, Segmented, ShowMore } from "../components/ui";
import { identityQuery } from "../lab/logic";
import { offlineSearch } from "../offline/cards";
import { cutReason, useDeckJobs } from "./deckJobs";
import { anyNumber, fitFor, inListText, moreText, ownedText, type Hit } from "./cardFit";

/** Where a copy is taken from, in words. */
const PLACES: Record<string, string> = { main: "the list", side: "the sideboard", [MAYBE]: "Considering" };

/** How many results show: the most played that match. */
const SHOWN = 12;
/** How many of "Cards that fit this deck" show before "Show all": the list itself is below them. */
const FITS_SHOWN = 4;
/** The most an offered card may cost, kept on this device. */
const MOST_KEY = "yama.fits.most";
const MOST: readonly (readonly [number | null, string])[] = [[null, "Any price"], [20, "Up to $20"], [5, "Up to $5"]];

function readMost(): number | null {
  try {
    const kept = Number(localStorage.getItem(MOST_KEY));
    return MOST.some(([usd]) => usd === kept) ? kept : null;
  } catch {
    return null;
  }
}

function keepMost(most: number | null) {
  try {
    if (most === null) localStorage.removeItem(MOST_KEY);
    else localStorage.setItem(MOST_KEY, String(most));
  } catch {
    /* storage off */
  }
}

/** Why a card is offered: what it shares with the deck, else the deck's cards it is most like. */
function reason({ shares, like }: Pick<Found, "shares" | "like">): string {
  if (shares?.length) return `Shares ${shares.map((s, i) => `${s.what} (${s.cards}${i ? "" : " cards"})`).join(" and ")} with this deck. `;
  return like?.length ? `Like ${like.join(" and ")}. ` : "";
}

const isNetworkError = (e: unknown) => e instanceof TypeError || !navigator.onLine;

export function AddCards({ deckId, versionId, text, onChange, identity, disabled = false, note, startOnCuts = false }: {
  /** The saved deck: until something is typed, cards that would go in it are offered. */
  deckId?: string;
  /** Its saved list's version, once the deck has loaded. */
  versionId?: string | null;
  /** The list as it stands in the box. */
  text: string;
  /** The list with a card added or removed. */
  onChange: (next: string) => void;
  /** The deck's color identity, or null with no commander chosen. */
  identity: string | null;
  /** The buttons are off: another list is loading, a save is on its way, or the list can't be edited line by line. */
  disabled?: boolean;
  /** Why the buttons are off, when it needs saying. */
  note?: ReactNode;
  /** Open on the cards that could come out, when the deck has any. */
  startOnCuts?: boolean;
}) {
  const heading = useId();
  const root = useRef<HTMLElement>(null);
  const [typed, setTyped] = useState("");
  const [q, setQ] = useState("");
  const [fits, setFits] = useState(true);
  useEffect(() => {
    const t = setTimeout(() => setQ(typed.trim()), 300);
    return () => clearTimeout(t);
  }, [typed]);
  const within = fits ? identityQuery(identity) : "";
  // In brackets, so an "or" in what was typed can't reach past the color filter.
  const query = q ? (within ? `(${q}) ${within}` : q) : "";
  const results = useQuery({
    queryKey: ["search", query, "edhrec", 1],
    queryFn: async ({ signal }): Promise<SearchResult> => {
      try {
        return await api<SearchResult>(`/api/cards/search?q=${encodeURIComponent(query)}&order=edhrec&page=1`, { signal });
      } catch (e) {
        // Without a connection the copy of the card list on this device answers (no ownership).
        if (isNetworkError(e)) return offlineSearch(query, "edhrec", 1);
        throw e;
      }
    },
    enabled: query.length > 0,
    placeholderData: (prev) => prev,
  });
  const [most, setMost] = useState(readMost);
  // Cards that go with the deck's own, by its saved list (server/src/similar.rs), asked again each time this
  // opens: a save, here or on another device, changes them. An extra: a failure, or no connection,
  // leaves the search as it was.
  const suggested = useQuery({
    queryKey: ["search", "fits", deckId, most],
    queryFn: ({ signal }) => api<FitsAnswer>(`/api/decks/${encodeURIComponent(deckId!)}/fits${most === null ? "" : `?max_usd=${most}`}`, { signal }),
    enabled: !!deckId,
    // Another price keeps what's there until its answer is in; another deck's cards are never shown.
    placeholderData: (kept, last) => (last?.queryKey[2] === deckId ? keepPreviousData(kept) : undefined),
    staleTime: 0,
    retry: false,
  });
  // While another price's answer is on its way, what's there keeps to it too.
  const waiting = suggested.isPlaceholderData;
  const keep = (cards: Found[] = []) => (waiting && most !== null ? cards.filter((c) => c.free > 0 || (c.cheapest_usd != null && c.cheapest_usd <= most)) : cards);
  const offered = suggested.data && { ...suggested.data, yours: keep(suggested.data.yours), others: keep(suggested.data.others), staples: keep(suggested.data.staples) };
  // The other half of a swap: which of the deck's own cards could come out.
  const jobs = useDeckJobs(deckId, versionId);
  const cuts = jobs.data?.cuts ?? [];
  const [way, setWay] = useState<"in" | "out">(startOnCuts ? "out" : "in");
  const out = way === "out" && cuts.length > 0;
  const hits = ((results.data?.cards ?? []) as Hit[]).slice(0, SHOWN);
  const [said, setSaid] = useState("");
  // A press can take its own button away (Add, on a card a deck holds once). Focus then goes to
  // the button that stands for the card now, instead of being dropped.
  const focusNext = useRef<{ card: string; act: "add" | "remove" | "consider" } | null>(null);
  useEffect(() => {
    const want = focusNext.current;
    if (!want) return;
    focusNext.current = null;
    const row = [...(root.current?.querySelectorAll<HTMLElement>("[data-card]") ?? [])].find((el) => el.dataset.card === want.card);
    if (row && !row.contains(document.activeElement)) row.querySelector<HTMLElement>(`[data-act="${want.act}"]`)?.focus();
  }, [text]);
  const add = (c: Hit) => {
    // A card being considered moves into the deck: it leaves the Considering list.
    const next = addToList(countInList(text, c.name, MAYBE) > 0 ? removeFromList(text, c.name, MAYBE) : text, c.name);
    onChange(next);
    focusNext.current = { card: c.oracle_id, act: "remove" };
    setSaid(`Added ${c.name}: ${inListText(countInList(next, c.name, "main")).toLowerCase()}.`);
  };
  /** Takes a copy from the main deck, else the sideboard, else the Considering list. Never the commander. */
  const remove = (c: Hit, board: string) => {
    const next = removeFromList(text, c.name, board);
    onChange(next);
    const left = countInList(next, c.name, board);
    focusNext.current = { card: c.oracle_id, act: left ? "remove" : "add" };
    setSaid(left ? `Removed one ${c.name}: ${left} left.` : `Removed ${c.name} from ${PLACES[board] ?? "the list"}.`);
  };
  const consider = (c: Hit) => {
    onChange(addToList(text, c.name, MAYBE));
    focusNext.current = { card: c.oracle_id, act: "remove" };
    setSaid(`Put ${c.name} under Considering.`);
  };

  /** A card with its buttons. One offered to the deck says why, what it costs and its rating; one that could come out says why. */
  const row = (c: Hit & Partial<Found>, offered = false, why?: string) => {
    const main = countInList(text, c.name, "main");
    const side = countInList(text, c.name, "side");
    const leads = countInList(text, c.name, "commander") > 0;
    // Considering is kept with the deck but isn't in it.
    const considering = countInList(text, c.name, MAYBE);
    const fit = fitFor(c, identity);
    const owned = ownedText(c);
    const where = leads ? "Your commander" : why && main === 1 ? "" : main ? inListText(main) : side ? "In the sideboard" : considering ? "Considering" : "";
    const from = main > 0 ? "main" : side > 0 ? "side" : MAYBE;
    // The commander is changed in the list itself or with the commander picker, not from here.
    const canRemove = !leads && (main > 0 || side > 0 || considering > 0);
    const canConsider = !leads && main === 0 && side === 0 && considering === 0;
    const canAdd = !leads && (main === 0 || anyNumber(c));
    return (
      <li key={c.oracle_id} data-card={c.oracle_id}>
        <CardImage src={c.image_small} name={c.name} className="edit-list-hit-thumb" />
        <span className="edit-list-hit-text">
          <span className="edit-list-hit-name">
            <b>{c.name}</b> <ManaCost cost={c.mana_cost} />
          </span>
          <span className="small dim">{c.type_line}</span>
          <span className="small">
            {why && <span className="dim">{why} </span>}
            {offered && <span className="dim">{reason(c)}</span>}
            {offered && !c.free && <span className="dim">{c.cheapest_usd != null && c.cheapest_date ? `From ${usd(c.cheapest_usd)} (${priceDay(c.cheapest_date)}). ` : "No market price. "}</span>}
            {/* An offered card fits the saved list: said only when the one being edited rules it out. */}
            {fit.text && !((offered || why) && fit.ok) && <span className={fit.ok ? "dim" : "edit-list-hit-warn"}>{fit.text}. </span>}
            {owned && (!why || !!c.owned) && <span className={c.owned ? "edit-list-hit-own" : "dim"}>{owned}.</span>}
          </span>
          {(offered || why) && <RatingMark mark={c.rating} rank={c.edhrec_rank} />}
        </span>
        {/* Remove, Consider and Add keep their own places, so a second press never lands on another. */}
        <span className="edit-list-hit-actions">
          <span className="small edit-list-hit-in">{where}</span>
          <span className="edit-list-hit-slot">
            {canRemove && (
              <Button data-act="remove" disabled={disabled} onClick={() => remove(c, from)} aria-label={`Remove ${c.name} from ${PLACES[from]}`}>
                Remove
              </Button>
            )}
          </span>
          <span className="edit-list-hit-slot">
            {canConsider && (
              <Button data-act="consider" disabled={disabled} onClick={() => consider(c)} aria-label={`Consider ${c.name}: keep it with the deck, not in it`}>
                Consider
              </Button>
            )}
          </span>
          <span className="edit-list-hit-slot">
            {canAdd && (
              <Button data-act="add" className={main === 0 ? "primary" : undefined} disabled={disabled} onClick={() => add(c)} aria-label={main ? `Add another ${c.name}` : `Add ${c.name} to the list`}>
                {main ? "Add another" : "Add"}
              </Button>
            )}
          </span>
        </span>
      </li>
    );
  };

  return (
    <section ref={root} className="edit-list-add" aria-labelledby={heading}>
      <h2 id={heading}>Add or take out cards</h2>
      <form
        role="search"
        className="edit-list-add-form"
        onSubmit={(e) => {
          e.preventDefault();
          setQ(typed.trim());
        }}
      >
        <input
          type="search"
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          placeholder="Card name, or a search like t:instant o:counter"
          aria-label="Search cards to add"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
        />
        {identity !== null && (
          <label className="edit-list-add-check">
            <input type="checkbox" checked={fits} onChange={(e) => setFits(e.target.checked)} />
            <span>Only cards in the commander's colors ({identityName(identity)})</span>
          </label>
        )}
      </form>
      {note}
      <ErrorText error={results.error} retry={() => void results.refetch()} />
      {query && results.isPending && <Loading small>Searching…</Loading>}
      {query && results.data && (
        <>
          <ul className="edit-list-hits" aria-label="Search results" aria-busy={results.isFetching}>
            {hits.map((c) => row(c))}
          </ul>
          {hits.length === 0 && <EmptyState variant="compact">No cards match{within ? " in the commander's colors" : ""}.</EmptyState>}
          {moreText(results.data.total, hits.length) && <p className="small dim edit-list-add-note">{moreText(results.data.total, hits.length)}</p>}
        </>
      )}
      {!query && cuts.length > 0 && (
        <Segmented label="Which cards to show" value={way} options={[["in", "To add"], ["out", "To take out"]]} onChange={setWay} />
      )}
      {!query && out && <Cuts cuts={cuts} inCombos={jobs.data?.in_combos ?? 0} combosKnown={jobs.data?.combos_known ?? false} row={(c) => row(c, false, cutReason(c))} />}
      {!query && !out && offered && (most !== null || offered.yours.length + offered.others.length > 0) && (
        <>
          <div className="help-heading">
            <h3>Cards that fit this deck</h3>
            <HelpPopover label="how these are found">
              <p>Yama reads what this deck has more of than other decks do: card types, keywords and what its cards are for, by Scryfall's role tags. The cards here share the most of that, weighed with their rating. They go by its saved list, and lands aren't offered.</p>
              <p>Show all adds cards that are strong in most decks of these colors.</p>
              {offered.bracket != null && (
                <p>
                  {offered.no_game_changers
                    ? `Game Changers are left out: one more would take this deck past Bracket ${offered.bracket}.`
                    : `A Game Changer is offered only if the deck stays in Bracket ${offered.bracket} with it.`}
                </p>
              )}
              <p>A price is the cheapest printing's market price at TCGplayer, from Scryfall, on the day it gives. A limit doesn't hide cards you have a free copy of.</p>
              <p>A place to start looking, not a test: Yama hasn't played the deck with them.</p>
            </HelpPopover>
          </div>
          <Segmented compact label="The most a card may cost" value={most} options={MOST} onChange={(next) => { setMost(next); keepMost(next); }} />
          <Fits data={offered} waiting={waiting} row={(c) => row(c, true)} />
        </>
      )}
      <p className="visually-hidden" role="status">{said}</p>
    </section>
  );
}

/** What fits the deck: the first few, yours before any other, then all of both and what's strong anywhere. */
function Fits({ data: { yours, others, staples = [] }, waiting, row }: { data: FitsAnswer; waiting: boolean; row: (c: Found) => ReactNode }) {
  const [all, setAll] = useState(false);
  const total = yours.length + others.length + staples.length;
  const few = [...yours, ...others].slice(0, FITS_SHOWN);
  const groups = all ? [{ title: "Yours, not in a deck", cards: yours }, { title: "Others", cards: others }, { title: "Strong in most decks", cards: staples }].filter((g) => g.cards.length) : [{ title: null, cards: few }];
  if (total === 0) return waiting ? <Loading small>Looking…</Loading> : <EmptyState variant="compact">Nothing at that price.</EmptyState>;
  return (
    <>
      {groups.map((g) => (
        <Fragment key={g.title ?? ""}>
          {g.title && <h4>{g.title}</h4>}
          <ul className="edit-list-hits" aria-label={g.title ?? "Cards that fit this deck"}>
            {g.cards.map(row)}
          </ul>
        </Fragment>
      ))}
      {total > few.length && <ShowMore className="edit-list-fits-more" total={total} expanded={all} onToggle={() => setAll((a) => !a)} />}
    </>
  );
}

/** The deck's own cards that could come out: the likeliest few, then the rest. */
function Cuts({ cuts, inCombos, combosKnown, row }: { cuts: DeckCut[]; inCombos: number; combosKnown: boolean; row: (c: DeckCut) => ReactNode }) {
  const [all, setAll] = useState(false);
  return (
    <>
      <div className="help-heading">
        <h3>Cards that could come out</h3>
        <HelpPopover label="how these are picked">
          <p>Yama weighs each card's rating with how much it shares with the rest of the deck, and lists the lowest first. It goes by the saved list.</p>
          <p>Checked against 24 published precon upgrade guides, about 6 of the first 10 were cards the guide cut. Picking any 10 would find 3 or 4.</p>
          <p>Your commander and lands are never here{inCombos > 0 ? `, and neither ${inCombos === 1 ? "is the 1 card" : `are the ${inCombos} cards`} in this deck's combos, by Commander Spellbook` : ""}.</p>
          <p>What a card shares comes from its types, keywords and Scryfall's role tags, which can miss something your deck is doing. It's a place to start looking: keep what you want to play.</p>
        </HelpPopover>
      </div>
      {!combosKnown && <p className="small dim edit-list-add-note">Yama hasn't looked for combos in this deck yet, so one of these could be part of one.</p>}
      <ul className="edit-list-hits" aria-label="Cards that could come out">
        {(all ? cuts : cuts.slice(0, FITS_SHOWN)).map(row)}
      </ul>
      {cuts.length > FITS_SHOWN && <ShowMore className="edit-list-fits-more" total={cuts.length} expanded={all} onToggle={() => setAll((a) => !a)} />}
    </>
  );
}
