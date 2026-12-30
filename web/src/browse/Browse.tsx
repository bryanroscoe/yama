import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { useSearchParams } from "react-router";
import { MANA, plural } from "@yama/core";
import { api } from "../api";
import { ArtCredits } from "../components/ArtPanel";
import { BRACKETS } from "../components/Bracket";
import { CheckRow } from "../components/Field";
import { Pager } from "../components/Pager";
import { Button, EmptyState, ErrorText, Field, Loading, Pips } from "../components/ui";
import { PublicDeckTile, type TileDeck } from "../shared/DeckTile";
import { BrowseHead } from "./BrowseHead";
import { useTyped } from "./useTyped";
import "../pages/decks.css";
import "./browse.css";
import { BROWSE_SORTS, NO_FILTER, apiQuery, isFiltered, readFilter, toggleColor, writeFilter, type BrowseFilter, type BrowseSort } from "./filter";

/** One listed deck, as the listing API gives it (server/src/sharing/browse.rs). */
export type ListedDeck = TileDeck & { handle: string; precon: { id: string; name: string } | null };

export interface Listing {
  decks: ListedDeck[];
  page: number;
  pages: number;
  total: number;
}

const COLORS = ["W", "U", "B", "R", "G", "C"] as const;

/**
 * Browse (`/decks/browse`): the decks people have made public. Open to everyone, signed in or not. A tile
 * opens the deck's page, the builder's handle their profile, and "Save a copy" starts an import
 * of its list, which asks for sign-in first when there is none.
 */
export function BrowsePage() {
  const [params, setParams] = useSearchParams();
  const address = params.toString();
  const filter = useMemo(() => readFilter(new URLSearchParams(address)), [address]);
  const listing = useQuery({
    queryKey: ["browse", apiQuery(filter)],
    queryFn: ({ signal }) => api<Listing>(`/api/public/browse${apiQuery(filter)}`, { signal }),
    placeholderData: keepPreviousData,
  });
  // A change lands on the filter the address holds now, and goes back to the first page.
  // Typing more into a search replaces its step in the history; starting one adds a step, so
  // Back from a search returns to the list as it was.
  const change = (patch: Partial<BrowseFilter>, typing = false) => {
    const now = readFilter(new URLSearchParams(window.location.search));
    const starts = (Object.keys(patch) as (keyof BrowseFilter)[]).some((k) => !now[k]);
    setParams(writeFilter({ ...now, page: 0, ...patch }), { replace: typing && !starts });
  };
  // Clearing starts the tools afresh, so text typed a moment ago and still waiting for its
  // pause is dropped with everything else instead of coming back after the clear.
  const [cleared, setCleared] = useState(0);
  const clear = () => {
    setCleared((n) => n + 1);
    change({ ...NO_FILTER, sort: filter.sort });
  };
  const data = listing.data;
  // The deck's page leads back to this list as it is filtered now.
  const from = { to: `/decks/browse${address ? `?${address}` : ""}`, text: "Browse" };
  const preconName = filter.precon && filter.precon !== "any" ? (data?.decks.find((d) => d.precon?.id === filter.precon)?.precon?.name ?? null) : null;
  return (
    <main className="page">
      <BrowseHead current="decks" />
      <BrowseTools key={cleared} filter={filter} onChange={change} onClear={clear} preconName={preconName} total={data?.total} />
      <ErrorText error={listing.error} />
      {!data && listing.isPending && <Loading>Loading decks…</Loading>}
      {data && data.total === 0 &&
        (isFiltered(filter) ? (
          <EmptyState variant="boxed" action={<Button onClick={clear}>Clear filters</Button>}>
            No decks match.
          </EmptyState>
        ) : (
          <EmptyState>No public decks yet. A deck its builder makes public shows up here.</EmptyState>
        ))}
      {data && data.decks.length > 0 && (
        <>
          <ul className="deck-tiles public-tiles">
            {data.decks.map((d) => (
              <li key={d.token}>
                <PublicDeckTile deck={d} from={from} />
              </li>
            ))}
          </ul>
          {data.pages > 1 && (
            <Pager
              label="Pages of decks"
              page={data.page + 1}
              pages={data.pages}
              busy={listing.isFetching}
              onPrevious={data.page > 0 ? () => change({ page: data.page - 1 }) : undefined}
              onNext={data.page + 1 < data.pages ? () => change({ page: data.page + 1 }) : undefined}
            />
          )}
          {data.decks.some((d) => d.art) && <ArtCredits artists={data.decks.map((d) => d.art?.artist)} />}
        </>
      )}
    </main>
  );
}

