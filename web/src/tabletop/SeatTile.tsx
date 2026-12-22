import { useCallback, useEffect, useRef, useState } from "react";
import { ActionBar, Button, CardImage, StatusPill } from "../components/ui";
import { clientToVideoPoint, videoNormToTilePercent, type NormalizedVideoPoint } from "./coords";
import { commanderDamageKey, commanderSlotsForNames } from "./session";
import type { BattlefieldCardView, CardSnap, SeatView, SpotlightEntry, ZoneName } from "./types";

export interface MatPingDot {
  id: string;
  x: number;
  y: number;
  name: string;
}

function MediaAudioPlayer({ stream, muted }: { stream: MediaStream | undefined; muted: boolean }) {
  const ref = useRef<HTMLAudioElement | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const nextStream = stream ?? null;
    const streamChanged = el.srcObject !== nextStream;
    if (streamChanged) {
      el.srcObject = nextStream;
    }
    el.muted = muted;
    if (!nextStream || muted || !(streamChanged || el.paused)) return;
    // Someone arriving by link hasn't touched the page yet, so the browser may refuse to play
    // sound until they do.
    let stale = false;
    const forget = () => {
      document.removeEventListener("click", play, true);
      document.removeEventListener("keydown", play, true);
    };
    function play() {
      forget();
      void el!.play?.()?.catch(() => {
        if (stale) return;
        document.addEventListener("click", play, true);
        document.addEventListener("keydown", play, true);
      });
    }
    play();
    return () => {
      stale = true;
      forget();
    };
  }, [stream, muted]);
  return <audio ref={ref} autoPlay playsInline />;
}

