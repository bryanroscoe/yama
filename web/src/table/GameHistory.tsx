import { useEffect, useState, type ReactNode } from "react";
import { isViewing } from "../viewingFlag";
import { HistoryEditor } from "./HistoryEditor";
import { useQuery } from "@tanstack/react-query";
import { GAME_WORDS } from "@yama/core";
import { Link, useLocation, useNavigationType, useSearchParams } from "react-router";
import { api, type GameRow, type GameSeat, type Playgroup } from "../api";
import { useMe } from "../auth";
import { Button, ButtonLink, CardThumb, EmptyState, ErrorText, Field, Loading, Pager } from "../components/ui";
import { usePendingDeletes } from "./store";
import { isPlaceholderName } from "./playerNames";
import { recentGameText, turnsText } from "./recent";
import "./gameHistory.css";
import { fmtDate } from "@yama/core";
import { BugButton } from "../bugs/BugButton";
import { useBatchedCardArt } from "../components/useCardArt";
import { ArtCredits } from "../components/ArtPanel";

const FILTERS = [["all", "All games"], ["unfinished", "Unfinished"], ["unnamed", "Unnamed"], ["ungrouped", "No playgroup"]] as const;
const PAGE_SIZE = 50;


function HistoryControls({ embedded, children, onToggle }: { embedded: boolean; children: ReactNode; onToggle: (open: boolean) => void }) {
  return embedded ? <details className="gh-controls" onToggle={(e) => onToggle(e.currentTarget.open)}><summary>Search and manage games</summary><div className="gh-controls-body">{children}</div></details> : <>{children}</>;
}

/**
 * Why a page of the history is empty: the account has no games at all ("none"), a filter or a
 * search found nothing ("no-match"), or the page is past the last game ("past-end").
 */
export function emptyHistory({ filter, search, offset }: { filter: string; search: string; offset: number }): "none" | "no-match" | "past-end" {
  if (offset > 0) return "past-end";
  return filter !== "all" || search.trim() ? "no-match" : "none";
}

/**
 * "Kelly (Atraxa)": a seat's player and what they played. The computer's seat online is named
 * after its commander, so the commander isn't said twice.
 */
export function seatLine(s: Pick<GameSeat, "seat" | "display_name" | "commander_name">): string {
  const who = s.display_name?.trim() || `Seat ${s.seat + 1}`;
  return s.commander_name && s.commander_name.trim() !== who ? `${who} (${s.commander_name})` : who;
}

/** Keep group and ungrouped scopes mutually exclusive while preserving search and order. */
export function historyQuery(params: URLSearchParams, key: string, value: string): URLSearchParams {
  const next = new URLSearchParams(params);
  next.set(key, value);
  if (key !== "offset") next.delete("offset");
  if (key === "playgroup" && value && next.get("filter") === "ungrouped") next.delete("filter");
  if (key === "filter" && value === "ungrouped") next.delete("playgroup");
  return next;
}

