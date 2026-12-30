// Home (`/`): where Yama opens and where the wordmark goes (Bryan, 12 Nov 2026). Signed out it
// says what Yama is and lists what works without an account. Signed in it puts a game in progress
// on top, then starting a game, your recent decks and the latest games you played in. The life
// counter's setup, which used to be this page, is at /play/table.
import { useQuery } from "@tanstack/react-query";
import { fmtDateTime } from "@yama/core";
import { useEffect, useState } from "react";
import { Link, Navigate } from "react-router";
import { api, publicOrigin, type DeckSummary, type GameRow } from "../api";
import { accountDeletedSaid, accountJustDeleted, useMe } from "../auth";
import { artCredits } from "../components/ArtPanel";
import { ButtonLink, CardThumb, EmptyState, Loading, PageHeader } from "../components/ui";
import { gameSummary } from "../table/history";
import { RecentGameRows } from "../table/RecentGameRows";
import { isOpening, opened, resumesOnOpen } from "../table/resume";
import { SharedTables } from "../table/SharedTables";
import { usePendingDeletes, useTable } from "../table/store";
import { NewDecks } from "../shared/NewDecks";
import { StartHereList, stepOpen, useStartHere } from "./StartHere";
import "./homePage.css";

/**
 * What works without an account, in the order Home lists it. `page`: a page the server draws (a
 * document link). A new public page is one line here.
 */
export const HOME_LINKS: { to: string; title: string; text: string; action: string; page?: boolean }[] = [
  { to: "/check", title: "Check a deck", text: "Paste a list to see if it's legal, what bracket it plays like, its power level and its market value. The list stays in your browser.", action: "Check a deck" },
  { to: "/play/table", title: "Start a game", text: "A life counter for up to six players. Games stay on this device.", action: "Count life" },
  { to: "/play/tabletop", title: "Play Tabletop on camera", text: "Show your physical mat by webcam or phone camera and click cards to read them, or play your decks on screen.", action: "Open Tabletop" },
  { to: "/play", title: "Play the computer", text: "A game of Commander online, with precons to choose from. In alpha: expect bugs and slow turns.", action: "Play online" },
  { to: "/decks/browse", title: "See what people are building", text: "Commander decks players have made public, by commander, colors and bracket.", action: "Browse decks" },
  { to: "/precons", title: "Find your next precon", text: "Every Commander precon: stock lists, rankings and upgrades.", action: "Browse precons", page: true },
  { to: "/commanders", title: "Look up a commander", text: "Commanders ranked by how they do in real games.", action: "Browse commanders", page: true },
  { to: "/cards", title: "Search cards", text: "Every card, with rulings, printings and dated market prices.", action: "Search" },
];

/** Decks and games on Home: a look, not the whole list. */
const RECENT_DECKS = 4;
const LATEST_GAMES = 3;

export function HomePage() {
  const me = useMe();
  const { game, state } = useTable();
  // Opening Yama with a game in progress goes straight to it: once, on the visit's first look
  // at Home (table/resume.ts). Coming Home later shows Home, with the game on top.
  const straight = isOpening() && !!game && !!state && !state.finished && resumesOnOpen(game, Date.now());
  useEffect(opened, []);
  if (straight) return <Navigate to="/table/play" replace />;
  return me.data ? <SignedInHome userId={me.data.id} /> : <SignedOutHome />;
}

/**
 * The life counter's game on this device, to go back to: "in progress" if it was touched lately,
 * otherwise a saved game that may not be the one being played. Nothing once it has finished.
 */
function GameCard() {
  const { game, state } = useTable();
  if (!game || !state || state.finished) return null;
  const recent = resumesOnOpen(game, Date.now());
  return (
    <section className="home-resume" aria-labelledby="home-resume-title">
      <div>
        <h2 id="home-resume-title">{recent ? "Game in progress" : "Saved game on this device"}</h2>
        <p>{gameSummary(state)}</p>
        <p className="small dim">Started {fmtDateTime(game.setup.startedAt)}, on this device.{recent ? "" : " Go back to it only if this is the game you’re playing."}</p>
      </div>
      <ButtonLink variant="primary" to="/table/play">Back to the table</ButtonLink>
    </section>
  );
}

/** Whether this device has a life counter game to go back to (the view's one primary action). */
function useGoing(): boolean {
  const { game, state } = useTable();
  return !!game && !!state && !state.finished;
}

function SignedOutHome() {
  const going = useGoing();
  // Arriving from "Delete my account" (auth.tsx): this page says that it happened, once. The mark
  // is read and cleared here, where the line shows: Home going straight to a game in progress
  // (HomePage) used to clear it unsaid, and the line now waits for the way back from the game.
  const [deleted] = useState(accountJustDeleted);
  useEffect(() => {
    if (deleted) accountDeletedSaid();
  }, [deleted]);
  return (
    <main className="page home-page">
      {deleted && <p className="home-status" role="status">Your account and everything in it were deleted.</p>}
      <header className="home-intro">
        <h1>Commander, at your table.</h1>
        <p className="home-lede">Yama is a free Magic: The Gathering app for Commander players. Count life, check a deck, look up cards and compare precons without an account. Sign in to keep your decks, your collection and your playgroup's games.</p>
        <p>
          {/* One primary: going back to a game counted here without an account, else the way in. */}
          <ButtonLink variant={going ? "outline" : "primary"} to="/signin">Sign in</ButtonLink>
        </p>
      </header>
      <GameCard />
      <section aria-labelledby="home-open-title">
        <h2 id="home-open-title">No account needed</h2>
        <div className="home-links">
          {HOME_LINKS.map((l) => {
            const inner = (
              <>
                <h3>{l.title}</h3>
                <p>{l.text}</p>
                <span className="home-link-action">{l.action} <span aria-hidden="true">→</span></span>
              </>
            );
            return l.page ? <a key={l.to} className="home-link" href={`${publicOrigin()}${l.to}`}>{inner}</a> : <Link key={l.to} className="home-link" to={l.to}>{inner}</Link>;
          })}
        </div>
      </section>
      <NewDecks />
    </main>
  );
}