export function SeatTile({
  seat,
  allSeats,
  isCommander = false,
  isMine,
  isActive,
  canClaim,
  canEdit = true,
  hasAudio,
  audioStream,
  videoStream,
  isMuted,
  spotlightQuad,
  ping,
  onToggleMute,
  onClaim,
  onLifeDelta,
  onCounterDelta,
  onCommanderDamage,
  onVideoClick,
  onOpenPhoneQr,
  onToggleWebcam,
  webcamOn,
  onToggleRotate,
  onToggleMode,
  onOpenDeckPicker,
  onRemoveMarker,
  onSelectCard,
  onTapCard,
  onCardCounter,
  onMoveCard,
  onFlipCard,
  onDraw,
  onUntapAll,
  onOpenZone,
  onOpenTokenDialog,
  onVideoElement,
}: {
  seat: SeatView;
  allSeats?: readonly Pick<SeatView, "seat" | "name" | "claimed" | "commander_names">[];
  isCommander?: boolean;
  isMine: boolean;
  isActive: boolean;
  canClaim: boolean;
  canEdit?: boolean;
  hasAudio: boolean;
  audioStream: MediaStream | undefined;
  videoStream: MediaStream | undefined;
  isMuted: boolean;
  spotlightQuad: SpotlightEntry["quad"];
  ping: MatPingDot | undefined;
  onToggleMute: () => void;
  onClaim: () => void;
  onLifeDelta: (delta: number) => void;
  onCounterDelta: (kind: "poison" | "tax", delta: number) => void;
  onCommanderDamage?: (fromSeat: number, delta: number, commander: string) => void;
  onVideoClick: (seatIndex: number, video: HTMLVideoElement, pt: NormalizedVideoPoint) => void;
  onOpenPhoneQr: () => void;
  onToggleWebcam: () => void;
  webcamOn: boolean;
  onToggleRotate: () => void;
  onToggleMode: () => void;
  onOpenDeckPicker: () => void;
  onRemoveMarker: (markerId: string) => void;
  onSelectCard: (card: CardSnap, opts?: { isPrivate?: boolean }) => void;
  onTapCard: (cardId: number, tapped: boolean) => void;
  onCardCounter: (cardId: number, delta: number) => void;
  onMoveCard: (cardId: number, from: ZoneName, to: ZoneName, toBottom?: boolean) => void;
  onFlipCard: (card: BattlefieldCardView, field: "face_down" | "transformed") => void;
  onDraw: (n: number) => void;
  onUntapAll: () => void;
  onOpenZone: (zone: "graveyard" | "exile" | "library") => void;
  onOpenTokenDialog: () => void;
  onVideoElement?: (el: HTMLVideoElement | null) => void;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const [boxSize, setBoxSize] = useState({ width: 0, height: 0, videoWidth: 0, videoHeight: 0 });
  const [containFit, setContainFit] = useState(false);
  const [cmdDmgOpen, setCmdDmgOpen] = useState(false);
  const [partnerSeats, setPartnerSeats] = useState<Record<number, boolean>>({});

  const commanderDamageEntries = Object.entries(seat.commander_damage ?? {})
    .map(([k, dmg]) => {
      const colonIdx = k.indexOf(":");
      const fromSeat = colonIdx >= 0 ? Number(k.slice(0, colonIdx)) : Number(k);
      const commander = colonIdx >= 0 ? k.slice(colonIdx + 1) : "";
      return { key: k, fromSeat, commander, damage: dmg };
    })
    .filter((e) => Number.isInteger(e.fromSeat) && e.fromSeat >= 0 && e.damage > 0)
    .sort((a, b) => a.fromSeat - b.fromSeat || a.commander.localeCompare(b.commander));
  const showCommanderDamage = isCommander || commanderDamageEntries.length > 0;
  const commanderSources = (allSeats && allSeats.length > 0 ? allSeats : [seat]).filter(
    (s) => s.claimed || commanderDamageEntries.some((e) => e.fromSeat === s.seat),
  );
  const sourceSeatInfo = (fromIdx: number) => allSeats?.find((s) => s.seat === fromIdx) ?? (fromIdx === seat.seat ? seat : undefined);
  const sourceSeatName = (fromIdx: number) => sourceSeatInfo(fromIdx)?.name ?? `Seat ${fromIdx + 1}`;
  const sourceCommanderTitle = (fromIdx: number) => {
    const src = sourceSeatInfo(fromIdx);
    return src && src.commander_names.length > 0 ? `${src.name} (${src.commander_names.join(" / ")})` : sourceSeatName(fromIdx);
  };

  const showVideo = !!videoStream;
  const videoMounted = showVideo && seat.mode !== "digital";
  const showDigital = seat.mode === "digital" || (!showVideo && seat.has_deck);
  const fit = containFit ? "contain" : "cover";

  const updateBoxSize = useCallback(() => {
    const surface = surfaceRef.current;
    const vid = videoRef.current;
    if (!surface) return;
    const r = surface.getBoundingClientRect();
    const vw = vid?.videoWidth ?? 0;
    const vh = vid?.videoHeight ?? 0;
    setBoxSize((prev) =>
      prev.width === r.width &&
      prev.height === r.height &&
      prev.videoWidth === vw &&
      prev.videoHeight === vh
        ? prev
        : { width: r.width, height: r.height, videoWidth: vw, videoHeight: vh },
    );
  }, []);

  useEffect(() => {
    onVideoElement?.(videoMounted ? videoRef.current : null);
    return () => {
      onVideoElement?.(null);
    };
  }, [videoMounted, onVideoElement]);

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    const nextStream = videoMounted ? (videoStream ?? null) : null;
    if (el.srcObject !== nextStream) {
      el.srcObject = nextStream;
      if (nextStream) {
        void el.play?.()?.catch(() => {});
      }
    }
  }, [videoStream, videoMounted]);

  useEffect(() => {
    if (!videoMounted) return;
    const surface = surfaceRef.current;
    if (!surface || typeof ResizeObserver === "undefined") return;
    updateBoxSize();
    const ro = new ResizeObserver(updateBoxSize);
    ro.observe(surface);
    return () => ro.disconnect();
  }, [videoStream, videoMounted, updateBoxSize]);

  const quadPoints =
    spotlightQuad && spotlightQuad.length === 4
      ? spotlightQuad
          .map(([nx, ny]) =>
            videoNormToTilePercent(
              nx,
              ny,
              boxSize.width || 100,
              boxSize.height || 100,
              boxSize.videoWidth || 100,
              boxSize.videoHeight || 100,
              fit,
            )
              .map((n) => n.toFixed(2))
              .join(","),
          )
          .join(" ")
      : "";

  const pingPercent = ping
    ? videoNormToTilePercent(
        ping.x,
        ping.y,
        boxSize.width || 100,
        boxSize.height || 100,
        boxSize.videoWidth || 100,
        boxSize.videoHeight || 100,
        fit,
      )
    : null;

  return (
    <section
      className={`tt-seat ${isActive ? "is-active" : ""} ${seat.eliminated ? "is-eliminated" : ""}`}
      data-seat={seat.seat}
      aria-label={`Seat ${seat.seat + 1}: ${seat.name}`}
    >
      {hasAudio && !isMine && <MediaAudioPlayer stream={audioStream} muted={isMuted} />}

      <header className="tt-seat-head">
        <div className="tt-seat-id">
          <span className="tt-seat-dot" aria-hidden="true" />
          <div className="tt-deck-meta">
            <div className="tt-seat-name">
              {seat.name}
              {isMine ? " (You)" : ""}
            </div>
            {(seat.deck_name || seat.commander_names.length > 0) && (
              <div className="tt-deck-sub">
                {seat.commander_names.length > 0 ? seat.commander_names.join(" / ") : seat.deck_name}
              </div>
            )}
          </div>
          {isActive && <StatusPill tone="good">Turn</StatusPill>}
          {seat.poison > 0 && <StatusPill tone="warn">{seat.poison} poison</StatusPill>}
          {seat.commander_tax > 0 && <StatusPill tone="neutral">+{seat.commander_tax} tax</StatusPill>}
          {commanderDamageEntries.map(({ key, fromSeat, commander, damage }) => {
            const src = sourceSeatInfo(fromSeat);
            const srcName = sourceSeatName(fromSeat);
            const sourceEntryCount = commanderDamageEntries.filter((e) => e.fromSeat === fromSeat).length;
            const srcHasNamedDeck = !!src && src.commander_names.length > 0;
            const singleOwnCmd =
              srcHasNamedDeck &&
              src.commander_names.length === 1 &&
              src.commander_names[0] === commander &&
              sourceEntryCount === 1;
            const pillLabel =
              commander === ""
                ? srcHasNamedDeck || sourceEntryCount > 1
                  ? `${damage} cmd: ${srcName} (#1)`
                  : `${damage} cmd: ${srcName}`
                : commander === "#2"
                  ? `${damage} cmd: ${srcName} (#2)`
                  : singleOwnCmd
                    ? `${damage} cmd: ${srcName}`
                    : `${damage} cmd: ${srcName} (${commander})`;
            const pillTitle =
              commander === ""
                ? srcHasNamedDeck || sourceEntryCount > 1
                  ? `Commander damage from ${srcName} (Commander 1)`
                  : `Commander damage from ${srcName}`
                : commander === "#2"
                  ? `Commander damage from ${srcName} (Partner 2)`
                  : `Commander damage from ${srcName} (${commander})`;
            return (
              <StatusPill key={`cdmg-${key}`} tone={damage >= 21 ? "bad" : "warn"} title={pillTitle}>
                {pillLabel}
              </StatusPill>
            );
          })}
          {seat.top_revealed && seat.top_card && (
            <Button
              size="small"
              aria-label={`Inspect revealed top card ${seat.top_card.name}`}
              onClick={() => onSelectCard(seat.top_card!)}
            >
              Top: {seat.top_card.name}
            </Button>
          )}
        </div>

        <div className="tt-row">
          {seat.claimed && canEdit && (
            <div className="tt-row" role="group" aria-label={`${seat.name} counters`}>
              <Button size="small" aria-label={`Subtract 1 poison from ${seat.name}`} onClick={() => onCounterDelta("poison", -1)}>
                P-
              </Button>
              <Button size="small" aria-label={`Add 1 poison to ${seat.name}`} onClick={() => onCounterDelta("poison", 1)}>
                P+
              </Button>
              {(isCommander || seat.commander_tax > 0) && (
                <>
                  <Button size="small" aria-label={`Subtract 2 commander tax from ${seat.name}`} onClick={() => onCounterDelta("tax", -2)}>
                    Tax-
                  </Button>
                  <Button size="small" aria-label={`Add 2 commander tax to ${seat.name}`} onClick={() => onCounterDelta("tax", 2)}>
                    Tax+
                  </Button>
                </>
              )}
              {onCommanderDamage && showCommanderDamage && (
                <Button
                  size="small"
                  variant={cmdDmgOpen ? "primary" : "secondary"}
                  aria-expanded={cmdDmgOpen}
                  aria-label={`Commander damage for ${seat.name}`}
                  onClick={() => setCmdDmgOpen((v) => !v)}
                >
                  Cmd dmg
                </Button>
              )}
            </div>
          )}
          <div className="tt-life-box" role="group" aria-label={`${seat.name} life total`}>
            {seat.claimed && canEdit && (
              <>
                <Button size="small" aria-label={`Subtract 5 life from ${seat.name}`} onClick={() => onLifeDelta(-5)}>
                  -5
                </Button>
                <Button size="small" aria-label={`Subtract 1 life from ${seat.name}`} onClick={() => onLifeDelta(-1)}>
                  -1
                </Button>
              </>
            )}
            <span className="tt-life-num">{seat.life}</span>
            {seat.claimed && canEdit && (
              <>
                <Button size="small" aria-label={`Add 1 life to ${seat.name}`} onClick={() => onLifeDelta(1)}>
                  +1
                </Button>
                <Button size="small" aria-label={`Add 5 life to ${seat.name}`} onClick={() => onLifeDelta(5)}>
                  +5
                </Button>
              </>
            )}
          </div>
        </div>
        {seat.claimed && canEdit && cmdDmgOpen && onCommanderDamage && showCommanderDamage && (
          <div className="tt-cmd-dmg-row" role="group" aria-label={`Commander damage dealt to ${seat.name}`}>
            {commanderSources.flatMap((src) => {
              const namedSlots = commanderSlotsForNames(src.commander_names);
              const hasPartner2Dmg = (seat.commander_damage?.[commanderDamageKey(src.seat, "#2")] ?? 0) > 0;
              const baseSlots =
                namedSlots.length > 0
                  ? namedSlots
                  : src.claimed
                    ? partnerSeats[src.seat] || hasPartner2Dmg
                      ? ["", "#2"]
                      : [""]
                    : [];
              const extraRecorded = commanderDamageEntries
                .filter((e) => e.fromSeat === src.seat && !baseSlots.includes(e.commander))
                .map((e) => e.commander);
              const slots = [...baseSlots, ...extraRecorded];
              const canAddPartner = src.claimed && src.commander_names.length === 0 && !slots.includes("#2");

              return slots.map((cmdSlot, slotIdx) => {
                const entryKey = commanderDamageKey(src.seat, cmdSlot);
                const dmg = seat.commander_damage?.[entryKey] ?? 0;
                const slotLabel =
                  cmdSlot === ""
                    ? slots.length > 1 || src.commander_names.length > 0
                      ? "Commander 1"
                      : ""
                    : cmdSlot === "#2"
                      ? "Partner 2"
                      : cmdSlot;
                const useSourceOnlyAria =
                  slots.length === 1 && (cmdSlot === "" || cmdSlot === src.commander_names[0]);
                const fromLabel = useSourceOnlyAria
                  ? src.name
                  : `${src.name} (${slotLabel || "Commander 1"})`;
                const displayText = slotLabel ? `${src.name} (${slotLabel}): ${dmg}` : `${src.name}: ${dmg}`;
                return (
                  <div key={`cmd-src-${entryKey}`} className="tt-cmd-dmg-item">
                    <span>{displayText}</span>
                    <Button
                      size="small"
                      disabled={dmg <= 0}
                      aria-label={`Subtract 1 commander damage to ${seat.name} from ${fromLabel}`}
                      onClick={() => onCommanderDamage(src.seat, -1, cmdSlot)}
                    >
                      -1
                    </Button>
                    <Button
                      size="small"
                      aria-label={`Add 1 commander damage to ${seat.name} from ${fromLabel}`}
                      onClick={() => onCommanderDamage(src.seat, 1, cmdSlot)}
                    >
                      +1
                    </Button>
                    <Button
                      size="small"
                      aria-label={`Add 5 commander damage to ${seat.name} from ${fromLabel}`}
                      onClick={() => onCommanderDamage(src.seat, 5, cmdSlot)}
                    >
                      +5
                    </Button>
                    {canAddPartner && slotIdx === 0 && (
                      <Button
                        size="small"
                        aria-label={`Track partner commander for ${src.name}`}
                        onClick={() => setPartnerSeats((prev) => ({ ...prev, [src.seat]: true }))}
                      >
                        + Partner
                      </Button>
                    )}
                  </div>
                );
              });
            })}
            <span className="small dim">Adjusts life automatically</span>
          </div>
        )}
      </header>

      <div className="tt-mat-wrap">
        {isMine && (
          <div className="tt-zones-bar">
            <Button size="small" variant={webcamOn ? "primary" : "secondary"} onClick={onToggleWebcam}>
              {webcamOn ? "Webcam on" : "Webcam"}
            </Button>
            <Button size="small" variant={seat.phone_camera_connected ? "primary" : "secondary"} onClick={onOpenPhoneQr}>
              {seat.phone_camera_connected ? "Phone cam live" : "Phone QR"}
            </Button>
            {videoMounted && (
              <>
                <Button size="small" onClick={onToggleRotate}>Flip 180°</Button>
                <Button size="small" onClick={() => setContainFit((v) => !v)}>{containFit ? "Fill" : "Fit all"}</Button>
              </>
            )}
            <Button size="small" onClick={onOpenDeckPicker}>{seat.has_deck ? "Deck" : "Load deck"}</Button>
            {seat.has_deck && (
              <Button size="small" onClick={onToggleMode}>
                {seat.mode === "digital" ? "Show cam" : "Digital mat"}
              </Button>
            )}
          </div>
        )}

        {!isMine && (hasAudio || videoMounted) && (
          <div className="tt-zones-bar">
            {hasAudio && (
              <Button size="small" onClick={onToggleMute}>{isMuted ? "Unmute" : "Mute audio"}</Button>
            )}
            {videoMounted && (
              <Button size="small" onClick={() => setContainFit((v) => !v)}>{containFit ? "Fill" : "Fit all"}</Button>
            )}
          </div>
        )}

        {videoMounted ? (
          <div ref={surfaceRef} className="tt-video-surface">
            <video
              ref={videoRef}
              className={`tt-video ${seat.camera_rotated ? "is-rotated" : ""} ${containFit ? "is-contain" : ""}`}
              autoPlay
              muted
              playsInline
              onLoadedMetadata={updateBoxSize}
            />

            <div
              className="tt-video-hit"
              role="button"
              tabIndex={0}
              aria-label={`Click a card on ${seat.name}'s video to identify it`}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  const v = videoRef.current;
                  const s = surfaceRef.current;
                  if (!v || !s) return;
                  const r = s.getBoundingClientRect();
                  const pt = clientToVideoPoint(r.left + r.width / 2, r.top + r.height / 2, r, v.videoWidth || 1280, v.videoHeight || 720, seat.camera_rotated, fit);
                  if (pt) onVideoClick(seat.seat, v, pt);
                }
              }}
              onClick={(e) => {
                const v = videoRef.current;
                const s = surfaceRef.current;
                if (!v || !s) return;
                const rect = s.getBoundingClientRect();
                const pt = clientToVideoPoint(
                  e.clientX,
                  e.clientY,
                  rect,
                  v.videoWidth || 1280,
                  v.videoHeight || 720,
                  seat.camera_rotated,
                  fit,
                );
                if (pt) onVideoClick(seat.seat, v, pt);
              }}
            />

            <div className="tt-overlay-layer">
              {quadPoints && (
                <svg className="tt-quad-svg" viewBox="0 0 100 100" preserveAspectRatio="none">
                  <polygon className="tt-quad-poly" points={quadPoints} />
                </svg>
              )}
              {pingPercent && (
                <div
                  className="tt-ping-dot"
                  style={{ left: `${pingPercent[0]}%`, top: `${pingPercent[1]}%` }}
                  title={ping?.name}
                />
              )}
              {seat.markers.map((m) => {
                const [mx, my] = videoNormToTilePercent(
                  m.x,
                  m.y,
                  boxSize.width || 100,
                  boxSize.height || 100,
                  boxSize.videoWidth || 100,
                  boxSize.videoHeight || 100,
                  fit,
                );
                return (
                  <span key={m.id} className="tt-marker-chip" style={{ left: `${mx}%`, top: `${my}%` }}>
                    <span>{m.label}</span>
                    {isMine && (
                      <Button size="small" aria-label={`Remove marker ${m.label}`} onClick={(e) => { e.stopPropagation(); onRemoveMarker(m.id); }}>
                        ×
                      </Button>
                    )}
                  </span>
                );
              })}
            </div>
          </div>
        ) : showDigital ? (
          <div className="tt-digital-mat">
            <div className="tt-zones-bar">
              {isMine ? (
                <>
                  <Button size="small" variant="primary" onClick={() => onDraw(1)}>
                    Draw ({seat.library_count})
                  </Button>
                  <Button size="small" onClick={onUntapAll}>Untap all</Button>
                  <Button size="small" onClick={() => onOpenZone("library")}>Deck</Button>
                  <Button size="small" onClick={() => onOpenZone("graveyard")}>GY ({seat.graveyard.length})</Button>
                  <Button size="small" onClick={() => onOpenZone("exile")}>Exile ({seat.exile.length})</Button>
                  <Button size="small" onClick={onOpenTokenDialog}>+ Token</Button>
                </>
              ) : (
                <>
                  <span className="small dim">Hand: {seat.hand_count}</span>
                  <span className="small dim">Library: {seat.library_count}</span>
                  <Button size="small" onClick={() => onOpenZone("graveyard")}>GY ({seat.graveyard.length})</Button>
                  <Button size="small" onClick={() => onOpenZone("exile")}>Exile ({seat.exile.length})</Button>
                </>
              )}
            </div>

            <div className="tt-bf-area">
              <div className="tt-bf-grid">
                {seat.top_revealed && seat.top_card && (
                  <div key="revealed-top" className="tt-bf-card">
                    <Button
                      className="tt-bf-card-btn"
                      aria-label={`Revealed top card: ${seat.top_card.name}`}
                      onClick={() => onSelectCard(seat.top_card!)}
                    >
                      <CardImage
                        src={seat.top_card.image_small ?? seat.top_card.image_normal}
                        name={seat.top_card.name}
                        className="tt-bf-img"
                      />
                    </Button>
                    <div className="tt-bf-badges">
                      <span className="small dim">Top</span>
                    </div>
                  </div>
                )}

                {seat.command_zone.map((inst) => (
                  <div key={`cmd-${inst.id}`} className="tt-bf-card">
                    <Button className="tt-bf-card-btn" onClick={() => onSelectCard(inst.card)}>
                      <CardImage src={inst.card.image_small ?? inst.card.image_normal} name={inst.card.name} className="tt-bf-img" />
                    </Button>
                    <div className="tt-bf-badges">
                      <span className="small dim">Cmd</span>
                      {isMine && (
                        <>
                          <Button size="small" onClick={() => onMoveCard(inst.id, "command", "battlefield")}>
                            Cast
                          </Button>
                          <Button
                            size="small"
                            aria-label={`Move ${inst.card.name} from command zone to hand`}
                            onClick={() => onMoveCard(inst.id, "command", "hand")}
                          >
                            Hand
                          </Button>
                        </>
                      )}
                    </div>
                  </div>
                ))}

                {seat.battlefield.map((bf) => {
                  const img = bf.face_down
                    ? null
                    : bf.transformed && bf.card.back_image_normal
                      ? bf.card.back_image_normal
                      : bf.card.image_small ?? bf.card.image_normal;
                  return (
                    <div key={bf.id} className={`tt-bf-card ${bf.tapped ? "is-tapped" : ""}`}>
                      <Button
                        className="tt-bf-card-btn"
                        onClick={() => {
                          if (!bf.hidden) onSelectCard(bf.card, { isPrivate: bf.face_down });
                          if (isMine) onTapCard(bf.id, !bf.tapped);
                        }}
                      >
                        <CardImage
                          src={img}
                          name={bf.hidden ? "Face-down card" : bf.face_down ? `${bf.card.name} (face down)` : bf.card.name}
                          className="tt-bf-img"
                        />
                      </Button>
                      <div className="tt-bf-badges">
                        {bf.counters !== 0 && <span className="tt-counter-badge">{bf.counters > 0 ? `+${bf.counters}` : bf.counters}</span>}
                        {!isMine && !bf.hidden && (
                          <Button size="small" onClick={() => onSelectCard(bf.card)}>Read</Button>
                        )}
                        {isMine && (
                          <>
                            <Button size="small" aria-label={`Remove counter from ${bf.card.name}`} onClick={() => onCardCounter(bf.id, -1)}>-</Button>
                            <Button size="small" aria-label={`Add counter to ${bf.card.name}`} onClick={() => onCardCounter(bf.id, 1)}>+</Button>
                            <Button
                              size="small"
                              aria-label={bf.face_down ? `Turn ${bf.card.name} face up` : `Turn ${bf.card.name} face down`}
                              onClick={() => onFlipCard(bf, "face_down")}
                            >
                              {bf.face_down ? "Face up" : "Face down"}
                            </Button>
                            {bf.card.back_image_normal && !bf.face_down && (
                              <Button size="small" aria-label={`Transform ${bf.card.name}`} onClick={() => onFlipCard(bf, "transformed")}>Flip</Button>
                            )}
                            <Button size="small" aria-label={`Return ${bf.card.name} to hand`} onClick={() => onMoveCard(bf.id, "battlefield", "hand")}>Hand</Button>
                            <Button size="small" aria-label={`Move ${bf.card.name} to graveyard`} onClick={() => onMoveCard(bf.id, "battlefield", "graveyard")}>GY</Button>
                            <Button size="small" aria-label={`Exile ${bf.card.name}`} onClick={() => onMoveCard(bf.id, "battlefield", "exile")}>Exile</Button>
                            <Button size="small" aria-label={`Put ${bf.card.name} on top of library`} onClick={() => onMoveCard(bf.id, "battlefield", "library", false)}>Top</Button>
                            <Button size="small" aria-label={`Put ${bf.card.name} on bottom of library`} onClick={() => onMoveCard(bf.id, "battlefield", "library", true)}>Bottom</Button>
                            {isCommander && seat.commander_names.includes(bf.card.name) && (
                              <Button size="small" aria-label={`Move ${bf.card.name} to command zone`} onClick={() => onMoveCard(bf.id, "battlefield", "command")}>Cmd</Button>
                            )}
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        ) : (
          <div className="tt-seat-placeholder">
            {!seat.claimed ? (
              <>
                <p className="dim">Open seat</p>
                {canClaim && (
                  <ActionBar align="center">
                    <Button variant="primary" onClick={onClaim}>Take seat {seat.seat + 1}</Button>
                  </ActionBar>
                )}
              </>
            ) : isMine ? (
              <>
                <p className="dim">Add your playmat camera or load a Yama deck.</p>
                <ActionBar align="center">
                  <Button variant="primary" onClick={onOpenPhoneQr}>Phone camera QR</Button>
                  <Button onClick={onToggleWebcam}>Turn on webcam</Button>
                  <Button onClick={onOpenDeckPicker}>Load deck</Button>
                </ActionBar>
              </>
            ) : (
              <p className="dim">
                {seat.video_peer_id ? `Connecting to ${seat.name}'s camera…` : `${seat.name} has not turned on a camera yet.`}
              </p>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
