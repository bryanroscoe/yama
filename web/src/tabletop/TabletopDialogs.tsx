import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { api, errorMessage, type DeckSummary } from "../api";
import { useMe } from "../auth";
import {
  ActionBar,
  Button,
  CardThumb,
  CopyButton,
  Dialog,
  ErrorText,
  Field,
  Loading,
  Pips,
  Segmented,
} from "../components/ui";
import { QrCode } from "./QrCode";
import { formatDeckLoadNotice } from "./session";
import type { CardInstance, CardSnap, LoadDeckRes, PublicPreconList, RoomView, SeatMode, SeatView, ZoneName } from "./types";

export function InviteDialog({
  open,
  inviteUrl,
  roomId,
  shareKey,
  onClose,
}: {
  open: boolean;
  inviteUrl: string;
  roomId: string;
  shareKey: string;
  onClose: () => void;
}) {
  if (!open) return null;
  return (
    <Dialog title="Invite players" onClose={onClose}>
      <div className="tt-qr-panel">
        <p className="small dim">Friends can join right from this link or scan the QR code — no account needed.</p>
        <p className="small dim">People in the room connect directly, so they can see each other's IP address.</p>
        <QrCode url={inviteUrl} label="QR code to join this Tabletop room" />
        <ActionBar align="center">
          <CopyButton text={inviteUrl} label="Copy invite link" />
          <CopyButton text={`${roomId}#${shareKey}`} label="Copy room code" />
        </ActionBar>
      </div>
    </Dialog>
  );
}

export function PhoneCamDialog({
  open,
  camUrl,
  seatName,
  connected,
  rotated,
  onRotate,
  onRegenerate,
  onClose,
}: {
  open: boolean;
  camUrl: string;
  seatName: string;
  connected: boolean;
  rotated: boolean;
  onRotate: () => void;
  onRegenerate: () => void;
  onClose: () => void;
}) {
  if (!open) return null;
  return (
    <Dialog title={`Phone camera: ${seatName}`} onClose={onClose}>
      <div className="tt-qr-panel">
        <p className="small dim">
          {connected
            ? "A phone camera is connected to this seat. Scan again on another device or rotate if upside down."
            : "Scan this QR code with your phone camera to stream your overhead playmat straight to this seat."}
        </p>
        <QrCode url={camUrl} label={`QR code to stream phone camera for ${seatName}`} />
        <ActionBar align="center">
          <CopyButton text={camUrl} label="Copy camera link" />
          <Button onClick={onRotate}>{rotated ? "Unflip 180°" : "Flip 180°"}</Button>
          <Button onClick={onRegenerate}>New QR code</Button>
        </ActionBar>
      </div>
    </Dialog>
  );
}

