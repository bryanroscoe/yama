import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useParams } from "react-router";
import { api, errorMessage, publicOrigin } from "../api";
import { useMe } from "../auth";
import { ask } from "../components/confirm";
import {
  ActionBar,
  Button,
  ButtonLink,
  CardImage,
  ErrorText,
  Loading,
  StatusPill,
} from "../components/ui";
import type { LoadState } from "../scanner/artClient";
import { useScreenAwake } from "../table/wakeLock";
import { CardReader, type ActiveInspection } from "./CardReader";
import type { NormalizedVideoPoint } from "./coords";
import { TabletopRtc } from "./rtc";
import { SeatTile, type MatPingDot } from "./SeatTile";
import {
  applyLibraryMutationToCache,
  captureErrorText,
  emptyLibraryCache,
  formatDeckLoadNotice,
  issueLibraryRequest,
  loadRoomSession,
  parseHashParams,
  phoneCameraUrl,
  receiveLibraryResult,
  reconcileLibraryCacheWithState,
  roomInviteUrl,
  saveRoomSession,
  tabletopMicSupported,
  tabletopWsUrl,
  terminalWsCloseError,
  type LibraryMutationAction,
  type LibraryViewCache,
} from "./session";
import {
  InviteDialog,
  LoadDeckDialog,
  PhoneCamDialog,
  SettingsDialog,
  TokenDialog,
  ZoneDialog,
} from "./TabletopDialogs";
import type {
  BattlefieldCardView,
  CardInstance,
  CardSnap,
  LoadDeckRes,
  ResolvedCard,
  ResolveScanRes,
  RoomInfoRes,
  RoomView,
  SeatMode,
  ServerWsMsg,
  ZoneName,
} from "./types";
import {
  createRoomRecognizerLoader,
  createSeatSourceTracker,
  identifyVideoClick,
  spotlightMatchesSeat,
  type SpotlightVideoSource,
} from "./videoScan";
import "./tabletop.css";

/** About two minutes with the backoff below. */
export const MAX_ROOM_RECONNECT_ATTEMPTS = 19;
const SCANNING_PREVIEW_TEXT = "Looking at clicked card…";

function formatLoadState(s: LoadState): string {
  if (s.kind === "preparing") return "Preparing card recognizer…";
  if (s.total > 0) {
    const pct = Math.min(100, Math.round((s.loaded / s.total) * 100));
    return `Downloading scanner (${pct}%)…`;
  }
  return "Downloading scanner…";
}

interface PendingAssist {
  seat: number;
  videoPeerId: string;
  videoSeq: number;
  rotated: boolean;
  epoch: number;
  sig: string;
  selSeq: number;
  timer: ReturnType<typeof setTimeout>;
}

export function TabletopRoom() {
  const { id = "" } = useParams();
  const me = useMe();
  const accountId = me.data?.id ?? null;
  return <TabletopRoomSession key={`${id}:${accountId ?? "guest"}`} accountId={accountId} />;
}