function SignedInHome({ userId }: { userId: string }) {
  const { game } = useTable();
  // Someone has signed in since an account was deleted in this tab: the line that says so was
  // for whoever deleted it, and must not greet this account's sign-out.
  useEffect(accountDeletedSaid, []);
  const going = useGoing();
  const decks = useQuery({ queryKey: ["decks"], queryFn: ({ signal }) => api<DeckSummary[]>("/api/decks", { signal }) });
  const games = useQuery({ queryKey: ["games"], queryFn: ({ signal }) => api<GameRow[]>("/api/games", { signal }) });
  // A game deleted while offline stays out of the list until Yama catches up.
  const deleting = usePendingDeletes();
  // A deck's other configurations sit under it on the Decks page; Home shows the deck once.
  const recent = decks.data?.filter((d) => !d.parent_id).sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, RECENT_DECKS);
  const latest = games.data?.filter((g) => !deleting.includes(g.id)).slice(0, LATEST_GAMES);
  const pictured = recent?.filter((d) => d.commander_image) ?? [];
  const own = new Set(decks.data?.flatMap((d) => (d.share_token ? [d.share_token] : [])));
  const start = useStartHere({ userId, decks, games });
  // Nothing here yet: one sentence on what Yama is for, gone with the first deck or game.
  const brandNew = decks.data?.length === 0 && games.data?.length === 0;
  // Step 1 of Start here already offers "Add a deck" and "Start from a precon": the empty
  // decks section under it would offer both again on the same screen.
  const decksOffered = stepOpen(start, "deck") && recent?.length === 0;
  return (
    <main className="page home-page">
      <PageHeader className="home-head" title="Home" sub={brandNew && <p className="home-lede">Count life at your table, keep your decks and collection, and track your playgroup's games.</p>} />
      {/* A table followed from another device, and the playgroup's shared tables under way. */}
      <SharedTables localGameId={game?.setup.id} />
      <GameCard />
      {/* The first steps, until they are done: on top for a new account, gone for everyone else. */}
      {start && <StartHereList {...start} />}
      <section aria-labelledby="home-start-title">
        <h2 id="home-start-title">Start a game</h2>
        <div className="home-start">
          {/* One primary: going back to a game in progress, else starting one. */}
          <ButtonLink variant={going ? "secondary" : "primary"} to="/play/table">Count life at the table</ButtonLink>
          <ButtonLink variant="outline" to="/play/tabletop">Tabletop on camera</ButtonLink>
          <ButtonLink variant="outline" to="/play">Play online</ButtonLink>
          <ButtonLink variant="outline" to="/play/table" state={{ log: true }}>Log a game you played</ButtonLink>
        </div>
      </section>
      {!decksOffered && <section aria-labelledby="home-decks-title">
        <h2 id="home-decks-title">Your recent decks</h2>
        {decks.isPending && <Loading>Loading your decks…</Loading>}
        {/* Home opens offline too: a quiet line, not an alarm, when Yama can't be reached. */}
        {decks.isError && !decks.data && <p className="dim">Your decks will show here when Yama can be reached.</p>}
        {recent?.length === 0 && (
          <EmptyState
            variant="compact"
            action={
              <>
                <ButtonLink to="/decks/import">Add a deck</ButtonLink>
                <ButtonLink variant="outline" to="/lab?start=1">Start from a precon</ButtonLink>
              </>
            }
          >
            No decks yet. Import a list, or start from a precon.
          </EmptyState>
        )}
        {!!recent?.length && (
          <>
            <ul className="home-decks">
              {recent.map((d) => (
                <li key={d.id}>
                  <Link to={`/decks/${d.id}`} className="home-deck">
                    <span className="home-deck-art"><CardThumb src={d.commander_image} /></span>
                    <span className="home-deck-text">
                      <b>{d.name}</b>
                      {d.commanders.length > 0 && <span>{d.commanders.join(" and ")}</span>}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
            {pictured.length > 0 && <p className="small dim home-credit">{artCredits(pictured.map((d) => d.commander_artist))}</p>}
            <p className="home-more"><Link to="/decks">All your decks</Link></p>
          </>
        )}
      </section>}
      <section aria-labelledby="home-games-title">
        <h2 id="home-games-title">Your latest games</h2>
        {games.isPending && <Loading>Loading your games…</Loading>}
        {games.isError && !games.data && <p className="dim">Your games will show here when Yama can be reached.</p>}
        {latest?.length === 0 && <p className="dim">No games yet. A game you finish on the life counter, play online or log shows up here.</p>}
        {!!latest?.length && <RecentGameRows games={latest} from="/" />}
        <p className="home-more">
          <Link to="/table/games">All games</Link>
          <Link to="/group">Playgroup stats</Link>
        </p>
      </section>
      <NewDecks own={own} />
    </main>
  );
}
