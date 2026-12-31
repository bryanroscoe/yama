import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FORMATS, formatDeckPower, formatLabel, identityName, MATCH_LENGTHS, newMatch, parseDeckPower, wonText, type DeckPower, type FunRating, type PlayerSetup, type TableFormat, type TableSetup, type WinCondition, fmtDateTime } from "@yama/core";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { api, type DeckSummary, type GameDetail, type GameRow, type Playgroup } from "../api";
import { signInPath, useMe } from "../auth";
import { ArtPanel, artCredits } from "../components/ArtPanel";
import { ActionBar, Button, CheckRow, Dialog, ErrorText, Loading, PageHeader, Pips, Segmented } from "../components/ui";
import { FirstPlayerPicker, FunPicker, KnockoutPicker, NotePicker, WinConditionPicker, type KnockoutAnswer } from "../components/GameCapture";
import { localDay } from "./versions";
import { discardLogged, queueLogged, sendLogged, signedInUser, useLoggedQueue, worthKeeping, type LoggedGame } from "./loggedQueue";
import { afterRemoving, applyDraftPatch, applySeatPatch, withDraftIds, emptySeat, fitSeatsToGroup, patchSeat, personPatch, seatDeckLabel, seatHolds, rebuildForGroup, stillHolds, togglePerson, withHandles, withoutGroup, type SeatDraft, type SeatPatch } from "./seats";
import { matchDecks, yourDeckPatch } from "./deckMatch";
import { PickDecks } from "./PickDecks";
import { discardGame, dropGuestGames, saveGuestGames, startGame, sync, useGuestGames, useWaitingGuestGame, useOutbox, usePendingDeletes, useRejected, useSyncStatus, useTable, DISCARD_GAME } from "./store";
import { isGuest } from "../guest";
import { LayoutPicker, LayoutSketch } from "./LayoutPicker";
import { useLayoutChoice } from "./layouts";
import { panelArt, useShowArt } from "./art";
import { RecentGameRows } from "./RecentGameRows";
import { localGameRow } from "./recent";
import { ShowMore } from "../components/Pager";
import { resolveDraft, type CommanderDraft, type Person } from "./pickers";
import { availablePeople, deckCommanders, SeatEditor, usePeople } from "./SeatEditor";
import { reconcileRestoredSeat, seatDeckPower, toDeckPower } from "./deckPower";
import { gameSummary } from "./history";
import { formFromGame, seatResults, settleRebuilt } from "./logEdit";
import { useFormChanges } from "./formChanges";
import { UnsavedPrompt, useUnsavedChanges } from "../unsaved";
import { useHosting } from "./share";
import { SharedTables } from "./SharedTables";
import { forgetTable, followedTable } from "./following";
import { readLastSetup, writeLastSetup } from "./lastSetup";
import { tablePlay } from "./playLoader";
import "./seats.css";
import "./home.css";
import { ask } from "../components/confirm";
import { BugButton } from "../bugs/BugButton";