export function GameHistoryPage({ embeddedGroup }: { embeddedGroup?: Playgroup } = {}) {
  const [controlsOpen, setControlsOpen] = useState(false);
  const me = useMe().data;
  const [params, setParams] = useSearchParams();
  const filter = FILTERS.some(([key]) => key === params.get("filter")) ? params.get("filter")! : "all";
  const playgroup = embeddedGroup?.id ?? params.get("playgroup") ?? "";
  const groups = useQuery({ queryKey: ["playgroups"], queryFn: ({ signal }) => api<Playgroup[]>("/api/playgroups", { signal }), enabled: !!me });
  const group = embeddedGroup ?? groups.data?.find((g) => g.id === playgroup);
  const [selected, setSelected] = useState<string[]>([]);
  const [assigning, setAssigning] = useState(false);
  const scope = params.toString();
  useEffect(() => { setSelected([]); setAssigning(false); }, [scope]);
  const order = params.get("order") === "oldest" ? "oldest" : "newest";
  const search = params.get("q") ?? "";
  const location = useLocation();
  const navigationType = useNavigationType();
  const [searchDraft, setSearchDraft] = useState(search);
  // URL replacements can commit after another character was typed. Keep the input's
  // synchronous draft; only Back/Forward or a new navigation should replace it.
  useEffect(() => {
    if (navigationType !== "REPLACE") setSearchDraft(search);
  }, [location.key, navigationType, search]);
  const rawOffset = Number(params.get("offset") ?? 0);
  const offset = Number.isInteger(rawOffset) && rawOffset >= 0 && rawOffset <= 4_294_967_295 ? rawOffset : 0;
  const query = new URLSearchParams({ filter, order, q: search, offset: String(offset) });
  if (playgroup) query.set("playgroup", playgroup);
  const games = useQuery({
    queryKey: ["games", "history", me?.id, filter, order, search, offset, playgroup],
    queryFn: ({ signal }) => api<{ games: GameRow[]; has_more: boolean }>(`/api/games/history?${query}`, { signal }),
    enabled: !!me,
  });
  const deleting = usePendingDeletes();
  const shown = games.data?.games.filter((g) => !deleting.includes(g.id)) ?? [];
  // Nothing to show, for one of three reasons, each with its own way on.
  // (A page whose games are all waiting to be deleted, with more after it, just pages on.)
  const art = useBatchedCardArt(embeddedGroup ? shown.flatMap((g) => g.seats.map((seat) => seat.commander_name)) : []);
  const Container = embeddedGroup ? "section" : "main";
  const empty = games.data && shown.length === 0 && !games.data.has_more ? emptyHistory({ filter: playgroup ? "group" : filter, search, offset }) : null;
  const change = (key: string, value: string, replace = false) => {
    // BrowserRouter updates the address before its React transition commits. A quick filter
    // change followed by typing must build on that address, not the previous render's params.
    const next = historyQuery(new URLSearchParams(window.location.search), key, value);
    setParams(next, { replace });
  };

  const historyParams = new URLSearchParams(params);
  if (embeddedGroup) historyParams.set("playgroup", embeddedGroup.id);
  return (
    <Container className={embeddedGroup ? "game-history gh-embedded" : "page game-history"}>
      {!embeddedGroup ? <>
      <header className="gh-head">
        <nav className="gh-crumbs" aria-label="Related pages"><Link to="/play/table">Life counter</Link><Link to={playgroup ? `/group?playgroup=${encodeURIComponent(playgroup)}&view=stats` : "/group?view=stats"}>Playgroup stats</Link></nav>
        <div className="head-with-bug"><h1>{group ? `${group.name} games` : "Game history"}</h1><BugButton /></div>
      </header>
      <p className="dim">Review every game, assign old games to a playgroup, or correct players in games you recorded.</p>
      </> : <p className="dim">Open a game to see its players, result and saved history.</p>}
      <HistoryControls embedded={!!embeddedGroup} onToggle={(open) => { setControlsOpen(open); if (!open) { setSelected([]); setAssigning(false); } }}>
      <div className="gh-filters" role="group" aria-label="Show games">
        {FILTERS.filter(([key]) => !embeddedGroup || key !== "ungrouped").map(([key, label]) => <Button key={key} aria-pressed={filter === key} onClick={() => change("filter", key)}>{label}</Button>)}
      </div>
      {!embeddedGroup && <Field label="Playgroup"><select value={playgroup} onChange={(e) => change("playgroup", e.target.value)}><option value="">My games, all playgroups</option>{playgroup && !group && <option value={playgroup}>Selected playgroup</option>}{groups.data?.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}</select></Field>}
      <div className="gh-search">
        <Field label="Find a player or commander"><input type="search" value={searchDraft} maxLength={100} placeholder="Kelly, Atraxa…" onChange={(e) => { setSearchDraft(e.target.value); change("q", e.target.value, true); }} /></Field>
        <Field label="Order"><select value={order} onChange={(e) => change("order", e.target.value)}><option value="newest">Newest first</option><option value="oldest">Oldest first</option></select></Field>
      </div>
      {filter === "ungrouped" && <p className="dim">Games without a playgroup. Select games you recorded to assign several at once.</p>}
      {filter === "unfinished" && <p className="dim">Games still going, or abandoned.</p>}
      {filter === "unnamed" && <p className="dim">Games with an unnamed human seat or a temporary name like Player 2, Guest 1 or Dude 2.</p>}
      {!isViewing() && shown.some((g) => g.can_manage_history) && <div className="row" role="group" aria-label="Assign recorded games"><Button onClick={() => setSelected(shown.filter((g) => g.can_manage_history).map((g) => g.id))}>Select recorded games on this page</Button><Button disabled={!selected.length} onClick={() => setAssigning(true)}>Assign {selected.length || "selected"} games</Button>{!!selected.length && <Button onClick={() => setSelected([])}>Clear selection</Button>}</div>}
      {embeddedGroup && <ButtonLink variant="outline" to="/table/games?filter=ungrouped">Assign past games</ButtonLink>}
      </HistoryControls>
      <ErrorText error={games.error ?? groups.error} />
      {embeddedGroup && games.data && <p className="dim" role="status">{shown.length} {shown.length === 1 ? "game" : "games"}{games.data.has_more || offset > 0 ? " on this page" : " in this playgroup"}{search ? ` matching “${search}”` : ""}{filter !== "all" ? " with the selected filter" : ""}</p>}
      {assigning && <HistoryEditor ids={selected} onClose={() => setAssigning(false)} onSaved={() => setSelected([])} />}
      {games.isPending && <Loading>Loading games…</Loading>}
      {empty === "none" && (
        <EmptyState
          title="No games yet"
          action={
            <>
              <ButtonLink variant="primary" to="/play/table">Start a game</ButtonLink>
              <ButtonLink variant="outline" to="/play/table" state={{ log: true }}>Log one you played</ButtonLink>
            </>
          }
        >
          Games you play at the table, online or log afterwards are listed here.
        </EmptyState>
      )}
      {empty === "no-match" && (
        <EmptyState action={playgroup && filter === "all" && !search.trim() ? <ButtonLink variant="outline" to="/table/games?filter=ungrouped">Assign past games</ButtonLink> : <ButtonLink variant="outline" to={playgroup ? `/table/games?playgroup=${encodeURIComponent(playgroup)}` : "/table/games"}>Show all games</ButtonLink>}>
          {playgroup && filter === "all" && !search.trim() ? "No games in this playgroup yet." : <>No games match{search ? ` “${search}”` : ""}{filter === "unfinished" ? " among unfinished games" : filter === "unnamed" ? " among games with unnamed players" : ""}.</>}
        </EmptyState>
      )}
      {empty === "past-end" && (
        <EmptyState action={<Button variant="outline" onClick={() => change("offset", "0")}>Back to the first page</Button>}>
          No more games on this page.
        </EmptyState>
      )}
      <ol className="gh-list">
        {shown.map((g) => {
          const text = recentGameText(g);
          const unnamed = g.seats.filter((s) => !s.ai_kind && (!s.display_name?.trim() || isPlaceholderName(s.display_name)));
          return (
            <li key={g.id}>
              {!isViewing() && (!embeddedGroup || controlsOpen) && g.can_manage_history && <label className="gh-select"><input type="checkbox" checked={selected.includes(g.id)} onChange={(e) => setSelected((old) => e.target.checked ? [...old, g.id] : old.filter((id) => id !== g.id))} />Select game from {fmtDate(g.started_at)}</label>}
              <Link className="gh-game" to={g.mode === "in_person" ? `/table/games/${g.id}` : `/play/${g.id}`} state={{ history: `${embeddedGroup ? "/group" : "/table/games"}?${historyParams}` }}>
                <span className="gh-game-head"><b>{g.status === "abandoned" ? GAME_WORDS.abandoned : text.title}{text.with ? ` with ${text.with}` : ""}</b><time dateTime={g.started_at}>{fmtDate(g.started_at)}</time></span>
                {embeddedGroup ? <span className="gh-commanders">{g.seats.map((seat) => <span className="gh-commander" key={seat.seat}><CardThumb src={art.get(seat.commander_name ?? "")?.art} fallback={<span className="gh-art-placeholder" aria-hidden="true" />} /><span><b>{seat.display_name || `Seat ${seat.seat + 1}`}</b><span>{seat.commander_name || "Commander not recorded"}</span></span></span>)}</span> : <span className="gh-players">{g.seats.map(seatLine).join(", ")}</span>}
                <span className="gh-meta">{g.playgroup_id ? groups.data?.find((group) => group.id === g.playgroup_id)?.name ?? "Assigned playgroup" : "No playgroup"}</span>
                <span className="gh-meta">{g.status === "in_progress" ? GAME_WORDS.going : g.status === "abandoned" ? GAME_WORDS.abandoned : GAME_WORDS.finished}{unnamed.length ? `, ${unnamed.length} unnamed ${unnamed.length === 1 ? "player" : "players"}` : ""}{g.turns ? `, ${turnsText(g)}` : ""}</span>
              </Link>
            </li>
          );
        })}
      </ol>
      {embeddedGroup && art.size > 0 && <ArtCredits artists={[...art.values()].map((a) => a.artist)} />}
      {/* One page of games, or none, has nothing to page through. */}
      {(offset > 0 || games.data?.has_more) && (
        <Pager
          label="Game history pages"
          page={Math.floor(offset / PAGE_SIZE) + 1}
          busy={games.isPending}
          onPrevious={offset > 0 ? () => change("offset", String(Math.max(0, offset - PAGE_SIZE))) : undefined}
          onNext={games.data?.has_more ? () => change("offset", String(offset + PAGE_SIZE)) : undefined}
        />
      )}
    </Container>
  );
}
