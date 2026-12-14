// One table game: who played what, how it ended, and everything that happened, turn by turn. A
// game still going can be followed live from another device, or carried on here.

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { FORMATS, formatLabel, GAME_WORDS, matchAfter, noteText, replay, type MatchSetup, wonText, winConditionLabel, WIN_CONDITIONS, type LoggedEvent, type TableEvent, type TableFormat, type TableSetup, fmtDate, fmtDateTime, fmtTime } from "@yama/core";
import { Link, useLocation, useNavigate, useParams } from "react-router";
import { api, type DeckSummary, type GameDetail, type GameSeat } from "../api";
import { MythicNote } from "../bridges/mythic/MythicImport";
import { ArtMosaic } from "../components/ArtMosaic";
import { artCredits } from "../components/ArtPanel";
import { gone, NotHere } from "../components/QueryError";
import { BackLink, Button, ButtonLink, CardThumb, ErrorText, Loading } from "../components/ui";
import { usePageTitle } from "../pageTitle";
import { useCardArt } from "../components/useCardArt";
import { history } from "./history";
import { useLoggedQueue } from "./loggedQueue";
import { seatResultText, turnsText } from "./recent";
import { toDeckPower } from "./deckPower";
import { isLoggedGame, splitPair } from "./logEdit";
import { cardNamed, unionIdentity } from "./pickers";
import { deleteGame, resumeGame, useOutbox, useTable } from "./store";
import { LogGame } from "./TableHome";
import { isViewing } from "../viewingFlag";
import { joinFragment } from "./share";
import { clockFacts } from "./TableClock";
import "./home.css";
import { ask } from "../components/confirm";
import { HistoryEditor } from "./HistoryEditor";

const FORMAT_KEYS: TableFormat[] = FORMATS.map((f) => f.key);

/** The life counter's setup page, where a game opened from its Recent games goes back to. */
const SETUP = "/play/table";

const seatName = (s: GameSeat) => s.display_name ?? s.guest_name ?? `Player ${s.seat + 1}`;

