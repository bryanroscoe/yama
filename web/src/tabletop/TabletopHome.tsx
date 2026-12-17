import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { api, errorMessage, type DeckSummary } from "../api";
import { useMe } from "../auth";
import {
  ActionBar,
  Button,
  ButtonLink,
  CardThumb,
  ErrorText,
  Field,
  Loading,
  PageHeader,
  Pips,
  Segmented,
} from "../components/ui";
import { formatDeckLoadNotice, parseInviteInput, saveRoomSession } from "./session";
import type { CreateRoomRes, PublicPreconList, SeatMode } from "./types";
import "./tabletop.css";

type FormatChoice = "commander" | "constructed" | "limited";
type DeckSourceKind = "none" | "mine" | "precon" | "list";

interface HomeLocationState {
  startDeckId?: string;
}

export function TabletopHome() {
  const me = useMe();
  const signedIn = !!me.data;
  const navigate = useNavigate();
  const location = useLocation();
  const navState = (location.state as HomeLocationState | null) ?? null;

  const [playerName, setPlayerName] = useState(() => me.data?.display_name ?? "");
  const seededNameRef = useRef(Boolean(me.data?.display_name));
  const [format, setFormat] = useState<FormatChoice>("commander");
  const [mode, setMode] = useState<SeatMode>(navState?.startDeckId ? "digital" : "video");
  const [sourceKind, setSourceKind] = useState<DeckSourceKind>(navState?.startDeckId ? "mine" : signedIn ? "mine" : "none");
  const [selectedDeckId, setSelectedDeckId] = useState<string>(navState?.startDeckId ?? "");
  const [selectedPreconId, setSelectedPreconId] = useState<string>("");
  const [preconSearch, setPreconSearch] = useState("");
  const [rawList, setRawList] = useState("");
  const [inviteText, setInviteText] = useState("");
  const [joinError, setJoinError] = useState("");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState("");

  useEffect(() => {
    if (!seededNameRef.current && me.data?.display_name) {
      seededNameRef.current = true;
      setPlayerName((prev) => prev || me.data!.display_name!);
    }
  }, [me.data?.display_name]);

  useEffect(() => {
    if (navState?.startDeckId) {
      setSelectedDeckId(navState.startDeckId);
      setSourceKind("mine");
      setMode("digital");
    }
  }, [navState?.startDeckId]);

  const myDecks = useQuery({
    queryKey: ["decks"],
    queryFn: ({ signal }) => api<DeckSummary[]>("/api/decks", { signal }),
    enabled: signedIn,
    staleTime: 60_000,
  });

  const precons = useQuery({
    queryKey: ["public-precons"],
    queryFn: ({ signal }) => api<PublicPreconList>("/api/public/precons", { signal }),
    enabled: sourceKind === "precon",
    staleTime: 5 * 60_000,
  });

  const filteredPrecons = useMemo(() => {
    const list = precons.data?.precons ?? [];
    const q = preconSearch.trim().toLowerCase();
    if (!q) return list.slice(0, 40);
    return list
      .filter((p) => p.name.toLowerCase().includes(q) || p.commanders.some((c) => c.toLowerCase().includes(q)))
      .slice(0, 40);
  }, [precons.data?.precons, preconSearch]);

  const deckOptions: readonly [DeckSourceKind, string][] = useMemo(() => {
    if (signedIn) {
      return [
        ["none", "Camera only"],
        ["mine", "Your decks"],
        ["precon", "Precon"],
        ["list", "Paste list"],
      ];
    }
    return [
      ["none", "Camera only"],
      ["precon", "Precon"],
      ["list", "Paste list"],
    ];
  }, [signedIn]);

  async function openTable() {
    setCreateError("");
    setCreating(true);
    try {
      const payload: Record<string, unknown> = {
        format,
        seat_count: 1,
        mode,
      };
      if (playerName.trim()) payload.player_name = playerName.trim();
      if (sourceKind === "mine" && selectedDeckId) payload.deck_id = selectedDeckId;
      if (sourceKind === "precon" && selectedPreconId) payload.precon_id = selectedPreconId;
      if (sourceKind === "list" && rawList.trim()) payload.raw_list = rawList;

      const res = await api<CreateRoomRes>("/api/tabletop", { method: "POST", json: payload });
      saveRoomSession(res.id, {
        key: res.share_key,
        accountId: me.data?.id ?? null,
        seat: res.seat,
        seatToken: res.seat_token,
        camToken: res.cam_token,
      });
      const initialNotice = res.unknown?.length ? formatDeckLoadNotice(null, res.unknown) : "";
      void navigate(
        `/play/tabletop/${encodeURIComponent(res.id)}#key=${encodeURIComponent(res.share_key)}`,
        initialNotice ? { state: { initialNotice, noticeAccountId: me.data?.id ?? null } } : undefined,
      );
    } catch (e) {
      setCreateError(errorMessage(e));
    } finally {
      setCreating(false);
    }
  }

  function joinRoom() {
    setJoinError("");
    const parsed = parseInviteInput(inviteText);
    if (!parsed) {
      setJoinError("Paste a Tabletop invite link or room code.");
      return;
    }
    const hash = parsed.key ? `#key=${encodeURIComponent(parsed.key)}` : "";
    void navigate(`/play/tabletop/${encodeURIComponent(parsed.roomId)}${hash}`);
  }

  return (
    <main className="page">
      <PageHeader
        title="Tabletop"
        sub={<p className="dim">Play webcam or hybrid Magic: point a webcam or scan a phone QR code over your playmat, or load any Yama deck onto the table and click any card to read it.</p>}
      />

      <div className="tt-home-grid">
        <section className="tt-panel" aria-label="Open a table">
          <div className="tt-between">
            <h2>Start a room</h2>
            <Segmented
              label="Format"
              compact
              value={format}
              onChange={(f) => setFormat(f)}
              options={[
                ["commander", "Commander (40)"],
                ["constructed", "Constructed (20)"],
                ["limited", "Limited (20)"],
              ]}
            />
          </div>

          <div className="tt-row tt-field-row">
            <Field label="Your name (optional)">
              <input
                value={playerName}
                onChange={(e) => setPlayerName(e.target.value)}
                maxLength={48}
                placeholder="Player 1"
              />
            </Field>
            <div className="tt-stack">
              <span className="small dim" id="tt-mode-label">Mat view</span>
              <Segmented
                labelledBy="tt-mode-label"
                compact
                value={mode}
                onChange={(m) => setMode(m)}
                options={[
                  ["video", "Camera mat"],
                  ["digital", "Digital board"],
                ]}
              />
            </div>
          </div>

          <div className="tt-stack">
            <span className="small dim" id="tt-deck-src-label">
              Deck (optional — helps click-to-identify tell printings apart without showing unplayed cards)
            </span>
            <Segmented
              labelledBy="tt-deck-src-label"
              compact
              value={sourceKind}
              onChange={(kind) => {
                setSourceKind(kind);
                if (kind === "mine" || kind === "precon" || kind === "list") {
                  // Picking a decklist doesn't force digital mode, though if no camera is attached Digital is ready immediately.
                }
              }}
              options={deckOptions}
            />
          </div>

          {sourceKind === "mine" && signedIn && (
            <div className="tt-deck-list" role="group" aria-label="Choose one of your decks">
              {myDecks.isPending && <Loading small quiet>Loading your decks…</Loading>}
              <ErrorText small error={myDecks.error} />
              {(myDecks.data ?? []).map((d) => {
                const active = selectedDeckId === d.id;
                return (
                  <Button
                    key={d.id}
                    className={`tt-deck-choice ${active ? "is-picked" : ""}`}
                    aria-pressed={active}
                    onClick={() => setSelectedDeckId(active ? "" : d.id)}
                  >
                    <CardThumb
                      src={d.commander_image}
                      name={d.name}
                      className="tt-deck-thumb"
                      fallback={<span className="tt-deck-thumb" />}
                    />
                    <span className="tt-deck-meta">
                      <span className="tt-deck-name">{d.name}</span>
                      <span className="tt-deck-sub">
                        {d.commanders.length > 0 ? d.commanders.join(" / ") : d.format}
                      </span>
                    </span>
                    <Pips identity={d.color_identity} />
                  </Button>
                );
              })}
              {myDecks.data && myDecks.data.length === 0 && (
                <p className="small dim">You don’t have any saved decks yet — pick a precon or play with your physical cards.</p>
              )}
            </div>
          )}

          {sourceKind === "precon" && (
            <div className="tt-stack">
              <Field label="Search precons">
                <input
                  value={preconSearch}
                  onChange={(e) => setPreconSearch(e.target.value)}
                  placeholder="Commander or deck name…"
                />
              </Field>
              <div className="tt-deck-list" role="group" aria-label="Choose a precon">
                {precons.isPending && <Loading small quiet>Loading precons…</Loading>}
                <ErrorText small error={precons.error} />
                {filteredPrecons.map((p) => {
                  const active = selectedPreconId === p.id;
                  return (
                    <Button
                      key={p.id}
                      className={`tt-deck-choice ${active ? "is-picked" : ""}`}
                      aria-pressed={active}
                      onClick={() => setSelectedPreconId(active ? "" : p.id)}
                    >
                      <span className="tt-deck-meta">
                        <span className="tt-deck-name">{p.name}</span>
                        <span className="tt-deck-sub">{p.commanders.join(" / ")}</span>
                      </span>
                      <Pips identity={p.color_identity} />
                    </Button>
                  );
                })}
              </div>
            </div>
          )}

          {sourceKind === "list" && (
            <label className="tt-textarea-field">
              Paste a decklist (one “qty card name” per line)
              <textarea
                className="tt-textarea"
                value={rawList}
                onChange={(e) => setRawList(e.target.value)}
                placeholder={"Commander\n1 Atraxa, Praetors' Voice\nDeck\n1 Sol Ring\n1 Arcane Signet"}
              />
            </label>
          )}

          {createError && <ErrorText error={createError} />}

          <ActionBar>
            <Button variant="primary" disabled={creating} onClick={() => void openTable()}>
              {creating ? "Opening table…" : "Open tabletop room"}
            </Button>
            {!signedIn && (
              <ButtonLink to="/signin?next=/play/tabletop">Sign in to use your decks</ButtonLink>
            )}
          </ActionBar>
        </section>

        <div className="tt-stack">
          <section className="tt-panel" aria-label="Join an existing room">
            <h2>Join a friend’s table</h2>
            <Field label="Invite link or room code" error={joinError || undefined}>
              <input
                value={inviteText}
                onChange={(e) => setInviteText(e.target.value)}
                placeholder="Paste /play/tabletop/… link"
              />
            </Field>
            <ActionBar>
              <Button onClick={joinRoom}>Join room</Button>
            </ActionBar>
          </section>

          <section className="tt-panel" aria-label="How Tabletop works">
            <h2>How it works</h2>
            <ol className="tt-steps-list">
              <li>Open a table and share the link or QR code with up to 6 players — friends don’t need an account.</li>
              <li>Use your webcam directly, or scan your seat’s Phone camera QR to stream an overhead playmat from your rear camera.</li>
              <li>Click any card on a video mat (or digital board) to identify it with Yama’s art recognizer and spotlight its Oracle text & rulings for everyone.</li>
            </ol>
          </section>
        </div>
      </div>
    </main>
  );
}