/** Laptop layout (the rail and inline seat cards) from 900 px, as in styles.css. */
function useWide(): boolean {
  const query = "(min-width: 900px)";
  const [wide, setWide] = useState(() => typeof window !== "undefined" && window.matchMedia(query).matches);
  useEffect(() => {
    const m = window.matchMedia(query);
    const on = () => setWide(m.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return wide;
}

/** Where a seat sits, going clockwise from the person nearest this device (the life counter's layout). */
export function seatWhere(i: number, n: number): string {
  if (i === 0) return "nearest this device";
  if (n === 2) return "across";
  if (i === n - 1) return "right";
  if (i === 1 && n >= 4) return "left";
  return "across";
}

/**
 * The game just saved at the table: the life counter comes back here with
 * `{ saved: { gameId, winner } }` in the navigation state (`winner` null for a draw, or when
 * nobody said).
 */
export function savedFromState(state: unknown): { gameId: string; winner: string | null } | null {
  const saved = (state as { saved?: { gameId?: unknown; winner?: unknown } } | null)?.saved;
  if (!saved || typeof saved.gameId !== "string" || !saved.gameId) return null;
  return { gameId: saved.gameId, winner: typeof saved.winner === "string" && saved.winner.trim() ? saved.winner.trim() : null };
}

/**
 * What can be said of the game just saved. `waiting`: still to upload, so it has no page yet.
 * `refused`: Yama wouldn't take it, so "Saved" would be wrong and its link dead; the "couldn't be
 * saved" line speaks for it. The upload runs once the game is saved, so it is usually refused
 * after this page has opened: this is asked again as the lists change.
 */
export function savedStanding(gameId: string, guest: boolean, waiting: string[], refused: string[]): "device" | "waiting" | "refused" | "page" {
  if (guest) return "device";
  if (refused.includes(gameId)) return "refused";
  return waiting.includes(gameId) ? "waiting" : "page";
}

export function TableHome() {
  const { game, state } = useTable();
  const hosting = useHosting();
  const outbox = useOutbox();
  const rejected = useRejected();
  const logged = useLoggedQueue();
  // Waiting to go up, and the ones with a reason they haven't (refused, or failing so far).
  const loggedWaiting = logged.filter((q) => !q.error);
  const loggedRefused = logged.filter((q) => q.error);
  const syncStatus = useSyncStatus();
  const navigate = useNavigate();
  const showArt = useShowArt();
  const guest = isGuest();
  // From Start until the table opens, the setup page stays: swapping it for the saved game put
  // other links under a second press, which opened an old game instead.
  const [starting, setStarting] = useState(false);
  // Said once, on arriving from the table: the state is cleared, so a reload or Back doesn't
  // say it again.
  const location = useLocation();
  const [saved] = useState(() => savedFromState(location.state));
  useEffect(() => {
    if (saved) void navigate(".", { replace: true, state: null });
    // Once, when the page opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // A game with no account stays on this device, and one still waiting to upload has no page yet.
  const savedIs = saved && savedStanding(saved.gameId, guest, outbox.map((o) => o.setup.id), rejected.map((r) => r.game.setup.id));
  const savedHasPage = savedIs === "page";
  // The life counter's code, ready before anyone presses Start.
  useEffect(() => {
    const idle = window.requestIdleCallback ?? ((fn: () => void) => window.setTimeout(fn, 1500));
    idle(() => tablePlay.prefetch());
  }, []);
  // Why games are still on this device: beside Recent games' upload status, not under its links.
  const notes = (
    <>
      {outbox.length > 0 && <ErrorText small error={syncStatus.error} />}
      {/* Games logged while Yama couldn't be reached: waiting to go up, or refused when they did. */}
      {!guest && loggedWaiting.length > 0 && (
        <p className="small dim" role="status">
          {loggedWaiting.length} logged {loggedWaiting.length === 1 ? "game is" : "games are"} kept on this device and will upload when Yama answers.
        </p>
      )}
      {!guest && loggedRefused.map((q) => (
        <p key={q.body.id} className="small error">
          A game you logged {q.refused ? "couldn't be saved to Yama" : "hasn't uploaded yet"} ({q.error}). It's kept on this device{q.refused ? "" : " and will be tried again"}.{" "}
          <Button variant="quiet" size="small" onClick={async () => (await ask({ title: "Throw away this logged game?", body: "This device has the only copy of this save of it.", confirm: "Discard it", danger: true })) && discardLogged(q.body.id)}>Discard it</Button>
        </p>
      ))}
      {!guest && rejected.length > 0 && (
        <p className="small error">
          {rejected.length} finished {rejected.length === 1 ? "game" : "games"} couldn't be saved to Yama ({rejected[rejected.length - 1]!.error}). {rejected.length === 1 ? "It's" : "They're"} kept on this device.
        </p>
      )}
    </>
  );

  return (
    <main className="page table-home">
      {!guest && <SaveGuestGames />}
      <SharedTables localGameId={game?.setup.id} />
      {saved && savedIs !== "refused" && (
        <p className="saved-line" role="status">
          {saved.winner ? `Saved: ${wonText(saved.winner)}.` : "Saved the game."}
          {savedHasPage && <> <Link to={`/table/games/${saved.gameId}`}>{saved.winner ? "See the game." : "See it."}</Link></>}
          {guest && " It's kept on this device."}
        </p>
      )}
      {game && state && !starting ? (
        <section className="stack" style={{ marginBottom: "2rem" }}>
          <PageHeader
            title="Saved game on this device"
            sub={
              <>
                <p className="small dim">Started {fmtDateTime(game.setup.startedAt)}. Resume it only if this is the game you’re playing.</p>
                <p className="dim" style={{ margin: 0 }}>{gameSummary(state)}</p>
              </>
            }
          />
          <ol className="ip-rows" aria-label="Choose a player to go back to the table">
            {state.players.map((p) => {
              const art = showArt ? panelArt(p) : null;
              const power = state.setup.format === "commander" ? parseDeckPower(p.deckPower) : undefined;
              return (
                <li key={p.seat}>
                  <Button className="ip-row-btn" onClick={() => navigate("/table/play")} aria-label={`${p.name}, ${p.eliminated ? "out" : `${p.life} life`}${power ? `, ${formatDeckPower(power)}` : ""}. Back to the table`}>
                  <ArtPanel as="span" className="ip-row" art={art} artist={p.artist} wash="left" credit={false}>
                    <span className="ip-text">
                      <span className="ip-name">
                        {p.name}
                        {p.colorIdentity && <Pips identity={p.colorIdentity} />}
                      </span>
                      {(p.commanderName || power) && (
                        <span className="ip-cmdr">
                          {p.commanderName}
                          {p.commanderName && power ? ", " : ""}
                          {power ? formatDeckPower(power) : ""}
                        </span>
                      )}
                    </span>
                    <span className="ip-life num">{p.eliminated ? "Out" : p.life}</span>
                  </ArtPanel>
                  </Button>
                </li>
              );
            })}
          </ol>
          {showArt && state.players.some((p) => panelArt(p)) && (
            <p className="small dim" style={{ margin: 0 }}>{artCredits(state.players.filter((p) => panelArt(p)).map((p) => p.artist))}</p>
          )}
          <div className="row">
            <Button variant="primary" onClick={() => navigate("/table/play")}>Back to the table</Button>
            <Button variant="quiet" disabled={hosting.following === game.setup.id} onClick={async () => (await ask(DISCARD_GAME)) && discardGame()}>
              Discard
            </Button>
          </div>
          {guest && <GuestNote />}
        </section>
      ) : (
        <NewGame starting={starting} onStarting={() => setStarting(true)} onStart={(share) => navigate("/table/play", { state: { share, fresh: true } })} />
      )}

      {guest ? <>{notes}<GuestGames /></> : <RecentGames
        notes={notes}
        waiting={
          outbox.length > 0 ? (
            <span className="rg-waiting" role="status">
              <span className="status-dot warn" aria-hidden="true" />
              {outbox.length} {outbox.length === 1 ? "game" : "games"} waiting to upload
              <Button variant="quiet" size="small" onClick={() => void sync()} disabled={syncStatus.syncing}>
                Upload now
              </Button>
            </span>
          ) : null
        }
      />}
    </main>
  );
}

/**
 * Counting without an account: what that means, and the way to sign in. A quiet line under the
 * button that starts the game, so nothing stands between someone at a table and the counter.
 */
function GuestNote() {
  return (
    <p className="small dim guest-note">
      No account needed. Games stay on this device.{" "}
      {/* Back here once signed in, where the games counted as a guest are offered to the account. */}
      <Link to={signInPath("/play/table")}>Sign in</Link> to share the table and keep your games and decks.
    </p>
  );
}

/** Guest games listed before "Show all". */
const GUEST_GAMES_SHOWN = 5;

/**
 * Signed out: the games counted on this device, newest first. They have no page of their own
 * (nothing is on Yama), so the rows don't open; signing in offers to save them to the account.
 */
function GuestGames() {
  const games = useGuestGames();
  const [all, setAll] = useState(false);
  if (!games.length) return null;
  const rows = games.map((g) => localGameRow(g.setup, g.log)).reverse();
  return (
    <section className="recent-games" aria-labelledby="guest-games-title">
      <div className="rg-head">
        <h2 id="guest-games-title">Games on this device</h2>
      </div>
      <p className="small dim">
        {games.length === 1 ? "This game is" : `These ${games.length} games are`} only on this device. <Link to={signInPath("/play/table")}>Sign in to keep {games.length === 1 ? "it" : "these"}</Link>.
      </p>
      <RecentGameRows games={all ? rows : rows.slice(0, GUEST_GAMES_SHOWN)} linked={false} />
      {rows.length > GUEST_GAMES_SHOWN && <ShowMore total={rows.length} noun="games" expanded={all} onToggle={() => setAll((v) => !v)} />}
    </section>
  );
}

/** Signed in on a phone that counted games without an account: save them to this account? */
function SaveGuestGames() {
  const games = useGuestGames();
  const waiting = useWaitingGuestGame();
  const { game } = useTable();
  if (!games.length && !waiting) return null;
  // The game going without an account comes along only if this device has no other game going.
  const canBring = !!waiting && !game;
  const what = [games.length ? `${games.length} finished ${games.length === 1 ? "game" : "games"}` : null, canBring ? "the game going" : null].filter(Boolean).join(" and ");
  const one = games.length + (canBring ? 1 : 0) === 1;
  return (
    <aside className="guest-banner" aria-label="Games counted without an account">
      <p>
        <b>{what ? `Save ${what} to your account?` : "A game from before you signed in is waiting."}</b>
        <span className="dim">
          {" "}{one ? "It was" : "They were"} counted on this device without an account. Nothing goes to Yama unless you say so.
          {waiting && !canBring ? " The one still going comes over once you finish or discard the game going now." : ""}
        </span>
      </p>
      <div className="row">
        {what && <Button variant="primary" onClick={saveGuestGames}>{one ? "Save it" : "Save them"}</Button>}
        <Button variant="quiet" onClick={async () => (await ask({ title: "Throw away the games counted without an account?", body: "They were never saved to Yama.", confirm: "Throw them away", danger: true })) && dropGuestGames()}>
          Throw away
        </Button>
      </div>
    </aside>
  );
}

function NewGame({ starting, onStarting, onStart }: { starting: boolean; onStarting: () => void; onStart: (share: boolean) => void }) {
  const me = useMe();
  const guest = isGuest();
  const groups = useQuery({ queryKey: ["playgroups"], queryFn: ({ signal }) => api<Playgroup[]>("/api/playgroups", { signal }), enabled: !guest });
  const decks = useQuery({ queryKey: ["decks"], queryFn: ({ signal }) => api<DeckSummary[]>("/api/decks", { signal }), enabled: !guest });
  const games = useQuery({ queryKey: ["games"], queryFn: ({ signal }) => api<GameRow[]>("/api/games", { signal }), enabled: !guest });
  const [groupId, setGroupId] = useState<string>("");
  const [life, setLife] = useState(40);
  const [format, setFormat] = useState<TableFormat>("commander");
  /** Everyone keeps their own totals on their own phone: the join code shows as the game opens. */
  // The last setup on this device of whoever is using the Table: this account's, or a guest's
  // (lastSetup.ts). Read once, as the form opens.
  const [last] = useState(() => readLastSetup(localStorage, guest ? null : me.data?.id));
  const [phones, setPhones] = useState<"one" | "everyone">(() => (last?.phones === "everyone" ? "everyone" : "one"));
  const wide = useWide();
  const [editing, setEditing] = useState<number | null>(null);
  const [picking, setPicking] = useState(false);
  /** The open seat's sheet, to bring it back to its top when Next shows the following seat. */
  const seatSheet = useRef<HTMLDivElement>(null);
  const restored = !!last?.seats?.length;
  const [seats, setSeats] = useState<SeatDraft[]>(() => {
    if (last?.seats?.length) return withDraftIds(last.seats as Omit<SeatDraft, "draftId">[]);
    return withDraftIds([
      { ...emptySeat(), name: me.data?.display_name ?? "Me", userId: me.data?.id },
      emptySeat(),
      emptySeat(),
      emptySeat(),
    ]);
  });
  /** A best-of-three (or five) match, or one game (1). Offered for two players. */
  const [bestOf, setBestOf] = useState<number>(1);
  useEffect(() => {
    if (last?.groupId) setGroupId(last.groupId);
    if (last?.life) setLife(last.life);
    if (FORMATS.some((f) => f.key === last?.format)) setFormat(last!.format as TableFormat);
    if (MATCH_LENGTHS.some((n) => n === last?.bestOf)) setBestOf(last!.bestOf!);
  }, [last]);

  // "Play this deck" on a deck page: put that deck in your seat.
  const location = useLocation();
  const navigate = useNavigate();
  const wanted = (location.state as { deckId?: string } | null)?.deckId;
  const applied = useRef<string | null>(null);
  useEffect(() => {
    const d = wanted ? decks.data?.find((x) => x.id === wanted) : undefined;
    if (!d || applied.current === d.id) return;
    // With a playgroup chosen, your seat is your member row (see seats.ts), so wait for the list.
    if (groupId && !groups.data) return;
    applied.current = d.id;
    // A deck page's deck is a Commander deck.
    setFormat("commander");
    setBestOf(1);
    setLife((l) => (FORMATS.some((f) => f.key !== "commander" && f.life === l) ? 40 : l));
    const myRow = groups.data?.find((g) => g.id === groupId)?.members.find((m) => m.user_id && m.user_id === me.data?.id);
    setSeats((all) => {
      const x = all[0]!;
      const mine = !!me.data && x.userId === me.data.id && !!x.name;
      // patchSeat takes you (and your member row) off any other seat: a person sits once.
      return patchSeat(all, 0, {
        ...(mine ? {} : { name: myRow?.display_name ?? me.data?.display_name ?? x.name, memberId: myRow?.id }),
        userId: me.data?.id,
        ...yourDeckPatch(d, true),
      });
    });
    // Only onto the seat as it was set here: a commander chosen from the deck's list meanwhile stays.
    const first = d.commanders[0] ?? "";
    void deckCommanders(d).then((c) => c && setSeats((all) => (all[0]?.userId === me.data?.id && all[0]?.deckId === d.id && all[0].commanderName === first && !all[0].partnerName ? patchSeat(all, 0, c) : all)));
    navigate(".", { replace: true, state: null });
  }, [wanted, decks.data, me.data, navigate, groupId, groups.data]);

  const group = groups.data?.find((g) => g.id === groupId);
  const chooseGroup = (id: string) => {
    setGroupId(id);
    setSeats((s) => fitSeatsToGroup(s, groups.data?.find((g) => g.id === id), me.data, true));
  };
  const chooseFormat = (f: TableFormat) => {
    setFormat(f);
    setLife(FORMATS.find((x) => x.key === f)!.life);
    // Limited is played one on one, in best-of-three matches; Commander one game at a time.
    if (f === "limited") {
      if (seats.length !== 2) setCount(2);
      setBestOf(3);
    } else if (f === "commander") setBestOf(1);
  };
  // A saved playgroup that's no longer one of yours (you left it, or it's gone): play as friends,
  // its members becoming names, rather than send an id the server refuses.
  useEffect(() => {
    if (groupId && groups.data && !groups.data.some((g) => g.id === groupId)) chooseGroup("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groups.data, groupId]);
  const setCount = (n: number) => {
    setEditing(null);
    setSeats((s) => (n > s.length ? withDraftIds([...s, ...Array.from({ length: n - s.length }, emptySeat)]) : s.slice(0, n)));
  };
  const shuffle = () => {
    setEditing(null);
    setSeats((s) => shuffled(s));
  };
  // "Pick decks": the chosen ones go onto the seats they were picked for.
  const matchable = useMemo(() => matchDecks(decks.data, games.data, me.data?.id), [decks.data, games.data, me.data?.id]);
  const seatPicks = (picks: (DeckSummary | null)[]) => {
    setPicking(false);
    seats.forEach((s, i) => {
      const d = picks[i];
      if (!d) return;
      const patch = yourDeckPatch(d, !!me.data && s.userId === me.data.id);
      setSeats((all) => applyDraftPatch(all, s.draftId!, patch));
      const picked = { ...emptySeat(), ...patch };
      void deckCommanders(d).then((c) => c && setSeats((all) => applyDraftPatch(all, s.draftId!, (now) => (stillHolds(now, picked) ? c : null))));
    });
  };
  const layoutKey = useLayoutChoice(seats.length);
  const seatArt = (i: number) => seats[i]?.art;

  const start = async () => {
    onStarting();
    // Only a Commander game names commanders and Commander decks; a 20-life game left with a
    // seat's last commander would count toward that commander's and deck's results.
    const cmdr = format === "commander";
    // Reconcile restored saved-deck seats against live /api/decks before resolving commander art,
    // so an updated deck advances its version, commanders, colors and power together.
    const reconciled = cmdr
      ? await Promise.all(seats.map((s) => reconcileRestoredSeat(s, decks.data, me.data?.id, deckCommanders)))
      : seats;
    // A deck with two commanders whose cards haven't said yet whether they pair (Start pressed right
    // after the deck was picked): ask now, or the game starts without the partner.
    const paired = cmdr
      ? await Promise.all(
          reconciled.map(async (s) => {
            const d = decks.data?.find((x) => x.id === s.deckId);
            if (!d || d.commanders.length !== 2 || s.partnerName || s.commanderName !== d.commanders[0]) return s;
            const c = await deckCommanders(d);
            return c?.partnerName ? { ...s, ...c } : s;
          }),
        )
      : reconciled;
    // Commanders typed but never picked from the list still get their cards' art and colors.
    // A deck's seat too, when its commander was picked from the deck's list and hasn't answered
    // yet (resolveDraft looks up only a name with no art or colors).
    const ready = cmdr ? await Promise.all(paired.map((s) => resolveDraft(s as SeatDraft & CommanderDraft))) : paired;
    const resolvedSeats = ready as SeatDraft[];
    const players: PlayerSetup[] = resolvedSeats.map((s, i) => ({
      seat: i,
      name: s.name.trim() || `Player ${i + 1}`,
      memberId: s.memberId,
      userId: s.userId,
      deckVersionId: cmdr ? s.deckVersionId : undefined,
      preconId: cmdr && !s.deckVersionId ? s.preconId : undefined,
      deckLabel: (cmdr && seatDeckLabel(s)) || undefined,
      deckPower: cmdr ? s.deckPower : undefined,
      commanderName: (cmdr && s.commanderName) || undefined,
      partnerName: (cmdr && s.partnerName?.trim()) || undefined,
      // Outside Commander a seat may say its deck's colors (a white-blue draft deck), for its panel.
      colorIdentity: cmdr ? s.colorIdentity : (s.deckColors ?? ""),
      art: cmdr ? s.art : undefined,
      artist: cmdr ? s.artist : undefined,
      partnerArt: cmdr && s.partnerName ? s.partnerArt : undefined,
      partnerArtist: cmdr && s.partnerName ? s.partnerArtist : undefined,
    }));
    const setup: TableSetup = {
      id: crypto.randomUUID(),
      startedAt: new Date().toISOString(),
      format,
      startingLife: life,
      playgroupId: groupId || undefined,
      players,
      ...(matchOn ? { match: newMatch(crypto.randomUUID(), bestOf) } : {}),
    };
    writeLastSetup(localStorage, guest ? null : me.data?.id, { seats: resolvedSeats, groupId, life, format, bestOf, phones, at: new Date().toISOString() });
    const followed = followedTable(me.data?.id ?? null);
    if (followed) forgetTable(me.data?.id ?? null, followed.gameId);
    startGame(setup);
    // Only "Separate devices" opens the QR sheet at the start. A playgroup's game is still shared
    // with its members, quietly: the table starts that itself (TablePlay).
    onStart(!guest && phones === "everyone");
  };

  // Tap someone in Who's playing: they take the next open seat, or leave theirs.
  const toggle = (p: Person) => {
    const patch = personPatch(p, group, me.data);
    if (!patch) return;
    if (seats.some((s) => seatHolds(s, p))) {
      setEditing(null);
    }
    setSeats((s) => withDraftIds(togglePerson(s, p, patch, MAX_SEATS)));
  };
  const seatProps = (i: number) => {
    const s = seats[i]!;
    const draftId = s.draftId!;
    return {
      index: i,
      seat: s,
      where: seatWhere(i, seats.length),
      onChange: (p: SeatPatch) => {
        setSeats((all) => applyDraftPatch(all, draftId, p));
      },
      group,
      decks: decks.data,
      deckName: decks.data?.find((d) => d.id === s.deckId)?.name ?? s.deckLabel,
      // Not someone already sitting elsewhere: the same member or account, or the same guest name.
      people: availablePeople(people, seats, i),
      seatedHandles: seats.flatMap((o, j) => (j !== i && o.handle ? [o.handle] : [])),
      commander: format === "commander",
    };
  };
  // Matches are one on one.
  const matchOn = seats.length === 2 && bestOf > 1;
  const startLabel = starting ? "Starting…" : matchOn ? "Start the match" : "Start the game";
  const startSub = `${seats.length} ${seats.length === 1 ? "player" : "players"} at ${life} life${matchOn ? `, best of ${bestOf}` : ""}`;
  const artists = seats.filter((s) => s.art).map((s) => s.artist);
  const people = usePeople(group, groups.data);
  // Who's playing offers a playgroup and people this account has played with. An account with
  // neither (a first game) has only itself to pick, so the section stays out of the way. While
  // the playgroups load it holds its place only for someone whose last game had one.
  const showWho = !guest && (!!groups.data?.length || people.some((p) => p.sub !== "You") || (groups.isPending && !!last?.groupId));

  return (
    <section className="new-game2">
      <div className="ng-head">
        <div className="ng-title">
          <h1>New game</h1>
          {restored && <p className="dim ng-sub">Restored your last players and decks.</p>}
        </div>
        <BugButton className="head-bug" />
      </div>
      <section className="ng-settings" aria-labelledby="game-settings-title">
        <h2 id="game-settings-title">Game settings</h2>
        <div className="setup-controls">
          <Choice label="Game type" pairs options={FORMATS.map((f) => f.key)} value={format} onChange={chooseFormat} name={(f) => formatLabel(f)} />
          <Choice label="Players" options={Array.from({ length: MAX_SEATS }, (_, i) => i + 1)} value={seats.length} onChange={setCount} />
          <Choice label="Starting life" options={[40, 30, 25, 20]} value={life} onChange={setLife} />
          {seats.length === 2 && <Choice label="Match" options={[...MATCH_LENGTHS]} value={bestOf} onChange={setBestOf} name={(n) => (n === 1 ? "One game" : `Best of ${n}`)} />}
          {!guest && <Choice label="Devices" options={["one", "everyone"] as ("one" | "everyone")[]} value={phones} onChange={setPhones} name={(v) => (v === "one" ? "One device" : "Separate devices")} />}
        </div>
        {/* What starting will do, in the words the pages use: the page is "Life counter", and what
            appears is a QR code (a playgroup's own typed code is the only "join code"). */}
        {!guest && groupId && (
          <p className="small dim">Members of {group?.name ?? "your playgroup"} see this game on their Life counter page and can join it. You can stop sharing from the table menu.</p>
        )}
        {!guest && phones === "everyone" && <p className="small dim">A QR code to scan appears when you start. Each player follows on their own phone and changes their own totals.</p>}
      </section>
      {showWho && <WhoPlaying groups={groups.data ?? []} groupId={groupId} groupReady={!groupId || !!group} onGroup={chooseGroup} people={people} seats={seats} onToggle={toggle} />}
      <div className="ng-section-head">
        <h2>{format === "commander" ? "Players and decks" : "Players"}</h2>
        <ActionBar>
          {/* Two decks of yours at least, or there's nothing to choose between. */}
          {format === "commander" && seats.length > 1 && matchable.length > 1 && !games.isLoading && <Button size="small" onClick={() => setPicking(true)}>Pick decks</Button>}
          {seats.length > 2 && <Button variant="quiet" size="small" onClick={shuffle}>Shuffle seats</Button>}
        </ActionBar>
      </div>
      {picking && (
        <PickDecks seats={seats} powers={seats.map((s) => seatDeckPower(s, decks.data))} decks={matchable} all={decks.data ?? []} games={games.data} me={me.data?.id} onUse={seatPicks} onClose={() => setPicking(false)} />
      )}
      {wide ? (
        <div className="ng-body">
          <div className="ng-seats">
            {seats.map((s, i) => (
              <SeatEditor key={s.draftId} {...seatProps(i)} />
            ))}
          </div>
          <aside className="ng-phone" aria-label="Table layout">
            <h2>Table layout</h2>
            <LayoutSketch n={seats.length} layout={layoutKey} art={seatArt} className="phone-sketch" />
            <LayoutPicker n={seats.length} art={seatArt} className="ng-layout" />
          </aside>
        </div>
      ) : (
        <>
          <ol className="ng-rows" aria-label="Seats, clockwise from you">
            {seats.map((s, i) => (
              <li key={s.draftId}>
                <SeatRow index={i} seat={s} deckName={seatProps(i).deckName} power={format === "commander" ? seatDeckPower(s, decks.data) : undefined} onOpen={() => setEditing(i)} commander={format === "commander"} />
              </li>
            ))}
          </ol>
          {artists.length > 0 && <p className="small dim ng-note">{artCredits(artists)}</p>}
          {seats.length > 1 && <details className="ng-layout-details">
            <summary>Table layout</summary>
            <LayoutPicker n={seats.length} art={seatArt} className="ng-layout" />
          </details>}
          {editing !== null && seats[editing] && (
            <Dialog label={`Seat ${editing + 1}`} onClose={() => setEditing(null)}>
              <div className="stack" ref={seatSheet}>
                {/* Keyed by seat: Next shows the following seat in the same sheet, with nothing typed carried over. */}
                <SeatEditor key={seats[editing]!.draftId} {...seatProps(editing)} />
                <SeatSheetEnd
                  next={seats[editing + 1] ? { index: editing + 1, seat: seats[editing + 1]! } : null}
                  commander={format === "commander"}
                  onDone={() => setEditing(null)}
                  onNext={() => {
                    setEditing(editing + 1);
                    seatSheet.current?.closest(".sheet")?.scrollTo({ top: 0 });
                  }}
                />
              </div>
            </Dialog>
          )}
        </>
      )}
      <div className="ng-footer">
        <span className="dim">{startSub}</span>
        <Button variant="primary" className="ng-start" onClick={() => void start()} disabled={starting}>{startLabel}</Button>
      </div>
      {guest && <GuestNote />}
    </section>
  );
}

/** Seats a table game can have, as the layouts are drawn. */
const MAX_SEATS = 6;
/** People shown in Who's playing before "more". */
const PEOPLE_SHOWN = 12;

/**
 * Playing with (friends, or one of your playgroups) and Who's playing: tap people to seat them in
 * the order tapped, tap again to take them off. A playgroup's members carry their accounts, so the
 * game counts for them; friends from other groups and past games sit as guests by name.
 */
function WhoPlaying({ groups, groupId, groupReady, onGroup, people, seats, onToggle }: {
  groups: Playgroup[];
  groupId: string;
  /**
   * The chosen playgroup's members are here. Until then (loading, offline) the seats keep their
   * members, and no people are offered: a tap would treat a member as a plain name.
   */
  groupReady: boolean;
  onGroup: (id: string) => void;
  people: Person[];
  seats: SeatDraft[];
  onToggle: (p: Person) => void;
}) {
  const [all, setAll] = useState(false);
  const headId = useId();
  const shown = all ? people : people.slice(0, PEOPLE_SHOWN);
  const full = seats.length >= MAX_SEATS && !seats.some((s) => !s.name.trim() && !s.memberId && !s.userId);
  return (
    <section className="who-playing" aria-labelledby={headId}>
      <div className="ng-section-head">
        <h2 id={headId}>Who's playing</h2>
      </div>
      {groups.length > 0 && (
        <Choice label="Playgroup" options={["", ...groups.map((g) => g.id)]} value={groupId} onChange={onGroup} name={(id) => (id ? groups.find((g) => g.id === id)!.name : "No playgroup")} />
      )}
      <p className="small dim who-help">Select a player to add or remove them.</p>
      {!groupReady ? (
        <Loading small className="who-help">Loading players…</Loading>
      ) : people.length > 0 ? (
        <div className="who-chips">
          {shown.map((p) => {
            const on = seats.some((s) => seatHolds(s, p));
            return (
              <Button key={p.memberId ?? p.userId ?? `name:${p.name}`} className="who-chip" aria-pressed={on} disabled={!on && full} onClick={() => onToggle(p)}>
                {on && <span aria-hidden="true" className="who-check">✓</span>}
                {p.name}
                {p.sub === "You" && <span className="who-chip-sub"> (you)</span>}
              </Button>
            );
          })}
          {people.length > PEOPLE_SHOWN && (
            <Button variant="quiet" size="small" onClick={() => setAll((a) => !a)}>{all ? "Fewer" : `${people.length - PEOPLE_SHOWN} more`}</Button>
          )}
        </div>
      ) : (
        <p className="small dim" style={{ margin: 0 }}>No recent players.</p>
      )}
      <p className="small dim" style={{ margin: 0 }}>
        {groupId ? (
          `Games count toward ${groups.find((g) => g.id === groupId)?.name ?? "this playgroup"}'s stats.`
        ) : groups.length > 0 ? (
          "No playgroup stats are recorded."
        ) : (
          // Friends from past games, and no playgroup yet: say what one is for and where to start it.
          <Link to="/group">Start a playgroup to keep stats for this table</Link>
        )}
        {full ? ` All ${MAX_SEATS} seats are filled.` : ""}
      </p>
    </section>
  );
}

/**
 * A short list of choices as a segmented control under its label. `pairs`: on a phone the
 * choices sit two to a row (Game type's four names don't fit one, and wrapping left the last alone).
 */
function Choice<T extends string | number>({ label, options, value, onChange, name = String, pairs = false }: { label: string; options: T[]; value: T; onChange: (n: T) => void; name?: (v: T) => string; pairs?: boolean }) {
  const id = useId();
  return (
    <div className={pairs ? "setup-choice is-pairs" : "setup-choice"}>
      <span id={id} className="field-label">{label}</span>
      <Segmented labelledBy={id} value={value} onChange={onChange} options={options.map((n) => [n, name(n)] as const)} />
    </div>
  );
}

/**
 * The last line of a seat's sheet on a phone: Done, and Next to go straight on to the following
 * seat without closing the sheet and finding its row. The white button is the likelier move: Next
 * while the following seat still has nothing picked (filling a table from scratch), else Done.
 * Nothing moves on by itself: a seat has a name, a deck and a commander, and picking one of them
 * doesn't say the others are settled.
 */
function SeatSheetEnd({ next, commander, onDone, onNext }: { next: { index: number; seat: SeatDraft } | null; commander: boolean; onDone: () => void; onNext: () => void }) {
  const who = next?.seat.name.trim();
  const open = !!next && (commander ? !next.seat.commanderName : !who);
  return (
    <div className="row seat-sheet-end">
      <Button variant={open ? undefined : "primary"} onClick={onDone}>Done</Button>
      {next && (
        <Button variant={open ? "primary" : undefined} onClick={onNext}>
          Next: Seat {next.index + 1}{who ? ` (${who})` : ""}
        </Button>
      )}
    </div>
  );
}

/** A seat on a phone: the commander art washed from the left, name and commander on it. Opens the seat's fields. */
function SeatRow({ index, seat, deckName, power, onOpen, commander = true }: { index: number; seat: SeatDraft; deckName?: string; power?: DeckPower; onOpen: () => void; commander?: boolean }) {
  const who = seat.name.trim() || `Player ${index + 1}`;
  const cmdr = seat.partnerName ? `${seat.commanderName} and ${seat.partnerName}` : seat.commanderName;
  const what = !commander ? (seat.deckColors ? identityName(seat.deckColors) : "Change player") : seat.commanderName ? (deckName ? `${deckName}, ${cmdr}` : cmdr) : "Pick a commander";
  return (
    <Button className="seat-row" onClick={onOpen} aria-label={`Seat ${index + 1}: ${who}, ${what}${power ? `, ${formatDeckPower(power)}` : ""}. Change`}>
      <ArtPanel as="span" className="seat-row-art" art={seat.art} artist={seat.artist} wash="left" empty={!seat.commanderName} credit={false}>
        <span className="seat-row-text">
          <span className="seat-row-n">Seat {index + 1}{power ? `, ${formatDeckPower(power)}` : ""}</span>
          <span className="seat-row-name">{who}</span>
          <span className="seat-row-what">{what}</span>
        </span>
        {commander ? seat.commanderName && <Pips identity={seat.colorIdentity} label={false} /> : seat.deckColors && <Pips identity={seat.deckColors} label={false} />}
      </ArtPanel>
    </Button>
  );
}

/** The seats in a random order (Fisher-Yates, from the browser's random source). */
export function shuffled<T>(items: T[]): T[] {
  const out = [...items];
  const r = new Uint32Array(1);
  for (let i = out.length - 1; i > 0; i--) {
    crypto.getRandomValues(r);
    const j = r[0]! % (i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/** Recent games to show before "All games and stats": four on a laptop, three on a phone. */
const RECENT_WIDE = 4;
const RECENT_PHONE = 3;

function RecentGames({ waiting, notes }: { waiting: ReactNode; notes: ReactNode }) {
  const games = useQuery({ queryKey: ["games"], queryFn: ({ signal }) => api<(GameRow & { note?: string | null })[]>("/api/games", { signal }) });
  // Game history's empty state sends people here to log a game: the form opens once, and a
  // reload of this page doesn't open it again.
  const location = useLocation();
  const navigate = useNavigate();
  const asked = !!(location.state as { log?: boolean } | null)?.log;
  const [logging, setLogging] = useState(asked);
  useEffect(() => {
    if (asked) void navigate(location.pathname, { replace: true, state: null });
    // Once, when the page opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const wide = useWide();
  // A game deleted while offline stays out of the list until Yama catches up.
  const deleting = usePendingDeletes();
  const shown = games.data?.filter((g) => !deleting.includes(g.id)).slice(0, wide ? RECENT_WIDE : RECENT_PHONE) ?? [];
  return (
    <section className="recent-games">
      <div className="rg-head">
        <h2>Recent games</h2>
        <span className="rg-actions">
          {waiting}
          <Button variant="outline" className="rg-log" onClick={() => setLogging(true)}>
            <span className="rg-log-long">Log a game played without Yama</span>
            <span className="rg-log-short">Log a game</span>
          </Button>
        </span>
      </div>
      {notes}
      {logging && <LogGame onClose={() => setLogging(false)} />}
      {games.data && !games.data.length && <p className="dim">No games yet.</p>}
      <RecentGameRows games={shown} />
      <div className="rg-more row">
        <Link to="/table/games">All games</Link>
        <Link to="/table/games?filter=unfinished&order=oldest">Unfinished games</Link>
        <Link to="/group">Playgroup stats</Link>
      </div>
    </section>
  );
}

/** A new game's answers: nobody has said who won, who went first, how, or how fun it was. */
const UNANSWERED = { turns: "", winner: null, first: null, condition: null, fun: [] as FunRating[], outs: [] as KnockoutAnswer[], note: "" } as const;

/**
 * Log a game played without Yama, or (`editing`) change one logged before: the same form, filled
 * in, saved again under the game's own id. `copyFrom` starts a new log from another game's
 * playgroup, day, players and decks, with nothing answered yet.
 */
export function LogGame({ onClose, editing, copyFrom }: { onClose: () => void; editing?: GameDetail; copyFrom?: GameDetail }) {
  const qc = useQueryClient();
  const me = useMe();
  const groups = useQuery({ queryKey: ["playgroups"], queryFn: ({ signal }) => api<Playgroup[]>("/api/playgroups", { signal }) });
  const decks = useQuery({ queryKey: ["decks"], queryFn: ({ signal }) => api<DeckSummary[]>("/api/decks", { signal }) });
  const [form] = useState(() => {
    const from = editing ?? copyFrom;
    if (!from) return null;
    const f = formFromGame(from, qc.getQueryData<DeckSummary[]>(["decks"]));
    return editing ? f : { ...f, ...UNANSWERED };
  });
  const [groupId, setGroupId] = useState(form?.groupId ?? "");
  const [format, setFormat] = useState<TableFormat>(form?.format ?? "commander");
  const [startingLife, setStartingLife] = useState(form?.startingLife ?? 40);
  // Choosing a game type sets its usual starting life, as New game does.
  const chooseFormat = (f: TableFormat) => {
    setFormat(f);
    setStartingLife(FORMATS.find((x) => x.key === f)!.life);
    // Only a Commander game is won by commander damage.
    if (f !== "commander") setCondition((c) => (c === "commander_damage" ? null : c));
  };
  const cmdr = format === "commander";
  // The day here, not in UTC: after 7 pm in Texas, UTC is already tomorrow.
  const [date, setDate] = useState(() => form?.date ?? localDay());
  const [turns, setTurns] = useState(form?.turns ?? "");
  /** A seat (its index in the form), "draw", or null while nobody has answered. */
  const [winner, setWinner] = useState<number | "draw" | null>(form?.winner ?? null);
  const [first, setFirst] = useState<number | null>(form?.first ?? null);
  const [condition, setCondition] = useState<WinCondition | null>(form?.condition ?? null);
  const [fun, setFun] = useState<FunRating[]>(form?.fun ?? []);
  const [outs, setOuts] = useState<KnockoutAnswer[]>(form?.outs ?? []);
  const [note, setNote] = useState(form?.note ?? "");
  // One id per form, so pressing Save again after a failed or slow upload can't log it twice.
  const [gameId, setGameId] = useState(() => editing?.id ?? crypto.randomUUID());
  // Games saved from this form with "Save and log another".
  const [savedHere, setSavedHere] = useState(0);
  // Of those, the ones kept on this device because Yama couldn't be reached.
  const [queuedHere, setQueuedHere] = useState(0);
  const [seats, setSeats] = useState<SeatDraft[]>(() =>
    form?.seats ?? [
      { ...emptySeat(), name: me.data?.display_name ?? "", userId: me.data?.id },
      ...Array.from({ length: 3 }, emptySeat),
    ],
  );
  // Something has been entered since the form opened (or since the last game saved from it):
  // its values differ from how they stood. Closing then (Close, Escape, a tap outside) or
  // leaving the page asks first: the form is long, and it used to close on Escape and drop
  // everything. What the form fills in itself (below) doesn't count.
  const entered = useFormChanges({ groupId, format, startingLife, date, turns, winner, first, condition, fun, outs, note, seats });
  const guard = useUnsavedChanges(entered.changed, { onLeave: onClose });
  const close = () => guard.close(onClose);
  // An edited game's seats know only their commanders' names: look the cards up again for their
  // art and colors, unless the seat has changed meanwhile.
  useEffect(() => {
    if (!form) return;
    // The seats' keys start as their places in the form.
    form.seats.forEach((s, key) => {
      if (!s.commanderName || s.art) return;
      // The saved game already paired them, so they stay a pair.
      void deckCommanders({ commanders: [s.commanderName, ...(s.partnerName ? [s.partnerName] : [])] }, { checkPair: false }).then(
        (c) => {
          if (!c) return;
          entered.byItself();
          updateSeat(key, (now) => (stillHolds(now, s) && !now.art ? settleRebuilt(c, !!s.partnerName, form.savedLabels[key]) : null));
        },
      );
    });
  }, [form]);
  // A key per seat, so removing one from the middle doesn't hand its fields' state to the next.
  const nextKey = useRef(seats.length);
  const [keys, setKeys] = useState(() => seats.map((_, i) => i));
  // Edits by seat key, not position: a slow lookup for a seat lands on that seat even if one
  // before it was removed meanwhile, and on none if it was removed itself.
  const keysNow = useRef(keys);
  keysNow.current = keys;
  const updateSeat = (key: number, patch: SeatPatch) => setSeats((all) => applySeatPatch(all, keysNow.current.indexOf(key), patch));
  const group = groups.data?.find((g) => g.id === groupId);
  const people = usePeople(group, groups.data);
  const addSeat = () => {
    setSeats((s) => [...s, emptySeat()]);
    setKeys((k) => [...k, nextKey.current++]);
  };
  // The answers about the removed seat go with it; the rest follow their seats up.
  const removeSeat = (i: number) => {
    setSeats((s) => s.filter((_, j) => j !== i));
    setKeys((k) => {
      const next = k.filter((_, j) => j !== i);
      keysNow.current = next;
      return next;
    });
    setWinner((w) => (w === "draw" ? w : afterRemoving(w, i)));
    setFirst((f) => afterRemoving(f, i));
    setFun((all) => all.flatMap((r) => {
      const seat = afterRemoving(r.seat, i);
      return seat === null ? [] : [{ ...r, seat }];
    }));
    // The removed player's knockout goes with them; one they dealt keeps its turn and loses its name.
    setOuts((all) => all.flatMap((k) => {
      const seat = afterRemoving(k.seat, i);
      return seat === null ? [] : [{ ...k, seat, by: afterRemoving(k.by, i) }];
    }));
  };
  const chooseGroup = (id: string) => {
    setGroupId(id);
    setSeats((s) => fitSeatsToGroup(s, groups.data?.find((g) => g.id === id), me.data, true));
  };
  // Once the playgroups are here: a game copied from someone else's playgroup (you sat in but
  // aren't a member of) is logged without it, its members becoming names; and seats rebuilt from
  // a saved game get their players' handles.
  useEffect(() => {
    if (!groups.data || !me.data) return;
    const all = groups.data;
    if (groupId && !all.some((g) => g.id === groupId)) {
      entered.byItself();
      setGroupId("");
      setSeats((s) => withHandles(withoutGroup(s, me.data), undefined, all));
    } else if (form) {
      const group = all.find((g) => g.id === groupId);
      entered.byItself();
      setSeats((s) => withHandles(rebuildForGroup(s, group, me.data), group, all));
    }
  }, [groups.data, me.data]);
  // Seats left blank are dropped; the rest are numbered in order, and picks follow them.
  const filled = seats.map((s, i) => ({ s, i })).filter(({ s }) => s.name.trim() || s.memberId);
  const seatOf = (i: number | null) => (i === null ? null : filled.findIndex((f) => f.i === i));
  const named = filled.map(({ s, i }) => ({ seat: i, name: s.name.trim() || `Player ${i + 1}` }));

  const save = useMutation({
    mutationFn: async (_another: boolean) => {
      if (filled.length < 1) throw new Error("Add at least one player.");
      // A draw is an answer; no answer isn't a draw.
      if (winner === null) throw new Error("Pick who won, or choose It was a draw.");
      const winnerSeat = winner === "draw" ? null : seatOf(winner);
      if (winnerSeat === -1) throw new Error("The winner's seat needs a name.");
      // An edit that keeps the day keeps the time it was saved with.
      const at = editing && date === form?.date ? editing.started_at : new Date(`${date}T20:00:00`).toISOString();
      // Your own decks are credited with the version that was current on the day played, not
      // whatever it is now: looked up when the game is sent (loggedQueue.ts), so a game logged
      // offline is credited the same way once it goes up.
      // Only a Commander game names Commander decks, as at the table.
      const decks: Record<number, string> = {};
      filled.forEach(({ s }, n) => {
        if (cmdr && s.deckId) decks[n] = s.deckId;
      });
      // The account logging it, read before the first request: the game is sent, or kept, as theirs.
      const owner = signedInUser();
      const logged: LoggedGame = {
        day: date,
        loggedAt: new Date().toISOString(),
        decks,
        body: {
          id: gameId,
          playgroup_id: groupId || null,
          format,
          starting_life: startingLife,
          started_at: at,
          seats: filled.map(({ s }, n) => ({
            seat: n,
            member_id: s.memberId ?? null,
            user_id: s.userId ?? null,
            guest_name: s.memberId ? null : s.name.trim(),
            // Anyone else's public deck carries its list as it is now; the server keeps it only on its owner's seat.
            deck_version_id: !cmdr || s.deckId ? null : (s.deckVersionId ?? null),
            precon_id: !cmdr || s.deckId || s.deckVersionId ? null : (s.preconId ?? null),
            commander_name: (cmdr && s.commanderName) || null,
            deck_label: (cmdr && seatDeckLabel(s)) || null,
          })),
          finish: {
            winner_seat: winnerSeat,
            turns: turns ? Number(turns) : null,
            ended_at: at,
            first_seat: seatOf(first) !== null && seatOf(first)! >= 0 ? seatOf(first) : null,
            win_condition: winnerSeat === null ? null : condition,
            seats: seatResults(filled.map((f) => f.i), winner === "draw" ? null : winner, fun, outs),
          },
          note: note.trim() || null,
        },
      };
      try {
        await sendLogged(logged, owner);
        // Yama has this save: an older one still waiting on this device must not go up after it.
        discardLogged(gameId);
        return "saved" as const;
      } catch (e) {
        // Yama can't be reached or is having trouble (no answer, a server error, a rate limit):
        // the game waits on this device and goes up with the table's own uploads. Anything Yama
        // actually refused is shown here instead.
        if (!worthKeeping(e) || !owner) throw e;
        queueLogged(logged, owner);
        return "queued" as const;
      }
    },
    onSuccess: (result, another) => {
      if (result === "queued") setQueuedHere((n) => n + 1);
      void qc.invalidateQueries({ queryKey: ["games"] });
      void qc.invalidateQueries({ queryKey: ["stats"] });
      void qc.invalidateQueries({ queryKey: ["deck-results"] });
      void qc.invalidateQueries({ queryKey: ["game", gameId] });
      if (!another) return onClose();
      // The next game: a new id, the same playgroup, day, players and decks, nothing answered.
      setGameId(crypto.randomUUID());
      setTurns(UNANSWERED.turns);
      setWinner(UNANSWERED.winner);
      setFirst(UNANSWERED.first);
      setCondition(UNANSWERED.condition);
      setFun(UNANSWERED.fun);
      setOuts(UNANSWERED.outs);
      setNote(UNANSWERED.note);
      setSavedHere((n) => n + 1);
      // That game is saved; the players and decks carried over aren't work to lose.
      entered.startOver();
    },
  });

  return (
    <Dialog title={editing ? "Edit the game" : "Log a game"} onClose={close}>
      <form className="stack capture" onSubmit={(e) => { e.preventDefault(); save.mutate(false); }}>
        {/* The widths are chosen for both sheets: on a phone Playgroup takes a row and the date (wide
            enough for "Nov 21, 2026") shares one with Turns; the laptop's drawer fits all three. */}
        <div className="row" style={{ alignItems: "end" }}>
          <label style={{ flex: "1 1 11rem" }}>
            Playgroup
            <select value={groupId} onChange={(e) => chooseGroup(e.target.value)}>
              <option value="">None</option>
              {groups.data?.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
            </select>
          </label>
          <label style={{ flex: "1 1 11rem" }}>
            Played on
            <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
          </label>
          <label style={{ flex: "0 1 5rem" }}>
            Turns
            <input inputMode="numeric" maxLength={4} value={turns} onChange={(e) => setTurns(e.target.value.replace(/\D/g, ""))} />
          </label>
        </div>
        <div className="row" style={{ alignItems: "end" }}>
          <Choice label="Game type" pairs options={FORMATS.map((f) => f.key)} value={format} onChange={chooseFormat} name={(f) => formatLabel(f)} />
          <Choice label="Starting life" options={startingLife && ![40, 30, 25, 20].includes(startingLife) ? [startingLife, 40, 30, 25, 20] : [40, 30, 25, 20]} value={startingLife} onChange={setStartingLife} />
        </div>
        <p className="small dim" style={{ margin: 0 }}>
          List the players clockwise, so turn order counts from whoever went first.
        </p>
        {seats.map((s, i) => (
          <SeatEditor
            key={keys[i] ?? i}
            index={i}
            seat={s}
            onChange={(p) => updateSeat(keys[i] ?? i, p)}
            commander={cmdr}
            group={group}
            decks={decks.data}
            people={people}
            seatedHandles={seats.flatMap((o, j) => (j !== i && o.handle ? [o.handle] : []))}
            footer={
              <>
                <CheckRow className="check-row" type="radio" name="winner" checked={winner === i} onChange={() => setWinner(i)}>Won this game</CheckRow>
                {seats.length > 1 && (
                  <Button variant="quiet" size="small" onClick={() => removeSeat(i)}>
                    Remove {s.name.trim() || "this player"}
                  </Button>
                )}
              </>
            }
          />
        ))}
        <CheckRow className="check-row" type="radio" name="winner" checked={winner === "draw"} onChange={() => { setWinner("draw"); setCondition(null); }}>It was a draw</CheckRow>
        <div className="row">
          <Button onClick={addSeat}>Add a player</Button>
        </div>
        {named.length > 0 && (
          <>
            {typeof winner === "number" && <WinConditionPicker value={condition} onChange={setCondition} winner={named.find((n) => n.seat === winner)?.name} format={format} />}
            <FirstPlayerPicker key={gameId} seats={named} value={first} onChange={setFirst} />
            <KnockoutPicker
              seats={named}
              winner={typeof winner === "number" ? winner : null}
              value={outs.filter((k) => named.some((n) => n.seat === k.seat))}
              onChange={setOuts}
            />
            <FunPicker seats={named} value={fun.filter((r) => named.some((n) => n.seat === r.seat))} onChange={setFun} />
          </>
        )}
        <NotePicker value={note} onChange={setNote} />
        <ErrorText error={save.error} />
        {savedHere > 0 && !save.isPending && !save.error && (
          <p className="small dim" role="status">
            {savedHere === 1 ? "Saved." : `${savedHere} games saved.`}
            {queuedHere > 0 && ` Yama didn't answer, so ${queuedHere === savedHere ? (savedHere === 1 ? "it's" : "they're") : `${queuedHere} of them are`} kept on this device and will upload on ${queuedHere === 1 ? "its" : "their"} own.`}{" "}
            The same players are ready for the next game: pick who won and what changed.
          </p>
        )}
        <div className="row">
          <Button type="submit" variant="primary" disabled={save.isPending}>{editing ? "Save the changes" : "Save the game"}</Button>
          {!editing && (
            <Button disabled={save.isPending} onClick={() => save.mutate(true)}>
              Save and log another
            </Button>
          )}
        </div>
      </form>
      <UnsavedPrompt guard={guard} what={editing ? "your changes to this game" : "what you've entered for this game"} />
    </Dialog>
  );
}