/** The game as this device's table keeps it, from what the server stored. Art and colors come later. */
export function setupFromServer(g: GameDetail): { setup: TableSetup; log: LoggedEvent[] } {
  const log: LoggedEvent[] = g.events
    .filter((e) => !!e.payload && typeof e.payload === "object" && "type" in (e.payload as object))
    .map((e) => ({ seq: e.seq, at: e.created_at ?? g.started_at, event: e.payload as TableEvent }));
  // Finished-game facts may have been corrected after the table uploaded its events.
  // Reconcile the displayed terminal result, keeping the persisted event log untouched.
  if (g.status === "finished") {
    // Preserve mid-game player changes, but reconcile the final player at each seat.
    // Earlier names (including `was`) still describe who was there at that point.
    for (const seat of g.seats) {
      const last = log.findLastIndex(({ event }) => event.type === "player" && event.seat === seat.seat);
      const row = log[last];
      if (row?.event.type === "player") {
        log[last] = { ...row, event: {
          ...row.event,
          name: seatName(seat),
          memberId: seat.member_id ?? undefined,
          userId: seat.user_id ?? undefined,
        } };
      }
    }
    const terminal = log.findLastIndex(({ event }) => event.type === "finish");
    const row = log[terminal];
    if (row?.event.type === "finish") {
      log[terminal] = { ...row, event: {
        ...row.event,
        winnerSeat: g.winner_seat,
        winCondition: g.winner_seat === null ? undefined : WIN_CONDITIONS.find((c) => c.key === g.win_condition)?.key,
      } };
    }
  }
  // The server keeps a seat's newest commander; a seat that changed says what it started with.
  const started = new Map<number, { commanderName?: string; partnerName?: string }>();
  const finalSeatEvent = new Map<number, number>();
  log.forEach(({ event: e }, idx) => {
    if (e.type === "seat") {
      if (e.was && !started.has(e.seat)) started.set(e.seat, e.was);
      finalSeatEvent.set(e.seat, idx);
    }
  });
  // Refresh the final mid-game "seat" event with the server's current reading for that exact version
  // or stock precon (covers older events saved without deckPower and refreshes any stale/offline estimate).
  for (const s of g.seats) {
    const idx = finalSeatEvent.get(s.seat);
    const power = toDeckPower(s.deck_power);
    if (idx !== undefined && power) {
      const row = log[idx]!;
      const matchesVersion = !!s.deck_version_id && row.event.type === "seat" && row.event.deckVersionId === s.deck_version_id;
      const matchesPrecon = !s.deck_version_id && !!s.precon_id && row.event.type === "seat" && row.event.preconId === s.precon_id;
      if (row.event.type === "seat" && (matchesVersion || matchesPrecon)) {
        log[idx] = { ...row, event: { ...row.event, deckPower: power } };
      }
    }
  }
  // Its newest player too: a seat someone else took says who sat there first. The replay's
  // "player" event puts the newest one (member and account included) back.
  const firstPlayer = new Map<number, string>();
  for (const { event: e } of log) if (e.type === "player" && e.was && !firstPlayer.has(e.seat)) firstPlayer.set(e.seat, e.was.name);
  const match = matchFromServer(g);
  const setup: TableSetup = {
    id: g.id,
    startedAt: g.started_at,
    format: FORMAT_KEYS.includes(g.format as TableFormat) ? (g.format as TableFormat) : "commander",
    startingLife: g.starting_life ?? 40,
    playgroupId: g.playgroup_id ?? undefined,
    ...(match ? { match } : {}),
    players: g.seats.map((s) => {
      const now = splitPair(s);
      const before = started.get(s.seat);
      const { commander, partner } = before ? { commander: before.commanderName, partner: before.partnerName } : now;
      const firstName = firstPlayer.get(s.seat);
      return {
        seat: s.seat,
        name: firstName ?? seatName(s),
        memberId: firstName === undefined ? (s.member_id ?? undefined) : undefined,
        userId: firstName === undefined ? (s.user_id ?? undefined) : undefined,
        deckVersionId: before ? undefined : (s.deck_version_id ?? undefined),
        preconId: before || s.deck_version_id ? undefined : (s.precon_id ?? undefined),
        deckLabel: before ? commander : (s.deck_label ?? commander),
        deckPower: before ? undefined : toDeckPower(s.deck_power),
        commanderName: commander,
        partnerName: partner,
        // A commander's colors come from its card, looked up later; outside Commander, the deck's as picked.
        colorIdentity: commander ? "" : (s.colors ?? ""),
      };
    }),
  };
  return { setup, log };
}

/**
 * A game's place in its match, as the table keeps it, from the server's record: the score before
 * this game is stored with it, by this game's seats. A game saved before the score was kept
 * starts its count from nothing.
 */
export function matchFromServer(g: Pick<GameDetail, "match_id" | "match_game" | "match_best_of" | "match_wins" | "match_draws" | "seats">): MatchSetup | null {
  if (!g.match_id || !g.match_game || !g.match_best_of) return null;
  const wins = g.seats.map((s) => Math.max(0, g.match_wins?.[s.seat] ?? 0));
  return { id: g.match_id, bestOf: g.match_best_of, game: g.match_game, wins, draws: Math.max(0, g.match_draws ?? 0) };
}

/**
 * Where the match stood once this game was over (or stands while it goes on): "Sam won the
 * match 2–1", "Sam leads 1–0, best of 3". Read from this game's own score and result, so it
 * names this game's players.
 */