export function LoadDeckDialog({
  open,
  currentMode,
  onLoad,
  onClose,
}: {
  open: boolean;
  currentMode: SeatMode;
  onLoad: (source: { deck_id?: string; precon_id?: string; raw_list?: string; mode: SeatMode }) => Promise<LoadDeckRes | void>;
  onClose: () => void;
}) {
  const me = useMe();
  const signedIn = !!me.data;
  const [tab, setTab] = useState<"mine" | "precon" | "list">(signedIn ? "mine" : "precon");
  const [mode, setMode] = useState<SeatMode>(currentMode);
  const [preconSearch, setPreconSearch] = useState("");
  const [rawList, setRawList] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  // The dialog is mounted before a joiner has a seat, so it takes the seat's mode when it opens.
  useEffect(() => {
    if (open) setMode(currentMode);
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  const myDecks = useQuery({
    queryKey: ["decks"],
    queryFn: ({ signal }) => api<DeckSummary[]>("/api/decks", { signal }),
    enabled: open && signedIn,
    staleTime: 60_000,
  });

  const precons = useQuery({
    queryKey: ["public-precons"],
    queryFn: ({ signal }) => api<PublicPreconList>("/api/public/precons", { signal }),
    enabled: open && tab === "precon",
    staleTime: 5 * 60_000,
  });

  const filteredPrecons = useMemo(() => {
    const q = preconSearch.trim().toLowerCase();
    const list = precons.data?.precons ?? [];
    if (!q) return list.slice(0, 35);
    return list.filter((p) => p.name.toLowerCase().includes(q) || p.commanders.some((c) => c.toLowerCase().includes(q))).slice(0, 35);
  }, [precons.data?.precons, preconSearch]);

  if (!open) return null;

  async function pick(payload: { deck_id?: string; precon_id?: string; raw_list?: string }) {
    setError("");
    setBusy(true);
    try {
      const res = await onLoad({ ...payload, mode });
      if (res?.unknown && res.unknown.length > 0) {
        setError(formatDeckLoadNotice(res.deck_name, res.unknown));
        return;
      }
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog title="Load a deck into your seat" onClose={onClose}>
      <div className="tt-stack">
        {error && <ErrorText error={error} />}
        <div className="tt-between">
          <Segmented
            label="Deck source"
            compact
            value={tab}
            onChange={(v) => setTab(v)}
            options={
              signedIn
                ? [
                    ["mine", "Your decks"],
                    ["precon", "Precons"],
                    ["list", "Paste list"],
                  ]
                : [
                    ["precon", "Precons"],
                    ["list", "Paste list"],
                  ]
            }
          />
          <Segmented
            label="Mat mode"
            compact
            value={mode}
            onChange={(m) => setMode(m)}
            options={[
              ["digital", "Digital board"],
              ["video", "Camera + prior"],
            ]}
          />
        </div>

        {tab === "mine" && signedIn && (
          <div className="tt-deck-list">
            {myDecks.isPending && <Loading small quiet>Loading your decks…</Loading>}
            <ErrorText small error={myDecks.error} />
            {(myDecks.data ?? []).map((d) => (
              <Button
                key={d.id}
                className="tt-deck-choice"
                disabled={busy}
                onClick={() => void pick({ deck_id: d.id })}
              >
                <CardThumb src={d.commander_image} name={d.name} className="tt-deck-thumb" fallback={<span className="tt-deck-thumb" />} />
                <span className="tt-deck-meta">
                  <span className="tt-deck-name">{d.name}</span>
                  <span className="tt-deck-sub">{d.commanders.join(" / ") || d.format}</span>
                </span>
                <Pips identity={d.color_identity} />
              </Button>
            ))}
          </div>
        )}

        {tab === "precon" && (
          <div className="tt-stack">
            <Field label="Search precons">
              <input value={preconSearch} onChange={(e) => setPreconSearch(e.target.value)} placeholder="Precon or commander…" />
            </Field>
            <div className="tt-deck-list">
              {precons.isPending && <Loading small quiet>Loading precons…</Loading>}
              <ErrorText small error={precons.error} />
              {filteredPrecons.map((p) => (
                <Button key={p.id} className="tt-deck-choice" disabled={busy} onClick={() => void pick({ precon_id: p.id })}>
                  <span className="tt-deck-meta">
                    <span className="tt-deck-name">{p.name}</span>
                    <span className="tt-deck-sub">{p.commanders.join(" / ")}</span>
                  </span>
                  <Pips identity={p.color_identity} />
                </Button>
              ))}
            </div>
          </div>
        )}

        {tab === "list" && (
          <div className="tt-stack">
            <label className="tt-textarea-field">
              Paste card list
              <textarea
                className="tt-textarea"
                value={rawList}
                onChange={(e) => setRawList(e.target.value)}
                placeholder={"1 Sol Ring\n1 Arcane Signet\n1 Command Tower"}
              />
            </label>
            <ActionBar>
              <Button variant="primary" disabled={busy || !rawList.trim()} onClick={() => void pick({ raw_list: rawList })}>
                Load list
              </Button>
            </ActionBar>
          </div>
        )}
      </div>
    </Dialog>
  );
}

export function ZoneDialog({
  open,
  title,
  zone,
  isMine,
  commanderNames,
  cards,
  librarySearchQuery,
  onLibrarySearch,
  onPeekTop,
  onShuffle,
  onMill,
  onSelectCard,
  onMoveCard,
  onClose,
}: {
  open: boolean;
  title: string;
  zone: "graveyard" | "exile" | "library";
  isMine: boolean;
  commanderNames?: string[];
  cards: CardInstance[];
  librarySearchQuery: string;
  onLibrarySearch: (q: string) => void;
  onPeekTop: (n: number) => void;
  onShuffle: () => void;
  onMill?: (count: number) => void;
  onSelectCard: (card: CardSnap) => void;
  onMoveCard: (instanceId: number, from: ZoneName, to: ZoneName, toBottom?: boolean, faceDown?: boolean) => void;
  onClose: () => void;
}) {
  if (!open) return null;
  return (
    <Dialog title={title} onClose={onClose}>
      <div className="tt-stack">
        {zone === "library" && isMine && (
          <div className="tt-stack">
            <ActionBar>
              <Button size="small" onClick={() => onPeekTop(1)}>Scry 1</Button>
              <Button size="small" onClick={() => onPeekTop(2)}>Scry 2</Button>
              <Button size="small" onClick={() => onPeekTop(3)}>Scry / Peek 3</Button>
              <Button size="small" onClick={() => onPeekTop(7)}>Peek 7</Button>
              <Button size="small" onClick={onShuffle}>Shuffle</Button>
              {onMill && <Button size="small" onClick={() => onMill(1)}>Mill 1</Button>}
            </ActionBar>
            <Field label="Search your library">
              <input
                value={librarySearchQuery}
                onChange={(e) => onLibrarySearch(e.target.value)}
                placeholder="Type card or type name…"
              />
            </Field>
          </div>
        )}

        <div className="tt-deck-list">
          {cards.map((inst) => (
            <div key={inst.id} className="tt-between tt-zone-row">
              <Button size="small" onClick={() => onSelectCard(inst.card)}>
                {inst.card.name}
              </Button>
              {isMine && (
                <div className="tt-row">
                  <Button size="small" onClick={() => onMoveCard(inst.id, zone, "battlefield")}>Play</Button>
                  <Button
                    size="small"
                    aria-label={`Put ${inst.card.name} onto battlefield face down`}
                    onClick={() => onMoveCard(inst.id, zone, "battlefield", false, true)}
                  >
                    Face down
                  </Button>
                  <Button size="small" onClick={() => onMoveCard(inst.id, zone, "hand")}>Hand</Button>
                  {zone !== "graveyard" && (
                    <Button size="small" onClick={() => onMoveCard(inst.id, zone, "graveyard")}>GY</Button>
                  )}
                  {zone !== "exile" && (
                    <Button size="small" onClick={() => onMoveCard(inst.id, zone, "exile")}>Exile</Button>
                  )}
                  {commanderNames?.includes(inst.card.name) && (
                    <Button size="small" onClick={() => onMoveCard(inst.id, zone, "command")}>Cmd</Button>
                  )}
                  <Button size="small" onClick={() => onMoveCard(inst.id, zone, "library", false)}>Top</Button>
                  <Button size="small" onClick={() => onMoveCard(inst.id, zone, "library", true)}>Bottom</Button>
                </div>
              )}
            </div>
          ))}
          {cards.length === 0 && <p className="small dim">No cards shown yet.</p>}
        </div>
      </div>
    </Dialog>
  );
}

const TOKEN_PRESETS = [
  { name: "Treasure", pt: "" },
  { name: "Food", pt: "" },
  { name: "Clue", pt: "" },
  { name: "Soldier", pt: "1/1" },
  { name: "Zombie", pt: "2/2" },
  { name: "Saproling", pt: "1/1" },
  { name: "Spirit", pt: "1/1" },
  { name: "Beast", pt: "3/3" },
  { name: "Angel", pt: "4/4" },
];

export function TokenDialog({
  open,
  onCreate,
  onClose,
}: {
  open: boolean;
  onCreate: (name: string, pt?: string) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState("");
  const [pt, setPt] = useState("1/1");
  if (!open) return null;
  return (
    <Dialog title="Create token" onClose={onClose}>
      <div className="tt-stack">
        <div className="tt-row">
          {TOKEN_PRESETS.map((p) => (
            <Button
              key={p.name}
              size="small"
              onClick={() => {
                onCreate(p.name, p.pt || undefined);
                onClose();
              }}
            >
              {p.pt ? `${p.pt} ${p.name}` : p.name}
            </Button>
          ))}
        </div>
        <div className="tt-row tt-field-row">
          <Field label="Custom token name">
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Elf Warrior" />
          </Field>
          <Field label="Power/Toughness">
            <input value={pt} onChange={(e) => setPt(e.target.value)} placeholder="1/1" />
          </Field>
        </div>
        <ActionBar>
          <Button
            variant="primary"
            disabled={!name.trim()}
            onClick={() => {
              onCreate(name.trim(), pt.trim() || undefined);
              onClose();
            }}
          >
            Create custom token
          </Button>
        </ActionBar>
      </div>
    </Dialog>
  );
}

export function SettingsDialog({
  open,
  room,
  mySeat,
  onAddSeat,
  onRenameSeat,
  onResetGame,
  onLeaveSeat,
  onSaveFinishedGame,
  onClose,
}: {
  open: boolean;
  room: RoomView;
  mySeat: SeatView | null;
  onAddSeat: () => void;
  onRenameSeat: (name: string) => void;
  onResetGame: (startingLife: number) => void;
  onLeaveSeat: () => void;
  onSaveFinishedGame: ((winnerSeat: number | null) => Promise<void>) | null;
  onClose: () => void;
}) {
  const [nameInput, setNameInput] = useState(mySeat?.name ?? "");
  const [lifeInput, setLifeInput] = useState(String(room.starting_life));
  const [winnerSeat, setWinnerSeat] = useState<number | null>(null);
  const [savedNotice, setSavedNotice] = useState("");
  if (!open) return null;

  return (
    <Dialog title="Table settings" onClose={onClose}>
      <div className="tt-stack">
        {mySeat && (
          <div className="tt-row tt-field-row">
            <Field label="Your display name">
              <input value={nameInput} onChange={(e) => setNameInput(e.target.value)} maxLength={48} />
            </Field>
            <Button
              onClick={() => {
                if (nameInput.trim()) onRenameSeat(nameInput.trim());
              }}
            >
              Save name
            </Button>
            <Button onClick={onLeaveSeat}>Leave seat</Button>
          </div>
        )}

        <div className="tt-row tt-field-row">
          {room.seats.length < 6 && (
            <Button onClick={onAddSeat}>+ Add open seat</Button>
          )}
          <Field label="Starting life">
            <input value={lifeInput} onChange={(e) => setLifeInput(e.target.value)} inputMode="numeric" />
          </Field>
          <Button
            onClick={() => {
              const parsed = Number(lifeInput) || room.starting_life;
              onResetGame(parsed);
              onClose();
            }}
          >
            Reset game
          </Button>
        </div>

        {onSaveFinishedGame && (
          <div className="tt-stack">
            <strong>Save game to your Yama history</strong>
            <div className="tt-row">
              {room.seats.filter((s) => s.claimed).map((s) => (
                <Button
                  key={s.seat}
                  size="small"
                  variant={winnerSeat === s.seat ? "primary" : "secondary"}
                  onClick={() => setWinnerSeat(s.seat)}
                >
                  {s.name} won
                </Button>
              ))}
              <Button size="small" variant={winnerSeat === null ? "primary" : "secondary"} onClick={() => setWinnerSeat(null)}>
                Draw / Unfinished
              </Button>
            </div>
            <ActionBar>
              <Button
                onClick={() => {
                  void onSaveFinishedGame(winnerSeat).then(() => setSavedNotice("Saved to your Game history."));
                }}
              >
                Save game record
              </Button>
              {savedNotice && <span className="small">{savedNotice}</span>}
            </ActionBar>
          </div>
        )}
      </div>
    </Dialog>
  );
}
