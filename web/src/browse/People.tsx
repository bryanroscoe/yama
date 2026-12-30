// People with public decks (`/decks/browse/people`; Bryan, 30 Dec 2026: "there needs to be an
// easier way to browse public decks and to browse public users and find decks"). Someone is here
// while Browse lists a deck of theirs, by handle and nothing else about them.
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { ago, plural } from "@yama/core";
import { Link, useSearchParams } from "react-router";
import { api } from "../api";
import { ArtCredits, ArtPanel } from "../components/ArtPanel";
import { Pager } from "../components/Pager";
import { Button, EmptyState, ErrorText, Field, Loading } from "../components/ui";
import type { People } from "../shared/data";
import { BrowseHead } from "./BrowseHead";
import { peopleQuery, readPeople, writePeople, type PeopleFilter } from "./filter";
import { useTyped } from "./useTyped";
import "../pages/decks.css";
import "../shared/shared.css";
import "./browse.css";

export function PeoplePage() {
  const [params, setParams] = useSearchParams();
  const filter = readPeople(params);
  const query = peopleQuery(filter);
  const list = useQuery({
    queryKey: ["browse-people", query],
    queryFn: ({ signal }) => api<People>(`/api/public/people${query}`, { signal }),
    placeholderData: keepPreviousData,
  });
  const change = (patch: Partial<PeopleFilter>, typing = false) => {
    const now = readPeople(new URLSearchParams(window.location.search));
    setParams(writePeople({ ...now, page: 0, ...patch }), { replace: typing && !!now.q });
  };
  const [q, setQ] = useTyped(filter.q, (next) => change({ q: next }, true));
  const data = list.data;
  const from = { to: `/decks/browse/people${params.size ? `?${params}` : ""}`, text: "People" };
  return (
    <main className="page">
      <BrowseHead current="people" />
      <div className="deck-index-tools is-open" role="search" aria-label="Find someone">
        <div className="deck-index-top">
          <input type="search" className="deck-index-search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search by @handle" aria-label="Search people by handle" maxLength={31} autoCapitalize="none" autoCorrect="off" spellCheck={false} />
        </div>
        <div className="deck-index-fields">
          <Field label="Sort by">
            <select value={filter.sort} onChange={(e) => change({ sort: e.target.value as PeopleFilter["sort"] })}>
              <option value="">Newest deck</option>
              <option value="decks">Most decks</option>
              <option value="name">Name</option>
            </select>
          </Field>
        </div>
        <p className="small deck-index-count">
          <span role="status">{data ? (filter.q.trim() ? `${plural(data.total, "person", "people")} match` : `${plural(data.total, "person", "people")} with public decks`) : ""}</span>
          {q.trim() !== "" && <Button variant="quiet" onClick={() => { setQ(""); change({ q: "" }); }}>Clear search</Button>}
        </p>
      </div>
      <ErrorText error={list.error} />
      {!data && list.isPending && <Loading>Loading people…</Loading>}
      {data?.total === 0 && (filter.q.trim() ? <EmptyState variant="boxed">Nobody with public decks goes by that handle.</EmptyState> : <EmptyState>Nobody has public decks yet.</EmptyState>)}
      {!!data?.people.length && (
        <>
          <ul className="deck-tiles public-tiles">
            {data.people.map((p) => {
              const art = p.newest.find((d) => d.art)?.art;
              return (
                <li key={p.handle}>
                  <Link to={`/u/${encodeURIComponent(p.handle)}`} className="deck-tile is-short">
                    <ArtPanel art={art?.url} artist={art?.artist} wash="bottom" credit={false}>
                      <span className="deck-tile-name">@{p.handle}</span>
                      <span className="deck-tile-foot num">
                        <span>{plural(p.decks, "public deck")}</span>
                        <span>Updated {ago(p.updated_at)}</span>
                      </span>
                    </ArtPanel>
                  </Link>
                  <ul className="person-decks" aria-label={`Newest decks by @${p.handle}`}>
                    {p.newest.slice(0, 3).map((d) => (
                      <li key={d.token}><Link to={`/d/${encodeURIComponent(d.token)}`} state={{ from }}>{d.name}</Link></li>
                    ))}
                  </ul>
                </li>
              );
            })}
          </ul>
          {data.pages > 1 && (
            <Pager
              label="Pages of people"
              page={data.page + 1}
              pages={data.pages}
              busy={list.isFetching}
              onPrevious={data.page > 0 ? () => change({ page: data.page - 1 }) : undefined}
              onNext={data.page + 1 < data.pages ? () => change({ page: data.page + 1 }) : undefined}
            />
          )}
          <ArtCredits artists={data.people.map((p) => p.newest.find((d) => d.art)?.art?.artist)} />
        </>
      )}
    </main>
  );
}