function BrowseTools({ filter, onChange, onClear, preconName, total }: { filter: BrowseFilter; onChange: (patch: Partial<BrowseFilter>, typing?: boolean) => void; onClear: () => void; preconName: string | null; total: number | undefined }) {
  const [q, setQ] = useTyped(filter.q, (next) => onChange({ q: next }, true));
  // A phone shows the search and one button (as the Decks list does); the filters open from it,
  // and start open when the address already uses one.
  const [more, setMore] = useState(() => !!filter.colors || !!filter.bracket || !!filter.precon || !!filter.sort);
  return (
    <div className={`deck-index-tools${more ? " is-open" : ""}`} role="search" aria-label="Find a public deck">
      <div className="deck-index-top">
        <input
          type="search"
          className="deck-index-search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search decks or @people"
          aria-label="Search public decks by name, commander or @handle"
          maxLength={100}
        />
        <Button className="phone-only deck-index-more" aria-expanded={more} onClick={() => setMore(!more)}>
          {more ? "Hide filters" : "Filter and sort"}
        </Button>
      </div>
      <div className="deck-index-fields">
        <div className="deck-index-colors" role="group" aria-label="Colors the deck includes">
          <span className="deck-index-label" aria-hidden="true">Colors</span>
          <span className="deck-index-pips">
            {COLORS.map((k) => (
              <Button key={k} aria-pressed={filter.colors.includes(k)} aria-label={MANA[k].name} title={MANA[k].name} onClick={() => onChange({ colors: toggleColor(filter.colors, k) })}>
                <Pips identity={k} label={false} />
              </Button>
            ))}
          </span>
        </div>
        <Field label="Bracket">
          <select value={filter.bracket} onChange={(e) => onChange({ bracket: e.target.value })}>
            <option value="">Any</option>
            {BRACKETS.map((b) => (
              <option key={b.value} value={String(b.value)}>
                {b.value}, {b.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Sort by">
          <select value={filter.sort} onChange={(e) => onChange({ sort: e.target.value as BrowseSort })}>
            {BROWSE_SORTS.map((x) => <option key={x.value} value={x.value}>{x.label}</option>)}
          </select>
        </Field>
        <CheckRow className="browse-precon" checked={!!filter.precon} onChange={(e) => onChange({ precon: e.target.checked ? "any" : "" })}>
          {filter.precon && filter.precon !== "any" ? `Started from ${preconName ?? "this precon"}` : "Started from a precon"}
        </CheckRow>
        <p className="small dim browse-precon-note">A deck counts as started from a precon while its list still holds at least half of that precon's own cards.</p>
      </div>
      {/* Always here, so a screen reader hears the count when a filter narrows the list. */}
      <p className="small deck-index-count">
        {/* The search box covers commanders. A link from a commander's page still narrows to its
            decks (?commander=…), said here where it can be seen and cleared. */}
        <span role="status">{total === undefined ? "" : isFiltered(filter) ? `${plural(total, "deck")} match${filter.commander.trim() ? `, led by ${filter.commander.trim()}` : ""}` : plural(total, "public deck")}</span>
        {(isFiltered(filter) || q.trim() !== "") && <Button variant="quiet" onClick={onClear}>Clear filters</Button>}
      </p>
    </div>
  );
}