function TabletopRoomSession({ accountId }: { accountId: string | null }) {
  const { id = "" } = useParams();
  const location = useLocation();
  const { hash } = location;
  const navState = (location.state as { initialNotice?: string; noticeAccountId?: string | null } | null) ?? null;
  useScreenAwake(true);

  const stored = useMemo(() => loadRoomSession(id, accountId), [id, accountId]);
  const hashParams = useMemo(() => parseHashParams(hash), [hash]);
  const shareKey = hashParams.get("key") ?? stored?.key ?? "";

  const [roomInfo, setRoomInfo] = useState<RoomInfoRes | null>(null);
  const [room, setRoom] = useState<RoomView | null>(null);
  const [loadError, setLoadError] = useState("");
  const [wsStatus, setWsStatus] = useState<"connecting" | "live" | "reconnecting">("connecting");
  const [myPeerId, setMyPeerId] = useState("");
  const [mySeat, setMySeat] = useState<number | null>(stored?.seat ?? null);
  const [seatToken, setSeatToken] = useState(stored?.seatToken ?? "");
  const [camToken, setCamToken] = useState(stored?.camToken ?? "");

  const [remoteStreams, setRemoteStreams] = useState<Record<string, MediaStream>>({});
  const [localVideoStream, setLocalVideoStream] = useState<MediaStream | null>(null);
  const [localCamOn, setLocalCamOn] = useState(false);
  const [localMicOn, setLocalMicOn] = useState(false);
  const [mutedSeats, setMutedSeats] = useState<Record<number, boolean>>({});
  const [pings, setPings] = useState<Record<number, MatPingDot>>({});

  const [readerOpen, setReaderOpen] = useState(true);
  const [scanning, setScanning] = useState(false);
  const [scanStatus, setScanStatus] = useState("");
  const [inspection, setInspection] = useState<ActiveInspection | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<ResolvedCard[]>([]);
  const [searching, setSearching] = useState(false);
  const [notice, setNotice] = useState(() =>
    navState?.initialNotice && (navState.noticeAccountId ?? null) === accountId ? navState.initialNotice : "",
  );
  // The notice that is good news, so it isn't announced as an error.
  const [loadedNotice, setLoadedNotice] = useState("");

  const [inviteOpen, setInviteOpen] = useState(false);
  const [phoneQrOpen, setPhoneQrOpen] = useState(false);
  const [deckOpen, setDeckOpen] = useState(false);
  const [tokenOpen, setTokenOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [zoneDialog, setZoneDialog] = useState<{ seat: number; zone: "graveyard" | "exile" | "library" } | null>(null);
  const [peekCards, setPeekCards] = useState<CardInstance[]>([]);
  const [libraryQuery, setLibraryQuery] = useState("");
  const [libraryCards, setLibraryCards] = useState<CardInstance[]>([]);
  const [reconnectNonce, setReconnectNonce] = useState(0);

  const wsRef = useRef<WebSocket | null>(null);
  const rtcRef = useRef<TabletopRtc | null>(null);
  const videoTrackRef = useRef<MediaStreamTrack | null>(null);
  const audioTrackRef = useRef<MediaStreamTrack | null>(null);
  const videoGenRef = useRef(0);
  const audioGenRef = useRef(0);
  const mountedRef = useRef(true);
  const accountIdRef = useRef<string | null>(accountId);
  const roomRef = useRef<RoomView | null>(null);
  const mySeatRef = useRef<number | null>(mySeat);
  const seatTokenRef = useRef(seatToken);
  const camTokenRef = useRef(camToken);
  const minStateSeqRef = useRef<number | null>(null);
  const pendingClaimGraceRef = useRef(0);
  const pendingLeaveSeatRef = useRef(false);
  const remoteStreamsRef = useRef<Record<string, MediaStream>>({});
  const libCacheRef = useRef<LibraryViewCache>(emptyLibraryCache());
  const selectionSeqRef = useRef(0);
  const searchSeqRef = useRef(0);
  const sourceTrackerRef = useRef<ReturnType<typeof createSeatSourceTracker> | null>(null);
  const activeScanRef = useRef<{ selSeq: number; seat: number; sourceEpoch: number } | null>(null);
  const pendingAssistRef = useRef<Map<string, PendingAssist>>(new Map());
  const localVideoElRef = useRef<HTMLVideoElement | null>(null);
  const handleOwnVideoElement = useCallback((el: HTMLVideoElement | null) => {
    localVideoElRef.current = el;
  }, []);

  const getSourceTracker = () => (sourceTrackerRef.current ??= createSeatSourceTracker());

  accountIdRef.current = accountId;
  roomRef.current = room;
  mySeatRef.current = mySeat;
  seatTokenRef.current = seatToken;
  camTokenRef.current = camToken;

  const loader = useMemo(
    () =>
      createRoomRecognizerLoader(() =>
        api(`/api/tabletop/${encodeURIComponent(id)}/scan-bundle?key=${encodeURIComponent(shareKey)}`),
      ),
    [id, shareKey],
  );

  const sendWs = useCallback((payload: unknown): boolean => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(payload));
      return true;
    }
    return false;
  }, []);

  const commitLibCache = useCallback(
    (next: LibraryViewCache, refreshSearch: string | null) => {
      let updated = next;
      if (refreshSearch) {
        const issued = issueLibraryRequest(updated, "search", refreshSearch);
        if (sendWs({ type: "search_library", query: refreshSearch, req_id: issued.reqId })) {
          updated = issued.cache;
        }
      }
      libCacheRef.current = updated;
      setPeekCards(updated.peekCards);
      setLibraryCards(updated.libraryCards);
      setLibraryQuery(updated.query);
    },
    [sendWs],
  );

  const invalidateLibraryView = useCallback(
    (action: LibraryMutationAction) => {
      const { cache, refreshSearch } = applyLibraryMutationToCache(libCacheRef.current, action);
      commitLibCache(cache, refreshSearch);
    },
    [commitLibCache],
  );

  const clearPendingAssists = useCallback(() => {
    for (const entry of pendingAssistRef.current.values()) {
      clearTimeout(entry.timer);
    }
    pendingAssistRef.current.clear();
  }, []);

  const clearTransientScanStatus = useCallback(() => {
    setScanStatus((prev) => (prev && prev !== "Scanner ready" ? "" : prev));
  }, []);

  const clearTransientScanPreview = useCallback(() => {
    clearTransientScanStatus();
    setInspection((prev) => {
      if (!prev || prev.previewText !== SCANNING_PREVIEW_TEXT) return prev;
      return prev.card ? { ...prev, previewText: undefined } : null;
    });
  }, [clearTransientScanStatus]);

  const clearPrivateSeatState = useCallback(
    (opts?: { keepSeatDialogs?: boolean }) => {
      selectionSeqRef.current += 1;
      searchSeqRef.current += 1;
      clearPendingAssists();
      setScanning(false);
      setSearching(false);
      clearTransientScanStatus();
      invalidateLibraryView({ type: "reset" });
      setZoneDialog((z) => (z?.zone === "library" ? null : z));
      setSearchResults([]);
      setInspection((prev) => {
        if (!prev || prev.isPrivate) return null;
        return prev.previewText === SCANNING_PREVIEW_TEXT
          ? prev.card
            ? { ...prev, previewText: undefined }
            : null
          : prev;
      });
      if (!opts?.keepSeatDialogs) {
        setDeckOpen(false);
        setPhoneQrOpen(false);
        setTokenOpen(false);
        setSettingsOpen(false);
      }
    },
    [clearPendingAssists, clearTransientScanStatus, invalidateLibraryView],
  );

  const cancelSeatScans = useCallback(
    (seatIdx: number) => {
      let canceledCurrent = false;
      for (const [reqId, pending] of [...pendingAssistRef.current.entries()]) {
        if (pending.seat === seatIdx) {
          clearTimeout(pending.timer);
          pendingAssistRef.current.delete(reqId);
          if (selectionSeqRef.current === pending.selSeq) {
            canceledCurrent = true;
          }
        }
      }
      if (activeScanRef.current?.seat === seatIdx && selectionSeqRef.current === activeScanRef.current.selSeq) {
        activeScanRef.current = null;
        canceledCurrent = true;
      }
      if (canceledCurrent) {
        selectionSeqRef.current += 1;
        setScanning(false);
        clearTransientScanPreview();
      }
    },
    [clearTransientScanPreview],
  );

  const bumpSeatSourceEpoch = useCallback(
    (seatIdx: number) => {
      getSourceTracker().bump(seatIdx);
      cancelSeatScans(seatIdx);
    },
    [cancelSeatScans],
  );

  const isAssistStillValid = useCallback((entry: PendingAssist, fromPeerId?: string): boolean => {
    if (!mountedRef.current || selectionSeqRef.current !== entry.selSeq) return false;
    if (!getSourceTracker().isValid(entry, roomRef.current?.seats[entry.seat])) return false;
    return fromPeerId === undefined || fromPeerId === entry.videoPeerId;
  }, []);

  const inspectManualCard = useCallback(
    (next: ActiveInspection) => {
      selectionSeqRef.current += 1;
      searchSeqRef.current += 1;
      clearPendingAssists();
      setScanning(false);
      setSearching(false);
      clearTransientScanStatus();
      setReaderOpen(true);
      setInspection(next);
    },
    [clearPendingAssists, clearTransientScanStatus],
  );

  const syncLocalMedia = useCallback(
    async (opts?: { videoChanged?: boolean }) => {
      const videoChanged = opts?.videoChanged ?? true;
      const vt = videoTrackRef.current;
      const at = audioTrackRef.current;
      if (videoChanged) {
        setLocalVideoStream(vt ? new MediaStream([vt]) : null);
      }
      await rtcRef.current?.setLocalTracks({ video: vt, audio: at });
      sendWs({
        type: "media_state",
        has_video: !!vt,
        has_audio: !!at,
        video_changed: videoChanged,
      });
    },
    [sendWs],
  );

  const stopAllLocalMedia = useCallback(() => {
    videoGenRef.current += 1;
    audioGenRef.current += 1;
    if (mySeatRef.current !== null) {
      bumpSeatSourceEpoch(mySeatRef.current);
    }
    videoTrackRef.current?.stop();
    videoTrackRef.current = null;
    audioTrackRef.current?.stop();
    audioTrackRef.current = null;
    localVideoElRef.current = null;
    setLocalCamOn(false);
    setLocalMicOn(false);
    setLocalVideoStream(null);
    void rtcRef.current?.setLocalTracks({ video: null, audio: null });
    sendWs({ type: "media_state", has_video: false, has_audio: false });
  }, [bumpSeatSourceEpoch, sendWs]);

  // Resolve initial room info (and verify key access).
  useEffect(() => {
    let alive = true;
    setLoadError("");
    void api<RoomInfoRes>(`/api/tabletop/${encodeURIComponent(id)}?key=${encodeURIComponent(shareKey)}`)
      .then((info) => {
        if (!alive) return;
        setRoomInfo(info);
        const currentSeat = mySeatRef.current;
        saveRoomSession(id, {
          key: shareKey,
          accountId: accountIdRef.current,
          seat: currentSeat ?? undefined,
          seatToken: currentSeat !== null ? (seatTokenRef.current || undefined) : undefined,
          camToken: currentSeat !== null ? (camTokenRef.current || undefined) : undefined,
        });
      })
      .catch((e) => {
        if (alive) setLoadError(errorMessage(e));
      });
    return () => {
      alive = false;
    };
  }, [id, shareKey, reconnectNonce]); // eslint-disable-line react-hooks/exhaustive-deps

  const resolveCandidates = useCallback(
    async (
      seatIdx: number | null,
      candidates: { scryfall_id?: string | null; name?: string | null; score: number }[],
      quad?: [number, number][] | null,
      fallbackMsg?: string,
      opts?: { selSeq?: number; source?: SpotlightVideoSource | null; checkValid?: () => boolean },
    ) => {
      const stillValid = () => {
        if (!mountedRef.current) return false;
        if (opts?.selSeq !== undefined && selectionSeqRef.current !== opts.selSeq) return false;
        if (opts?.checkValid && !opts.checkValid()) return false;
        return true;
      };
      if (!stillValid()) return;
      const ownSeatToken =
        mySeatRef.current === seatIdx && seatTokenRef.current ? seatTokenRef.current : undefined;
      const res = await api<ResolveScanRes>(`/api/tabletop/${encodeURIComponent(id)}/resolve-scan`, {
        method: "POST",
        json: {
          key: shareKey,
          seat: seatIdx,
          ...(ownSeatToken ? { seat_token: ownSeatToken } : {}),
          candidates,
        },
      });
      if (!stillValid()) return;
      const source = opts?.source ?? null;
      setInspection({
        card: res.best?.card ?? null,
        rulings: res.best?.rulings,
        candidates: res.matches,
        fromSeat: seatIdx,
        quad: quad ?? null,
        source,
        previewText: res.best ? undefined : fallbackMsg ?? "No card matched there — type its name above.",
      });
      if (res.best) {
        sendWs({
          type: "spotlight",
          oracle_id: res.best.card.oracle_id,
          target_seat: seatIdx,
          quad: quad ?? null,
          ...(source
            ? {
                source_peer_id: source.peerId,
                source_video_seq: source.videoSeq,
                source_rotated: source.rotated,
              }
            : {}),
        });
      }
    },
    [id, sendWs, shareKey],
  );

  // Maintain WebSocket + WebRTC peer connections cleanly with bounded reconnect.
  useEffect(() => {
    if (!roomInfo || loadError) return;
    let alive = true;
    let retryMs = 1000;
    let failedAttempts = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;

    const rtc = new TabletopRtc(
      sendWs,
      {
        onRemoteStream: (peerId, stream) => {
          if (!alive) return;
          if (remoteStreamsRef.current[peerId] && remoteStreamsRef.current[peerId] !== stream) {
            for (const s of roomRef.current?.seats ?? []) {
              if (s.video_peer_id === peerId) bumpSeatSourceEpoch(s.seat);
            }
          }
          remoteStreamsRef.current = { ...remoteStreamsRef.current, [peerId]: stream };
          setRemoteStreams(remoteStreamsRef.current);
        },
        onRemoteEnded: (peerId) => {
          if (!alive) return;
          for (const s of roomRef.current?.seats ?? []) {
            if (s.video_peer_id === peerId) bumpSeatSourceEpoch(s.seat);
          }
          if (!(peerId in remoteStreamsRef.current)) return;
          const copy = { ...remoteStreamsRef.current };
          delete copy[peerId];
          remoteStreamsRef.current = copy;
          setRemoteStreams(copy);
        },
      },
      { iceServers: roomInfo.ice_servers },
    );
    rtcRef.current = rtc;

    const connect = () => {
      if (!alive) return;
      const latestSess = loadRoomSession(id, accountIdRef.current);
      const reconnectSeat = latestSess?.seat ?? mySeatRef.current;
      const reconnectSeatToken =
        reconnectSeat !== null && reconnectSeat !== undefined
          ? (latestSess?.seatToken ?? (seatTokenRef.current || undefined))
          : undefined;
      const url = tabletopWsUrl(id, {
        role: "player",
        key: shareKey,
        seat: reconnectSeat,
        seat_token: reconnectSeatToken,
      });
      const ws = new WebSocket(url);
      wsRef.current = ws;

      ws.onopen = () => {
        if (!alive) return;
        setWsStatus("live");
        sendWs({
          type: "media_state",
          has_video: !!videoTrackRef.current,
          has_audio: !!audioTrackRef.current,
        });
      };

      ws.onclose = (ev) => {
        if (!alive) return;
        clearTimeout(retryTimer);
        clearPendingAssists();
        minStateSeqRef.current = null;
        pendingClaimGraceRef.current = 0;
        libCacheRef.current = {
          ...libCacheRef.current,
          mutationSeq: (libCacheRef.current.mutationSeq ?? 0) + 1,
          pendingRequests: [],
        };
        for (const seatIdx of getSourceTracker().resetAll()) {
          cancelSeatScans(seatIdx);
        }
        setScanning(false);
        clearTransientScanPreview();
        remoteStreamsRef.current = {};
        setRemoteStreams({});
        const terminalErr = terminalWsCloseError(ev.code, ev.reason);
        if (terminalErr) {
          alive = false;
          pendingLeaveSeatRef.current = false;
          stopAllLocalMedia();
          rtc.close();
          clearPrivateSeatState();
          roomRef.current = null;
          setRoom(null);
          setRoomInfo(null);
          setLoadError(terminalErr);
          return;
        }
        failedAttempts += 1;
        if (failedAttempts >= MAX_ROOM_RECONNECT_ATTEMPTS) {
          alive = false;
          stopAllLocalMedia();
          rtc.close();
          clearPrivateSeatState();
          roomRef.current = null;
          setRoom(null);
          setRoomInfo(null);
          setLoadError("Connection to this Tabletop room ended or expired. Try reconnecting or return to Tabletop.");
          return;
        }
        rtc.resetPeers();
        setWsStatus("reconnecting");
        retryTimer = setTimeout(connect, retryMs);
        retryMs = Math.min(8000, Math.round(retryMs * 1.6));
      };

      ws.onmessage = (ev) => {
        let msg: ServerWsMsg;
        try {
          msg = JSON.parse(String(ev.data)) as ServerWsMsg;
        } catch {
          return;
        }

        if (msg.type === "welcome") {
          failedAttempts = 0;
          retryMs = 1000;
          minStateSeqRef.current = typeof msg.min_state_seq === "number" ? msg.min_state_seq : null;
          pendingClaimGraceRef.current = 0;
          setMyPeerId(msg.peer_id);
          rtc.configure(msg.peer_id, Array.isArray(msg.ice_servers) ? msg.ice_servers : roomInfo.ice_servers);
          void rtc.setLocalTracks({ video: videoTrackRef.current, audio: audioTrackRef.current });
          const prevSeat = mySeatRef.current;
          mySeatRef.current = msg.seat;
          if (msg.seat !== null) {
            setMySeat(msg.seat);
            if (prevSeat !== null && msg.seat !== prevSeat) {
              clearPrivateSeatState({ keepSeatDialogs: true });
            }
            const nextSeatToken = msg.seat_token ?? latestSess?.seatToken ?? seatTokenRef.current;
            const nextCamToken = msg.cam_token ?? latestSess?.camToken ?? camTokenRef.current;
            seatTokenRef.current = nextSeatToken;
            camTokenRef.current = nextCamToken;
            if (msg.seat_token) setSeatToken(msg.seat_token);
            if (msg.cam_token) setCamToken(msg.cam_token);
            saveRoomSession(id, {
              key: shareKey,
              accountId: accountIdRef.current,
              seat: msg.seat,
              seatToken: nextSeatToken || undefined,
              camToken: nextCamToken || undefined,
            });
            if (pendingLeaveSeatRef.current) {
              sendWs({ type: "leave_seat" });
            }
          } else {
            pendingLeaveSeatRef.current = false;
            seatTokenRef.current = "";
            camTokenRef.current = "";
            setMySeat(null);
            setSeatToken("");
            setCamToken("");
            stopAllLocalMedia();
            clearPrivateSeatState();
            saveRoomSession(id, {
              key: shareKey,
              accountId: accountIdRef.current,
            });
          }
        } else if (msg.type === "credentials") {
          const prevSeat = mySeatRef.current;
          if (msg.seat === null || msg.seat !== prevSeat) {
            pendingLeaveSeatRef.current = false;
          }
          minStateSeqRef.current = typeof msg.min_state_seq === "number" ? msg.min_state_seq : null;
          pendingClaimGraceRef.current = msg.seat !== null && msg.min_state_seq === undefined ? 1 : 0;
          mySeatRef.current = msg.seat;
          setMySeat(msg.seat);
          const nextSeatToken = msg.seat !== null ? (msg.seat_token ?? "") : "";
          const nextCamToken = msg.seat !== null ? (msg.cam_token ?? "") : "";
          seatTokenRef.current = nextSeatToken;
          camTokenRef.current = nextCamToken;
          setSeatToken(nextSeatToken);
          setCamToken(nextCamToken);
          if (msg.seat === null) {
            stopAllLocalMedia();
          }
          if (msg.seat === null || msg.seat !== prevSeat) {
            clearPrivateSeatState({ keepSeatDialogs: msg.seat !== null });
          }
          saveRoomSession(id, {
            key: shareKey,
            accountId: accountIdRef.current,
            seat: msg.seat ?? undefined,
            seatToken: nextSeatToken || undefined,
            camToken: nextCamToken || undefined,
          });
        } else if (msg.type === "state") {
          if (typeof msg.state_seq === "number" && minStateSeqRef.current !== null && msg.state_seq < minStateSeqRef.current) {
            return;
          }
          roomRef.current = msg.room;
          setRoom(msg.room);
          const ownSeatIdx = mySeatRef.current;
          const ownSeat = ownSeatIdx !== null ? msg.room.seats[ownSeatIdx] : undefined;
          const isConfirmedSeatOwner =
            !!ownSeat &&
            ownSeat.claimed &&
            (ownSeat.hand !== undefined || ownSeat.library_epoch !== undefined || ownSeat.library_rev !== undefined);
          if (isConfirmedSeatOwner) {
            pendingClaimGraceRef.current = 0;
          }
          if (ownSeatIdx !== null && !isConfirmedSeatOwner) {
            if (msg.state_seq === undefined && pendingClaimGraceRef.current > 0) {
              pendingClaimGraceRef.current -= 1;
              setZoneDialog((z) => (z?.zone === "library" ? null : z));
              setInspection((prev) => (prev?.isPrivate ? null : prev));
            } else {
              pendingLeaveSeatRef.current = false;
              mySeatRef.current = null;
              seatTokenRef.current = "";
              camTokenRef.current = "";
              setMySeat(null);
              setSeatToken("");
              setCamToken("");
              stopAllLocalMedia();
              clearPrivateSeatState();
              saveRoomSession(id, {
                key: shareKey,
                accountId: accountIdRef.current,
              });
            }
          } else {
            const reconciled = reconcileLibraryCacheWithState(libCacheRef.current, isConfirmedSeatOwner ? ownSeat : undefined);
            if (reconciled.cache !== libCacheRef.current || reconciled.refreshSearch) {
              commitLibCache(reconciled.cache, reconciled.refreshSearch);
            }
            if (!isConfirmedSeatOwner || !ownSeat.has_deck || ownSeat.library_epoch === undefined || ownSeat.library_rev === undefined) {
              setZoneDialog((z) => (z?.zone === "library" ? null : z));
              if (!isConfirmedSeatOwner) {
                setInspection((prev) => (prev?.isPrivate ? null : prev));
              }
            }
          }
          for (const seatIdx of getSourceTracker().observeSeats(msg.room.seats)) {
            cancelSeatScans(seatIdx);
          }
          for (const [reqId, pending] of [...pendingAssistRef.current.entries()]) {
            if (!isAssistStillValid(pending)) {
              clearTimeout(pending.timer);
              pendingAssistRef.current.delete(reqId);
              if (selectionSeqRef.current === pending.selSeq) {
                selectionSeqRef.current += 1;
                setScanning(false);
                clearTransientScanPreview();
              }
            }
          }
          const peersToConnect = msg.room.peers
            .filter((p) => p.has_video || p.has_audio || p.kind === "camera" || !!videoTrackRef.current || !!audioTrackRef.current)
            .map((p) => p.peer_id);
          rtc.syncPeers(peersToConnect);
        } else if (msg.type === "rtc_sdp") {
          void rtc.handleSdp(msg.from, msg.description);
        } else if (msg.type === "rtc_ice") {
          void rtc.handleIce(msg.from, msg.candidate);
        } else if (msg.type === "mat_ping") {
          const pingId = `${msg.from}-${Date.now()}`;
          setPings((prev) => ({ ...prev, [msg.seat]: { id: pingId, x: msg.x, y: msg.y, name: msg.name } }));
          setTimeout(() => {
            setPings((prev) => {
              if (prev[msg.seat]?.id !== pingId) return prev;
              const copy = { ...prev };
              delete copy[msg.seat];
              return copy;
            });
          }, 1800);
        } else if (msg.type === "assist_scan_result") {
          const pending = pendingAssistRef.current.get(msg.req_id);
          if (!pending) {
            return;
          }
          clearTimeout(pending.timer);
          pendingAssistRef.current.delete(msg.req_id);
          if (!isAssistStillValid(pending, msg.from)) {
            if (selectionSeqRef.current === pending.selSeq) {
              selectionSeqRef.current += 1;
              setScanning(false);
              clearTransientScanPreview();
            }
            return;
          }
          if (msg.result.candidates.length > 0) {
            activeScanRef.current = {
              selSeq: pending.selSeq,
              seat: pending.seat,
              sourceEpoch: pending.epoch,
            };
            void resolveCandidates(pending.seat, msg.result.candidates, msg.result.quad ?? null, undefined, {
              selSeq: pending.selSeq,
              source: { peerId: pending.videoPeerId, videoSeq: pending.videoSeq, rotated: pending.rotated },
              checkValid: () => isAssistStillValid(pending, msg.from),
            })
              .catch((e) => {
                if (isAssistStillValid(pending, msg.from)) {
                  const errText = errorMessage(e);
                  setNotice(errText);
                  setInspection({ card: null, fromSeat: pending.seat, previewText: errText });
                }
              })
              .finally(() => {
                if (activeScanRef.current?.selSeq === pending.selSeq) {
                  activeScanRef.current = null;
                }
                if (mountedRef.current && selectionSeqRef.current === pending.selSeq) {
                  setScanning(false);
                  clearTransientScanPreview();
                }
              });
          } else {
            setScanning(false);
            if (msg.result.error) {
              setNotice(msg.result.error);
              setInspection({ card: null, fromSeat: pending.seat, previewText: msg.result.error });
            } else {
              setInspection({
                card: null,
                fromSeat: pending.seat,
                previewText: "No clear card border found there — click directly over the artwork or type a card name above.",
              });
            }
          }
        } else if (msg.type === "assist_scan") {
          const vid = localVideoElRef.current;
          if (!vid || vid.videoWidth <= 0) return;
          const rotated = !!roomRef.current?.seats[msg.target_seat]?.camera_rotated;
          void loader
            .ensureLoaded()
            .then((rec) =>
              identifyVideoClick(rec, vid, { videoWidth: vid.videoWidth, videoHeight: vid.videoHeight }, msg.norm_x, msg.norm_y, { rotated }),
            )
            .then((res) => sendWs({ type: "assist_scan_result", to: msg.from, req_id: msg.req_id, result: res }))
            .catch(() => {});
        } else if (msg.type === "peek_result") {
          const next = receiveLibraryResult(
            libCacheRef.current,
            "peek",
            mySeatRef.current,
            msg.cards,
            msg.library_epoch,
            msg.library_rev,
            msg.req_id,
          );
          if (next !== libCacheRef.current) {
            commitLibCache(next, null);
          }
        } else if (msg.type === "library_search_result") {
          const next = receiveLibraryResult(
            libCacheRef.current,
            "search",
            mySeatRef.current,
            msg.cards,
            msg.library_epoch,
            msg.library_rev,
            msg.req_id,
          );
          if (next !== libCacheRef.current) {
            commitLibCache(next, null);
          }
        } else if (msg.type === "notice") {
          setNotice(msg.error);
        }
      };
    };

    connect();

    return () => {
      alive = false;
      clearTimeout(retryTimer);
      clearPendingAssists();
      wsRef.current?.close();
      rtc.close();
      loader.dispose();
    };
  }, [id, roomInfo, loadError, shareKey, reconnectNonce, loader, resolveCandidates, sendWs, clearPendingAssists, clearPrivateSeatState, clearTransientScanPreview, cancelSeatScans, bumpSeatSourceEpoch, isAssistStillValid, commitLibCache, invalidateLibraryView, stopAllLocalMedia]); // eslint-disable-line react-hooks/exhaustive-deps

  // Stop local webcam / mic tracks cleanly and invalidate pending capture prompts on unmount.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      videoGenRef.current += 1;
      audioGenRef.current += 1;
      selectionSeqRef.current += 1;
      searchSeqRef.current += 1;
      clearPendingAssists();
      videoTrackRef.current?.stop();
      audioTrackRef.current?.stop();
    };
  }, [clearPendingAssists]);

  const toggleWebcam = useCallback(async () => {
    setNotice("");
    if (videoTrackRef.current) {
      videoGenRef.current += 1;
      if (mySeatRef.current !== null) bumpSeatSourceEpoch(mySeatRef.current);
      videoTrackRef.current.stop();
      videoTrackRef.current = null;
      setLocalCamOn(false);
      await syncLocalMedia({ videoChanged: true });
      return;
    }
    const gen = ++videoGenRef.current;
    try {
      const s = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });
      if (
        !mountedRef.current ||
        videoGenRef.current !== gen ||
        mySeatRef.current === null ||
        wsRef.current?.readyState !== WebSocket.OPEN
      ) {
        s.getTracks().forEach((t) => t.stop());
        return;
      }
      bumpSeatSourceEpoch(mySeatRef.current);
      videoTrackRef.current = s.getVideoTracks()[0] ?? null;
      setLocalCamOn(!!videoTrackRef.current);
      await syncLocalMedia({ videoChanged: true });
    } catch (e) {
      if (mountedRef.current && videoGenRef.current === gen && mySeatRef.current !== null) {
        setNotice(captureErrorText(e, "camera"));
      }
    }
  }, [bumpSeatSourceEpoch, syncLocalMedia]);

  const toggleMic = useCallback(async () => {
    if (!tabletopMicSupported()) return;
    setNotice("");
    if (audioTrackRef.current) {
      audioGenRef.current += 1;
      audioTrackRef.current.stop();
      audioTrackRef.current = null;
      setLocalMicOn(false);
      await syncLocalMedia({ videoChanged: false });
      return;
    }
    const gen = ++audioGenRef.current;
    try {
      const s = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      if (
        !mountedRef.current ||
        audioGenRef.current !== gen ||
        mySeatRef.current === null ||
        wsRef.current?.readyState !== WebSocket.OPEN
      ) {
        s.getTracks().forEach((t) => t.stop());
        return;
      }
      audioTrackRef.current = s.getAudioTracks()[0] ?? null;
      setLocalMicOn(!!audioTrackRef.current);
      await syncLocalMedia({ videoChanged: false });
    } catch (e) {
      if (mountedRef.current && audioGenRef.current === gen && mySeatRef.current !== null) {
        setNotice(captureErrorText(e, "microphone"));
      }
    }
  }, [syncLocalMedia]);

  const handleVideoClick = useCallback(
    async (seatIdx: number, videoEl: HTMLVideoElement, pt: NormalizedVideoPoint) => {
      const selSeq = ++selectionSeqRef.current;
      searchSeqRef.current += 1;
      setSearching(false);
      clearPendingAssists();

      const clickedSnap = getSourceTracker().capture(roomRef.current?.seats[seatIdx]);
      if (!clickedSnap) {
        return;
      }
      const clickedVideoPeer = clickedSnap.videoPeerId;
      const rotated = clickedSnap.rotated;
      activeScanRef.current = { selSeq, seat: seatIdx, sourceEpoch: clickedSnap.epoch };

      const isClickSourceStillValid = () => {
        if (!mountedRef.current || selectionSeqRef.current !== selSeq) return false;
        return getSourceTracker().isValid(clickedSnap, roomRef.current?.seats[seatIdx]);
      };

      setReaderOpen(true);
      sendWs({ type: "ping_mat", target_seat: seatIdx, x: pt.dispX, y: pt.dispY });

      if (seatIdx === mySeatRef.current) {
        localVideoElRef.current = videoEl;
      }

      if (!videoEl.videoWidth || !videoEl.videoHeight) {
        setScanning(false);
        setInspection({ card: null, fromSeat: seatIdx, previewText: "Video is still warming up — try clicking again." });
        return;
      }

      setScanning(true);
      setInspection((prev) => ({
        card: prev?.card ?? null,
        rulings: prev?.rulings,
        fromSeat: prev?.card ? prev.fromSeat : seatIdx,
        isPrivate: prev?.isPrivate,
        quad: null,
        source: null,
        previewText: SCANNING_PREVIEW_TEXT,
      }));
      let awaitingAssist = false;
      try {
        const rec = await loader.ensureLoaded((ls) => {
          if (mountedRef.current && selectionSeqRef.current === selSeq) {
            setScanStatus(formatLoadState(ls));
          }
        });
        if (mountedRef.current) {
          setScanStatus("Scanner ready");
        }
        if (!isClickSourceStillValid()) return;
        const out = await identifyVideoClick(
          rec,
          videoEl,
          { videoWidth: videoEl.videoWidth, videoHeight: videoEl.videoHeight },
          pt.dispX,
          pt.dispY,
          { rotated },
        );
        if (!isClickSourceStillValid()) return;

        if (out.candidates.length > 0) {
          await resolveCandidates(seatIdx, out.candidates, out.quad ?? null, undefined, {
            selSeq,
            source: { peerId: clickedSnap.videoPeerId, videoSeq: clickedSnap.videoSeq, rotated },
            checkValid: isClickSourceStillValid,
          });
          return;
        }

        if (clickedVideoPeer !== myPeerId) {
          const reqId = `req-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
          if (pendingAssistRef.current.size >= 16) {
            const oldestKey = pendingAssistRef.current.keys().next().value;
            if (oldestKey) {
              const old = pendingAssistRef.current.get(oldestKey);
              if (old) clearTimeout(old.timer);
              pendingAssistRef.current.delete(oldestKey);
            }
          }
          const timer = setTimeout(() => {
            if (!pendingAssistRef.current.delete(reqId)) return;
            if (mountedRef.current && selectionSeqRef.current === selSeq) {
              setScanning(false);
              setInspection({
                card: null,
                fromSeat: seatIdx,
                previewText: "No clear card border found there — click directly over the artwork or type a card name above.",
              });
            }
          }, 8000);
          pendingAssistRef.current.set(reqId, {
            seat: seatIdx,
            videoPeerId: clickedVideoPeer,
            videoSeq: clickedSnap.videoSeq,
            rotated,
            epoch: clickedSnap.epoch,
            sig: clickedSnap.sig,
            selSeq,
            timer,
          });
          if (sendWs({ type: "assist_scan", target_seat: seatIdx, req_id: reqId, norm_x: pt.dispX, norm_y: pt.dispY })) {
            awaitingAssist = true;
            return;
          }
          clearTimeout(timer);
          pendingAssistRef.current.delete(reqId);
        }
        setInspection({
          card: null,
          fromSeat: seatIdx,
          previewText: "No clear card border found there — click directly over the artwork or type a card name above.",
        });
      } catch (e) {
        if (!isClickSourceStillValid()) return;
        setScanStatus("");
        setInspection({ card: null, fromSeat: seatIdx, previewText: errorMessage(e) });
      } finally {
        if (activeScanRef.current?.selSeq === selSeq) {
          activeScanRef.current = null;
        }
        if (!awaitingAssist && mountedRef.current && selectionSeqRef.current === selSeq) {
          setScanning(false);
          clearTransientScanPreview();
        }
      }
    },
    [clearPendingAssists, clearTransientScanPreview, loader, myPeerId, resolveCandidates, sendWs],
  );

  async function runTextSearch() {
    const q = searchQuery.trim();
    if (!q) return;
    const searchSeq = ++searchSeqRef.current;
    const selSeq = ++selectionSeqRef.current;
    clearPendingAssists();
    setScanning(false);
    clearTransientScanPreview();
    const targetSeat = inspection?.fromSeat ?? mySeat;
    setSearching(true);
    try {
      const ownSeatToken =
        targetSeat !== null && mySeatRef.current === targetSeat && seatTokenRef.current
          ? seatTokenRef.current
          : undefined;
      const res = await api<ResolveScanRes>(`/api/tabletop/${encodeURIComponent(id)}/resolve-scan`, {
        method: "POST",
        json: {
          key: shareKey,
          seat: targetSeat,
          ...(ownSeatToken ? { seat_token: ownSeatToken } : {}),
          query: q,
        },
      });
      if (!mountedRef.current || searchSeqRef.current !== searchSeq || selectionSeqRef.current !== selSeq) return;
      setSearchResults(res.matches);
      if (res.best) {
        setInspection({
          card: res.best.card,
          rulings: res.best.rulings,
          candidates: res.matches,
          fromSeat: targetSeat,
          isPrivate: !!ownSeatToken,
        });
      }
    } catch (e) {
      if (mountedRef.current && searchSeqRef.current === searchSeq && selectionSeqRef.current === selSeq) {
        setNotice(errorMessage(e));
      }
    } finally {
      if (mountedRef.current && searchSeqRef.current === searchSeq) {
        setSearching(false);
      }
    }
  }

  async function loadDeckForSeat(source: {
    deck_id?: string;
    precon_id?: string;
    raw_list?: string;
    mode: SeatMode;
  }): Promise<LoadDeckRes | void> {
    if (mySeat === null) return;
    const res = await api<LoadDeckRes>(`/api/tabletop/${encodeURIComponent(id)}/deck`, {
      method: "POST",
      json: {
        key: shareKey,
        seat: mySeat,
        seat_token: seatToken,
        ...source,
      },
    });
    invalidateLibraryView({ type: "reset" });
    const text = formatDeckLoadNotice(res.deck_name, res.unknown);
    setNotice(text);
    if (!res.unknown?.length) setLoadedNotice(text);
    return res;
  }

  if (loadError) {
    return (
      <main className="page">
        <ErrorText error={loadError} />
        <ActionBar>
          <Button
            variant="primary"
            onClick={() => {
              minStateSeqRef.current = null;
              pendingClaimGraceRef.current = 0;
              clearPrivateSeatState();
              roomRef.current = null;
              setRoom(null);
              setRoomInfo(null);
              setLoadError("");
              setWsStatus("connecting");
              setReconnectNonce((n) => n + 1);
            }}
          >
            Try reconnecting
          </Button>
          <ButtonLink to="/play/tabletop">Back to Tabletop</ButtonLink>
          <ButtonLink to={`/signin?next=${encodeURIComponent(`/play/tabletop/${id}${hash}`)}`}>Sign in</ButtonLink>
        </ActionBar>
      </main>
    );
  }

  if (!roomInfo || !room) {
    return (
      <main className="page">
        <Loading>Connecting to table…</Loading>
      </main>
    );
  }

  const origin = publicOrigin();
  const inviteUrl = roomInviteUrl(origin, id, shareKey);
  const mySeatView = mySeat !== null ? room.seats[mySeat] ?? null : null;
  const watching = room.peers.filter((p) => p.kind === "player" && p.seat === null).length;
  const phoneCamUrl = mySeat !== null && camToken ? phoneCameraUrl(origin, id, mySeat, camToken, shareKey) : "";

  const activeSeatObj = zoneDialog ? room.seats[zoneDialog.seat] : null;
  const zoneDialogCards: CardInstance[] =
    zoneDialog && activeSeatObj
      ? zoneDialog.zone === "graveyard"
        ? activeSeatObj.graveyard
        : zoneDialog.zone === "exile"
          ? activeSeatObj.exile
          : libraryQuery.trim()
            ? libraryCards
            : peekCards
      : [];

  return (
    <div className="tt-room">
      <header className="tt-topbar">
        <div className="tt-title-group">
          <ButtonLink size="small" to="/play/tabletop">Lobby</ButtonLink>
          <strong>Tabletop</strong>
          <StatusPill tone={wsStatus === "live" ? "good" : "warn"}>
            Turn {room.turn}, {room.format}
          </StatusPill>
          {wsStatus === "reconnecting" && <StatusPill tone="warn">Reconnecting…</StatusPill>}
          {watching > 0 && <StatusPill tone="neutral">Watching: {watching}</StatusPill>}
          {mySeatView && (
            <Button size="small" onClick={() => sendWs({ type: "pass_turn" })}>Pass turn</Button>
          )}
          <Button size="small" onClick={() => sendWs({ type: "roll_die", sides: 20 })}>Roll d20</Button>
        </div>

        <div className="tt-row">
          {mySeat === null && (
            <Button
              size="small"
              variant="primary"
              onClick={() => {
                pendingLeaveSeatRef.current = false;
                sendWs({ type: "claim_seat", seat: null });
              }}
            >
              Join table
            </Button>
          )}
          {mySeat !== null && tabletopMicSupported() && (
            <Button size="small" variant={localMicOn ? "primary" : "secondary"} onClick={() => void toggleMic()}>
              {localMicOn ? "Mic on" : "Mic"}
            </Button>
          )}
          <Button size="small" variant="primary" onClick={() => setInviteOpen(true)}>Invite / QR</Button>
          {mySeatView && (
            <Button size="small" onClick={() => setSettingsOpen(true)}>Setup</Button>
          )}
          <Button size="small" onClick={() => setReaderOpen((v) => !v)}>
            {readerOpen ? "Hide reader" : "Card reader"}
          </Button>
        </div>
      </header>

      {notice && (
        <div className="tt-room-notice">
          {notice === loadedNotice ? <p className="small" role="status">{notice}</p> : <ErrorText error={notice} />}
        </div>
      )}

      <div className={`tt-stage ${readerOpen ? "" : "is-collapsed"}`}>
        <div className="tt-main-col">
          <div className="tt-board" data-seats={room.seats.length}>
            {room.seats.map((seat) => {
              const isMine = mySeat === seat.seat;
              const videoPeer = seat.video_peer_id;
              const audioPeer = seat.audio_peer_id;
              const seatVidStream =
                videoPeer === myPeerId
                  ? localVideoStream ?? undefined
                  : videoPeer
                    ? remoteStreams[videoPeer]
                    : undefined;
              const seatAudStream = audioPeer ? remoteStreams[audioPeer] : undefined;
              const hasAudio = room.peers.some((p) => p.peer_id === audioPeer && p.has_audio);
              const latestSeatQuad = room.spotlight.find((sp) => sp.target_seat === seat.seat && sp.quad);
              const latestQuad =
                latestSeatQuad && spotlightMatchesSeat(latestSeatQuad, seat) ? (latestSeatQuad.quad ?? null) : null;

              return (
                <SeatTile
                  key={seat.seat}
                  seat={seat}
                  allSeats={room.seats}
                  isCommander={room.format === "commander"}
                  isMine={isMine}
                  isActive={room.active_seat === seat.seat}
                  canClaim={mySeat === null}
                  canEdit={mySeat !== null}
                  hasAudio={hasAudio}
                  audioStream={seatAudStream}
                  videoStream={seatVidStream}
                  isMuted={!!mutedSeats[seat.seat]}
                  spotlightQuad={latestQuad}
                  ping={pings[seat.seat]}
                  onToggleMute={() => setMutedSeats((prev) => ({ ...prev, [seat.seat]: !prev[seat.seat] }))}
                  onClaim={() => {
                    pendingLeaveSeatRef.current = false;
                    sendWs({ type: "claim_seat", seat: seat.seat });
                  }}
                  onLifeDelta={(delta) => sendWs({ type: "life_delta", target_seat: seat.seat, delta })}
                  onCounterDelta={(kind, delta) => sendWs({ type: "counter_delta", target_seat: seat.seat, kind, delta })}
                  onCommanderDamage={(fromSeat, delta, commander) =>
                    sendWs({
                      type: "commander_damage",
                      target_seat: seat.seat,
                      from_seat: fromSeat,
                      commander,
                      delta,
                    })
                  }
                  onVideoClick={(s, vid, pt) => void handleVideoClick(s, vid, pt)}
                  onOpenPhoneQr={() => setPhoneQrOpen(true)}
                  onToggleWebcam={() => void toggleWebcam()}
                  webcamOn={localCamOn}
                  onToggleRotate={() => sendWs({ type: "set_camera_rotated", rotated: !seat.camera_rotated })}
                  onToggleMode={() =>
                    sendWs({ type: "set_mode", mode: seat.mode === "digital" ? "video" : "digital" })
                  }
                  onVideoElement={isMine ? handleOwnVideoElement : undefined}
                  onOpenDeckPicker={() => setDeckOpen(true)}
                  onRemoveMarker={(mid) => sendWs({ type: "marker_remove", id: mid })}
                  onSelectCard={(card, opts) => inspectManualCard({ card, fromSeat: seat.seat, isPrivate: opts?.isPrivate })}
                  onTapCard={(instanceId, tapped) => sendWs({ type: "tap_card", instance_id: instanceId, tapped })}
                  onCardCounter={(instanceId, delta) => sendWs({ type: "card_counter", instance_id: instanceId, delta })}
                  onMoveCard={(instanceId, from, to, toBottom = false) => {
                    if (sendWs({ type: "move_card", instance_id: instanceId, from, to, to_bottom: toBottom })) {
                      invalidateLibraryView({ type: "move_card", instanceId, from, to, toBottom });
                    }
                  }}
                  onFlipCard={(bf: BattlefieldCardView, field: "face_down" | "transformed") =>
                    sendWs({
                      type: "flip_card",
                      instance_id: bf.id,
                      [field]: field === "face_down" ? !bf.face_down : !bf.transformed,
                    })
                  }
                  onDraw={(count) => {
                    if (sendWs({ type: "draw", count })) {
                      invalidateLibraryView({ type: "draw" });
                    }
                  }}
                  onUntapAll={() => sendWs({ type: "untap_all" })}
                  onOpenZone={(zone) => {
                    if (zone === "library") {
                      commitLibCache(
                        {
                          ...emptyLibraryCache(),
                          serverTag: libCacheRef.current.serverTag ?? null,
                          mutationSeq: (libCacheRef.current.mutationSeq ?? 0) + 1,
                          nextReqId: libCacheRef.current.nextReqId ?? 1,
                          pendingRequests: libCacheRef.current.pendingRequests ?? [],
                        },
                        null,
                      );
                    }
                    setZoneDialog({ seat: seat.seat, zone });
                  }}
                  onOpenTokenDialog={() => setTokenOpen(true)}
                />
              );
            })}
          </div>

          {mySeatView?.hand && (mySeatView.mode === "digital" || mySeatView.hand.length > 0) && (
            <section className="tt-hand-dock" aria-label="Your hand">
              <div className="tt-between">
                <strong>Hand ({mySeatView.hand.length})</strong>
                <div className="tt-row">
                  <Button
                    size="small"
                    onClick={() => {
                      if (sendWs({ type: "draw", count: 1 })) {
                        invalidateLibraryView({ type: "draw" });
                      }
                    }}
                  >
                    Draw
                  </Button>
                  <Button
                    size="small"
                    onClick={() => {
                      if (sendWs({ type: "mulligan" })) {
                        invalidateLibraryView({ type: "mulligan" });
                      }
                    }}
                  >
                    Mulligan
                  </Button>
                  <Button
                    size="small"
                    onClick={() => {
                      if (sendWs({ type: "shuffle" })) {
                        invalidateLibraryView({ type: "shuffle" });
                      }
                    }}
                  >
                    Shuffle
                  </Button>
                  <Button
                    size="small"
                    onClick={() => sendWs({ type: "set_top_revealed", revealed: !mySeatView.top_revealed })}
                  >
                    {mySeatView.top_revealed ? "Hide top card" : "Reveal top"}
                  </Button>
                </div>
              </div>
              <div className="tt-hand-cards">
                {mySeatView.hand.map((inst) => (
                  <div key={inst.id} className="tt-hand-card">
                    <Button
                      className="tt-bf-card-btn"
                      onClick={() => inspectManualCard({ card: inst.card, fromSeat: mySeatView.seat, isPrivate: true })}
                    >
                      <CardImage
                        src={inst.card.image_small ?? inst.card.image_normal}
                        name={inst.card.name}
                        className="tt-bf-img"
                      />
                    </Button>
                    <div className="tt-bf-badges">
                      <Button
                        size="small"
                        onClick={() => sendWs({ type: "move_card", instance_id: inst.id, from: "hand", to: "battlefield" })}
                      >
                        Play
                      </Button>
                      <Button
                        size="small"
                        aria-label={`Play ${inst.card.name} face down`}
                        onClick={() =>
                          sendWs({
                            type: "move_card",
                            instance_id: inst.id,
                            from: "hand",
                            to: "battlefield",
                            face_down: true,
                          })
                        }
                      >
                        Face down
                      </Button>
                      <Button
                        size="small"
                        onClick={() => sendWs({ type: "move_card", instance_id: inst.id, from: "hand", to: "graveyard" })}
                      >
                        GY
                      </Button>
                      <Button
                        size="small"
                        onClick={() => sendWs({ type: "move_card", instance_id: inst.id, from: "hand", to: "exile" })}
                      >
                        Exile
                      </Button>
                      <Button
                        size="small"
                        aria-label={`Put ${inst.card.name} on top of library`}
                        onClick={() => {
                          if (sendWs({ type: "move_card", instance_id: inst.id, from: "hand", to: "library", to_bottom: false })) {
                            invalidateLibraryView({ type: "move_card", instanceId: inst.id, from: "hand", to: "library", toBottom: false });
                          }
                        }}
                      >
                        Top
                      </Button>
                      <Button
                        size="small"
                        aria-label={`Put ${inst.card.name} on bottom of library`}
                        onClick={() => {
                          if (sendWs({ type: "move_card", instance_id: inst.id, from: "hand", to: "library", to_bottom: true })) {
                            invalidateLibraryView({ type: "move_card", instanceId: inst.id, from: "hand", to: "library", toBottom: true });
                          }
                        }}
                      >
                        Bottom
                      </Button>
                      {room.format === "commander" && mySeatView.commander_names.includes(inst.card.name) && (
                        <Button
                          size="small"
                          onClick={() => sendWs({ type: "move_card", instance_id: inst.id, from: "hand", to: "command" })}
                        >
                          Cmd
                        </Button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}
        </div>

        {readerOpen && (
          <CardReader
            inspection={inspection}
            spotlightHistory={room.spotlight}
            log={room.log}
            scanning={scanning}
            scanStatus={scanStatus}
            searchQuery={searchQuery}
            searchResults={searchResults}
            searching={searching}
            mySeat={mySeat}
            pinnedLabels={mySeatView?.markers}
            onSearchQueryChange={setSearchQuery}
            onSearchSubmit={() => void runTextSearch()}
            onPickCard={(resolved) =>
              inspectManualCard({
                card: resolved.card,
                rulings: resolved.rulings,
                fromSeat: inspection?.fromSeat ?? mySeat,
                quad: null,
                source: null,
              })
            }
            onPickCandidate={(resolved) =>
              inspectManualCard({
                card: resolved.card,
                rulings: resolved.rulings,
                candidates: inspection?.candidates,
                fromSeat: inspection?.fromSeat ?? mySeat,
                isPrivate: inspection?.isPrivate,
                quad: inspection?.quad ?? null,
                source: inspection?.source ?? null,
              })
            }
            onSpotlight={(card, targetSeat, quad, source) => {
              const seatObj = targetSeat !== null ? room.seats[targetSeat] : null;
              const keepQuad =
                !!quad &&
                !!source &&
                !!seatObj &&
                spotlightMatchesSeat(
                  {
                    target_seat: targetSeat,
                    quad,
                    source_peer_id: source.peerId,
                    source_video_seq: source.videoSeq,
                    source_rotated: source.rotated,
                  },
                  seatObj,
                );
              sendWs({
                type: "spotlight",
                oracle_id: card.oracle_id,
                target_seat: targetSeat,
                quad: keepQuad ? quad : null,
                ...(keepQuad && source
                  ? {
                      source_peer_id: source.peerId,
                      source_video_seq: source.videoSeq,
                      source_rotated: source.rotated,
                    }
                  : {}),
              });
            }}
            onPlaceMarker={(card) => {
              sendWs({ type: "marker_put", x: 0.5, y: 0.5, label: card.name, oracle_id: card.oracle_id });
            }}
          />
        )}
      </div>

      <InviteDialog
        open={inviteOpen}
        inviteUrl={inviteUrl}
        roomId={id}
        shareKey={shareKey}
        onClose={() => setInviteOpen(false)}
      />

      <PhoneCamDialog
        open={phoneQrOpen}
        camUrl={phoneCamUrl}
        seatName={mySeatView?.name ?? "Seat"}
        connected={!!mySeatView?.phone_camera_connected}
        rotated={!!mySeatView?.camera_rotated}
        onRotate={() => sendWs({ type: "set_camera_rotated", rotated: !mySeatView?.camera_rotated })}
        onRegenerate={() => sendWs({ type: "rotate_cam_token" })}
        onClose={() => setPhoneQrOpen(false)}
      />

      <LoadDeckDialog
        open={deckOpen}
        currentMode={mySeatView?.mode ?? "digital"}
        onLoad={loadDeckForSeat}
        onClose={() => setDeckOpen(false)}
      />

      <TokenDialog
        open={tokenOpen}
        onCreate={(name, pt) => sendWs({ type: "create_token", name, pt, x: 0.5, y: 0.5 })}
        onClose={() => setTokenOpen(false)}
      />

      {zoneDialog && activeSeatObj && (
        <ZoneDialog
          open
          title={`${activeSeatObj.name}: ${zoneDialog.zone}`}
          zone={zoneDialog.zone}
          isMine={zoneDialog.seat === mySeat}
          commanderNames={room.format === "commander" ? activeSeatObj.commander_names : undefined}
          cards={zoneDialogCards}
          librarySearchQuery={libraryQuery}
          onLibrarySearch={(q) => {
            const base: LibraryViewCache = { ...libCacheRef.current, query: q, searchMeta: null };
            const issued = issueLibraryRequest(base, "search", q);
            libCacheRef.current = sendWs({ type: "search_library", query: q, req_id: issued.reqId })
              ? issued.cache
              : base;
            setLibraryQuery(q);
          }}
          onPeekTop={(n) => {
            const cleared: LibraryViewCache = {
              ...libCacheRef.current,
              query: "",
              libraryCards: [],
              searchMeta: null,
            };
            const issued = issueLibraryRequest(cleared, "peek");
            libCacheRef.current = sendWs({ type: "peek_top", count: n, req_id: issued.reqId })
              ? issued.cache
              : cleared;
            setLibraryQuery("");
            setLibraryCards([]);
          }}
          onShuffle={() => {
            if (sendWs({ type: "shuffle" })) {
              invalidateLibraryView({ type: "shuffle" });
            }
          }}
          onMill={(count) => {
            if (sendWs({ type: "mill", count })) {
              invalidateLibraryView({ type: "draw" });
            }
          }}
          onSelectCard={(card: CardSnap) =>
            inspectManualCard({
              card,
              fromSeat: activeSeatObj.seat,
              isPrivate: zoneDialog.zone === "library",
            })
          }
          onMoveCard={(instanceId: number, from: ZoneName, to: ZoneName, toBottom = false, faceDown = false) => {
            if (
              sendWs({
                type: "move_card",
                instance_id: instanceId,
                from,
                to,
                to_bottom: toBottom,
                ...(faceDown ? { face_down: true } : {}),
              })
            ) {
              invalidateLibraryView({ type: "move_card", instanceId, from, to, toBottom });
            }
          }}
          onClose={() => setZoneDialog(null)}
        />
      )}

      {settingsOpen && (
        <SettingsDialog
          open
          room={room}
          mySeat={mySeatView}
          onAddSeat={() => sendWs({ type: "add_seat" })}
          onRenameSeat={(name) => sendWs({ type: "set_name", name })}
          onResetGame={async (life) => {
            const sure = await ask({
              title: "Reset the game for everyone?",
              body: "Life, counters, labels and every digital board start over.",
              confirm: "Reset game",
              danger: true,
            });
            if (sure && sendWs({ type: "reset_game", starting_life: life })) {
              invalidateLibraryView({ type: "reset" });
            }
          }}
          onLeaveSeat={() => {
            pendingLeaveSeatRef.current = true;
            stopAllLocalMedia();
            clearPrivateSeatState();
            sendWs({ type: "leave_seat" });
          }}
          onSaveFinishedGame={null}
          onClose={() => setSettingsOpen(false)}
        />
      )}
    </div>
  );
}
