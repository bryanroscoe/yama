// Someone's public profile (`/u/<handle>`), drawn as the Decks list is (Bryan, 30 Dec 2026): their
// public decks with the same tiles, search, colors, bracket and sort, then what else they share.
import { fmtDate, plural } from "@yama/core";
import { useMemo } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { publicOrigin } from "../api";
import { useMe } from "../auth";
import { ArtCredits, ArtPanel } from "../components/ArtPanel";
import { AreaHead } from "../components/DeckTabs";
import { LoadFailed, queryFailure, RefreshFailed } from "../components/QueryError";
import { StandIn } from "../components/StandIn";
import { Button, ButtonLink, EmptyState } from "../components/ui";
import { arrangeDecks, readFilter, SORTS, writeFilter, type DeckFilter } from "../decks/deckIndex";
import { CLEARED, DeckIndexTools } from "../decks/DeckIndexTools";
import { usePageTitle } from "../pageTitle";
import { indexed, useProfile, type Profile } from "./data";
import { PublicDeckTile } from "./DeckTile";
import "../pages/decks.css";
import "./shared.css";

/** How many decks it takes before search, filters and sorting earn their room, as on Decks. */
const TOOLS_FROM = 8;
const PROFILE_SORTS = SORTS.filter((s) => s.value === "name" || s.value === "recent");

export function SharedProfile() {
  const { handle = "" } = useParams();
  const profile = useProfile(handle);
  usePageTitle(profile.data ? `@${profile.data.handle}` : undefined);
  if (queryFailure(profile) === "page")
    return (
      <main className="page">
        <LoadFailed query={profile} notHere="Nobody on Yama has a public profile by that name. Check the spelling, or look through the people with public decks." />
      </main>
    );
  if (!profile.data) return <StandIn kind="tiles" />;
  return (
    <main className="page shared-profile">
      <AreaHead title={`@${profile.data.handle}`} back={{ to: "/decks/browse/people", label: "Back to people" }} />
      <RefreshFailed query={profile} what="this profile" />
      <ProfileBody profile={profile.data} />
    </main>
  );
}

function ProfileBody({ profile: p }: { profile: Profile }) {
  const me = useMe();
  const [params, setParams] = useSearchParams();
  const address = params.toString();
  const filter = useMemo(() => {
    const f = readFilter(new URLSearchParams(address));
    return { ...f, folder: null, sort: f.sort === "recent" ? f.sort : ("name" as const) };
  }, [address]);
  const change = (patch: Partial<DeckFilter>, typing = false) => setParams((cur) => writeFilter(cur, { ...readFilter(cur), ...patch }), { replace: typing });
  const groups = useMemo(() => p.decks.map(indexed), [p.decks]);
  const shown = useMemo(() => arrangeDecks(groups, filter), [groups, filter]);
  const server = `${publicOrigin()}/u/${encodeURIComponent(p.handle)}`;
  const from = { to: `/u/${encodeURIComponent(p.handle)}${address ? `?${address}` : ""}`, text: `@${p.handle}` };
  return (
    <>
      <p className="dim browse-about">{p.decks.length ? `${plural(p.decks.length, "public deck")}. Open one to see its list and stats, or save a copy to make it yours.` : "No public decks yet."}</p>
      {(p.collection || p.wants) && (
        <div className="row shared-profile-shares">
          {/* Drawn by the server: document links. */}
          {p.collection && <ButtonLink href={`${server}/collection`}>Browse the collection</ButtonLink>}
          {p.wants && <ButtonLink href={`${server}/wants`}>Cards wanted</ButtonLink>}
          <ButtonLink variant="outline" to={`/sharing/compare/${encodeURIComponent(p.handle)}`}>{me.data ? "Compare with your collection" : "Sign in to compare collections"}</ButtonLink>
        </div>
      )}
      {p.decks.length >= TOOLS_FROM && <DeckIndexTools filter={filter} onChange={change} folders={[]} hasUnfiled={false} shown={shown.length} total={p.decks.length} sorts={PROFILE_SORTS} />}
      {p.decks.length > 0 && shown.length === 0 && <EmptyState variant="boxed" action={<Button onClick={() => change(CLEARED)}>Clear filters</Button>}>No decks match.</EmptyState>}
      {shown.length > 0 && (
        <>
          <ul className="deck-tiles public-tiles">
            {shown.map(({ main, configurations }) => (
              <li key={main.token}><PublicDeckTile deck={main} from={from} lists={configurations.length} /></li>
            ))}
          </ul>
          {shown.some((g) => g.main.art) && <ArtCredits artists={shown.map((g) => g.main.art?.artist)} />}
        </>
      )}
      {p.plans.length > 0 && (
        <section className="shared-profile-section" aria-labelledby="profile-plans">
          <h2 id="profile-plans">Plans</h2>
          <ul className="deck-tiles">
            {p.plans.map((n) => (
              <li key={n.token}>
                <a href={`${publicOrigin()}/r/${encodeURIComponent(n.token)}`} className="deck-tile is-short">
                  <ArtPanel art={n.art[0]?.url} artist={n.art[0]?.artist} wash="bottom">
                    <span className="deck-tile-name">{n.title}</span>
                    <span className="deck-tile-foot num"><span>{plural(n.decks, "deck")}</span><span>Saved {fmtDate(n.saved_at)}</span></span>
                  </ArtPanel>
                </a>
              </li>
            ))}
          </ul>
        </section>
      )}
      {p.proxy_sheets.length > 0 && (
        <section className="shared-profile-section" aria-labelledby="profile-prints">
          <h2 id="profile-prints">Proxy sheets</h2>
          <ul className="shared-profile-sheets">
            {p.proxy_sheets.map((s) => (
              <li key={s.token}>
                <Link to={`/print/s/${encodeURIComponent(s.token)}`}><b>{s.name}</b><span className="dim small">{plural(s.copies, "card")}, saved {fmtDate(s.saved_at)}</span></Link>
              </li>
            ))}
          </ul>
        </section>
      )}
      <p className="small shared-profile-report"><a href={`${server}/report`} rel="nofollow">Report this profile</a></p>
    </>
  );
}