export function matchSummary(match: MatchSetup, g: Pick<GameDetail, "status" | "winner_seat" | "seats">): string {
  const finished = g.status === "finished";
  const after = finished ? matchAfter(match, g.winner_seat) : { wins: match.wins, result: null };
  const seats = g.seats;
  const name = (seat: number) => seatName(seats.find((s) => s.seat === seat)!);
  const won = (seat: number) => after.wins[seat] ?? 0;
  const score = (first: number) =>
    seats.length === 2 ? `${won(first)}–${won(seats.find((s) => s.seat !== first)!.seat)}` : seats.map((s) => `${seatName(s)} ${won(s.seat)}`).join(", ");
  const prefix = finished ? "After this game" : "Before this game";
  if (after.result && "winner" in after.result) return `${name(after.result.winner)} won the match ${score(after.result.winner)}.`;
  if (after.result) return `The match was a draw, ${score(seats[0]!.seat)}.`;
  if (seats.length !== 2) return `Best of ${match.bestOf}. ${prefix}: ${score(seats[0]!.seat)}.`;
  const [a, b] = seats as [GameSeat, GameSeat];
  if (won(a.seat) === won(b.seat)) return `Best of ${match.bestOf}. ${prefix}, level at ${score(a.seat)}.`;
  const lead = won(a.seat) > won(b.seat) ? a : b;
  return `Best of ${match.bestOf}. ${prefix}, ${seatName(lead)} leads ${score(lead.seat)}.`;
}

export function GameDetailPage() {
  const { id = "" } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const from = (location.state as { history?: string } | null)?.history;
  // Back to where the game was opened from: a page of Game history, Home, or the setup page.
  const back = from?.startsWith("/table/games?") || from?.startsWith("/group?") || from === "/" ? from : SETUP;
  const backText = back === SETUP ? "Life counter" : back === "/" ? "Home" : "Game history";
  const local = useTable();
  const game = useQuery({ queryKey: ["game", id], queryFn: ({ signal }) => api<GameDetail>(`/api/games/${id}`, { signal }) });
  const g = game.data;
  usePageTitle(g ? "Game" : null);
  const outbox = useOutbox();
  // An edit of this logged game saved while Yama couldn't be reached (loggedQueue.ts).
  const waitingEdit = useLoggedQueue().find((q) => q.body.id === id);
  const here = local.game?.setup.id === id;
  const busyElsewhere = !!local.game && !here;
  // Finished on this device and still uploading: it isn't going any more, whatever the server says.
  const uploading = outbox.some((o) => o.setup.id === id);
  const going = g?.status === "in_progress" && !uploading;
  // Viewing as someone, nothing this device records is theirs to upload.
  const mayContinue = !!g?.can_continue && !uploading && !isViewing();
  // Handed to someone else's device at the table: its creator may take it back here.
  const mayTakeBack = !!g?.can_take_back && !uploading && !isViewing();
  const live = useQuery({
    queryKey: ["table-live", id],
    queryFn: ({ signal }) => api<{ hosting: boolean; key?: string; relay?: "edge" | "server" }>(`/api/table/${id}/live`, { signal }),
    enabled: mayContinue,
    refetchInterval: 15_000,
  });
  const art = useCardArt(g?.seats.flatMap((s) => [splitPair(s).commander]) ?? []);
  /** The Log a game sheet: editing this game, or a new log starting from it. */
  const [sheet, setSheet] = useState<"edit" | "copy" | null>(null);
  const [editingHistory, setEditingHistory] = useState(false);
  useEffect(() => { setEditingHistory(false); }, [id]);
  // Both name the seats' decks from your list, so they open once that's here.
  const decks = useQuery({ queryKey: ["decks"], queryFn: ({ signal }) => api<DeckSummary[]>("/api/decks", { signal }), enabled: game.data?.mode === "in_person" });

  const carryOn = useMutation({
    // From the game as just read again (taking it back), else as this page shows it.
    mutationFn: async (fresh?: GameDetail) => {
      const { setup, log } = setupFromServer(fresh ?? g!);
      // Art and colors for each seat, looked up again (the server keeps only the names).
      const players = await Promise.all(
        setup.players.map(async (p) => {
          const [c, partner] = await Promise.all([p.commanderName ? cardNamed(p.commanderName) : null, p.partnerName ? cardNamed(p.partnerName) : null]);
          return {
            ...p,
            colorIdentity: c || partner ? unionIdentity(c?.color_identity, partner?.color_identity) : p.colorIdentity,
            art: c?.image_art_crop ?? undefined,
            artist: c?.artist ?? undefined,
            partnerArt: partner?.image_art_crop ?? undefined,
            partnerArtist: partner?.artist ?? undefined,
          };
        }),
      );
      resumeGame({ ...setup, players }, log);
    },
    onSuccess: () => navigate("/table/play"),
  });
  const takeBack = useMutation({
    mutationFn: async () => {
      const yes = await ask({
        title: "Take the game back?",
        body: `${g?.kept_by_name ?? "The other"}'s device stops saving it to Yama, and this one carries on from the last change Yama has. Only if that device is done with it.`,
        confirm: "Take it back",
      });
      if (!yes) return null;
      await api(`/api/table/${id}/take-back`, { method: "POST" });
      // Carry on from everything the other device saved, not from what this page loaded.
      return (await game.refetch({ throwOnError: true })).data ?? null;
    },
    onSuccess: (fresh) => fresh && carryOn.mutate(fresh),
  });

  const qc = useQueryClient();
  const remove = useMutation({
    mutationFn: () => deleteGame(id),
    // Offline, it's gone from this device now and from Yama once the connection is back.
    onSuccess: () => {
      for (const key of ["games", "stats", "deck-results", "game"]) void qc.invalidateQueries({ queryKey: [key] });
      navigate(back, { replace: true });
    },
  });

  if (game.isLoading) return <Loading page>Loading the game…</Loading>;
  if (!g) {
    if (gone(game.error)) {
      return (
        <main className="page">
          <NotHere>This game isn't in your account. It may have been deleted, or it was played by a playgroup you aren't in.</NotHere>
        </main>
      );
    }
    return (
      <main className="page">
        <p><Link to={back}>{backText}</Link></p>
        <ErrorText error={game.error ?? new Error("That game isn't here.")} />
      </main>
    );
  }

  const winner = g.seats.find((s) => s.seat === g.winner_seat);
  const first = g.seats.find((s) => s.seat === g.first_seat);
  const shown = g.seats.map((s) => art.get(splitPair(s).commander ?? "")).filter((a) => !!a?.art);
  const { setup, log } = setupFromServer(g);
  const lines = history(setup, log);
  // The table as its record leaves it: who is out, whether or not a turn was saved with it.
  const table = replay(setup, log);
  const turns: { turn: number; lines: typeof lines }[] = [];
  for (const l of lines) {
    const last = turns[turns.length - 1];
    if (last && last.turn === l.turn) last.lines.push(l);
    else turns.push({ turn: l.turn, lines: [l] });
  }
  // A table that never passed the turn has one long "turn": no headings for it.
  const counted = log.some((l) => l.event.type === "pass_turn");
  const how = winConditionLabel(g.win_condition);
  // Logged after it was played (Log a game): finished, with nothing from the table. A note
  // doesn't say so; any game can carry one.
  const logged = isLoggedGame(g);
  const title = going ? GAME_WORDS.going : winner ? wonText(seatName(winner)) : g.status === "finished" ? GAME_WORDS.draw : "Game";
  const facts = [
    // A logged game was given a day, not a time: the hour stored with it is the form's own.
    `${logged ? fmtDate(g.started_at, { weekday: "long", year: false }) : fmtDateTime(g.started_at, { weekday: "long", year: false })}.`,
    `${formatLabel(setup.format)}, ${g.seats.length} players at ${setup.startingLife} life.`,
    g.turns ? `${turnsText(g)}.` : null,
    how ? `Won by ${how.toLowerCase()}.` : null,
    first ? `${seatName(first)} went first.` : null,
    // How long it ran, from the times its record keeps (nothing for a game logged afterwards).
    // Turn figures only when every pass carries its own time (an old record's may not).
    ...(logged ? [] : clockFacts(setup, log, g.events.every((e) => e.kind !== "pass_turn" || !!e.created_at))),
    // What the table wrote, as written (the old fixed "Logged after the game" isn't a note).
    noteText(g.note),
  ].filter(Boolean);

  return (
    <main className="page game-detail">
      <BackLink inline to={back} label={back === SETUP ? "Back to the life counter" : back === "/" ? "Back to Home" : "Back to game history"} text={backText} />
      <header className="gd-head">
        <ArtMosaic className="gd-art" arts={(winner ? [art.get(splitPair(winner).commander ?? "")] : shown).filter((a) => !!a?.art).slice(0, 4).map((a) => a!.art)} />
        <div className="gd-title">
          <h1>{title}</h1>
          <p className="dim">{facts.join(" ")}</p>
          {g.playgroup_id && <Link to={`/group?playgroup=${encodeURIComponent(g.playgroup_id)}&view=games`}>Playgroup history</Link>}
          {g.mode === "in_person" && <MythicNote gameId={g.id} />}
          {waitingEdit && (
            <p className="small dim" role="status">
              An edit to this game made on this device hasn't reached Yama yet{waitingEdit.error ? ` (${waitingEdit.error})` : ""}. This page shows what Yama has; the edit uploads on its own.
            </p>
          )}
          {g.mode === "in_person" && !going && !isViewing() && (
            <div className="row">
              {g.can_manage_history && !uploading && <Button onClick={() => setEditingHistory(true)}>Edit playgroup and players</Button>}
              {g.can_edit && <Button disabled={!decks.data && !decks.isError} onClick={() => setSheet("edit")}>Edit this game</Button>}
              <Button disabled={!decks.data && !decks.isError} onClick={() => setSheet("copy")}>Log another like this</Button>
            </div>
          )}
        </div>
      </header>
      {editingHistory && <HistoryEditor key={g.id} ids={[g.id]} onClose={() => setEditingHistory(false)} />}
      {sheet && <LogGame editing={sheet === "edit" ? g : undefined} copyFrom={sheet === "copy" ? g : undefined} onClose={() => setSheet(null)} />}

      {going && (
        <section className="gd-going" aria-label="This game is still going">
          {here ? (
            <Button variant="primary" onClick={() => navigate("/table/play")}>Back to the table</Button>
          ) : mayContinue ? (
            <>
              <div className="row">
                {live.data?.hosting && (
                  <ButtonLink variant="primary" to={`/table/join/${g.id}${live.data.key ? joinFragment(live.data.key, live.data.relay ?? "edge") : ""}`}>Follow it live</ButtonLink>
                )}
                <Button className={live.data?.hosting ? "" : "primary"} disabled={busyElsewhere || carryOn.isPending} onClick={() => carryOn.mutate(undefined)}>
                  {carryOn.isPending ? "Opening…" : "Continue on this device"}
                </Button>
              </div>
              <p className="small dim">
                {busyElsewhere
                  ? "This device already has a game going. Finish or discard it first."
                  : live.data?.hosting
                    ? "Your other device is sharing this game right now. Follow it to see and change totals there; continue here only if that device is done with it."
                    : "Picks up from the last change Yama saved. If the other device is still running the game, its newest taps may not be here yet."}
              </p>
              <ErrorText error={carryOn.error} />
            </>
          ) : g.kept_by_name ? (
            <>
              <p className="small dim">{g.kept_by_name}'s device is keeping this game: it was handed over at the table.</p>
              {mayTakeBack && (
                <div className="row">
                  <Button disabled={busyElsewhere || takeBack.isPending || carryOn.isPending} onClick={() => takeBack.mutate()}>
                    {takeBack.isPending || carryOn.isPending ? "Taking it back…" : "Take it back to this device"}
                  </Button>
                </div>
              )}
              {mayTakeBack && busyElsewhere && <p className="small dim">This device already has a game going. Finish or discard it first.</p>}
              <ErrorText error={takeBack.error ?? carryOn.error} />
            </>
          ) : (
            <p className="small dim">Whoever started this game can carry it on from their devices.</p>
          )}
        </section>
      )}

      {setup.match && (
        <section aria-labelledby="gd-match" className="gd-match">
          <h2 id="gd-match">Match</h2>
          <p>{matchSummary(setup.match, { ...g, status: going ? "in_progress" : g.status })}</p>
          <ol className="gd-match-games">
            {(g.match_games ?? []).map((m) => {
              const what = m.status !== "finished" ? GAME_WORDS.going : m.winner ? wonText(m.winner) : GAME_WORDS.draw;
              return (
                <li key={m.id}>
                  {m.id === g.id ? <span aria-current="page">Game {m.game}, this game: {what}</span> : <Link to={`/table/games/${m.id}`} state={location.state}>Game {m.game}: {what}</Link>}
                </li>
              );
            })}
          </ol>
        </section>
      )}

      <section aria-labelledby="gd-seats">
        <h2 id="gd-seats">Players</h2>
        <ol className="gd-seats">
          {g.seats.map((s) => {
            const { commander, partner } = splitPair(s);
            const a = art.get(commander ?? "");
            const result = seatResultText(s, {
              won: s.seat === g.winner_seat,
              going,
              knocked: table.players.find((p) => p.seat === s.seat)?.eliminated,
              name: (seat) => {
                const o = g.seats.find((x) => x.seat === seat);
                return o && seatName(o);
              },
            });
            return (
              <li key={s.seat} className="gd-seat">
                <span className="gd-seat-art">{a?.art && <CardThumb src={a.art} />}</span>
                <span className="gd-seat-text">
                  <span className="gd-seat-name">{seatName(s)}</span>
                  {commander ? <span className="small dim">{partner ? `${commander} and ${partner}` : commander}</span> : setup.format === "commander" && <span className="small dim">No commander saved</span>}
                </span>
                <span className="gd-seat-result">
                  <span>{result}</span>
                  {s.fun != null && <span className="small dim">Fun {s.fun} of 5</span>}
                </span>
              </li>
            );
          })}
        </ol>
        {shown.length > 0 && <p className="small dim">{artCredits(shown.map((a) => a!.artist))}</p>}
      </section>

      <section aria-labelledby="gd-history">
        <h2 id="gd-history">What happened</h2>
        {turns.length === 0 ? (
          <p className="dim">{logged ? "Logged after the game, so there's no play-by-play." : "Nothing saved yet."}</p>
        ) : (
          <ol className="gd-turns">
            {turns.map((t, i) => (
              <li key={`${t.turn}:${i}`}>
                {counted && <h3>Turn {t.turn}</h3>}
                <ul>
                  {t.lines.map((l) => (
                    <li key={l.seq}>
                      <span className="gd-time num">{fmtTime(l.at)}</span>
                      {l.text}
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ol>
        )}
      </section>

      {g.can_delete && !isViewing() && (
        <section className="gd-delete" aria-label="Delete this game">
          <Button
            variant="outline" className="bad"
            disabled={remove.isPending}
            onClick={async () => (await ask({ title: "Delete this game from Yama?", body: "It comes out of the history and stats for everyone who played. This can't be undone.", confirm: "Delete game", danger: true })) && remove.mutate()}
          >
            {remove.isPending ? "Deleting…" : "Delete this game"}
          </Button>
          <p className="small dim">Only you can, since you recorded it. Use it for a test game or one entered by mistake.</p>
          <ErrorText error={remove.error} />
        </section>
      )}
    </main>
  );
}
