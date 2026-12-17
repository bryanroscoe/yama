// URL hash, invite parsing, library cache updates, and per-tab credential persistence for Tabletop rooms.
import { API_BASE } from "../api";
import { isNative } from "../native";
import type { CardInstance, ZoneName } from "./types";

/** The sideloaded Android app declares CAMERA only and omits RECORD_AUDIO (docs/mobile.md). */
export function tabletopMicSupported(nativePlatform = isNative()): boolean {
  return !nativePlatform;
}

export interface RoomSession {
  key: string;
  accountId?: string | null;
  seat?: number;
  seatToken?: string;
  camToken?: string;
}

const STORAGE_PREFIX = "yama.tabletop.room.";

export function storageKeyFor(roomId: string): string {
  return `${STORAGE_PREFIX}${roomId}`;
}

export function loadRoomSession(roomId: string, currentAccountId?: string | null): RoomSession | null {
  try {
    const raw = sessionStorage.getItem(storageKeyFor(roomId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<RoomSession>;
    if (!parsed || typeof parsed.key !== "string") return null;
    const savedAccount = typeof parsed.accountId === "string" ? parsed.accountId : null;
    if (currentAccountId !== undefined && savedAccount !== (currentAccountId ?? null)) {
      sessionStorage.removeItem(storageKeyFor(roomId));
      return null;
    }
    return {
      key: parsed.key,
      accountId: savedAccount,
      seat: typeof parsed.seat === "number" ? parsed.seat : undefined,
      seatToken: typeof parsed.seatToken === "string" ? parsed.seatToken : undefined,
      camToken: typeof parsed.camToken === "string" ? parsed.camToken : undefined,
    };
  } catch {
    return null;
  }
}

export function saveRoomSession(roomId: string, session: RoomSession) {
  try {
    sessionStorage.setItem(storageKeyFor(roomId), JSON.stringify(session));
  } catch {
    // Private browsing or quota errors are non-fatal.
  }
}

/** Drop every per-room credential entry so private seat/cam tokens never survive an account switch. */
export function clearAllRoomSessions(
  storage: Pick<Storage, "length" | "key" | "removeItem"> | undefined =
    typeof sessionStorage === "undefined" ? undefined : sessionStorage,
) {
  if (!storage) return;
  try {
    const keys: string[] = [];
    for (let i = 0; i < storage.length; i += 1) {
      const k = storage.key(i);
      if (k?.startsWith(STORAGE_PREFIX)) keys.push(k);
    }
    for (const k of keys) {
      storage.removeItem(k);
    }
  } catch {
    // Storage access may fail in restricted contexts.
  }
}

/** Parse `#key=...&seat=...&cam=...&token=...` parameters safely. */
export function parseHashParams(hash: string): URLSearchParams {
  const clean = hash.startsWith("#") ? hash.slice(1) : hash;
  return new URLSearchParams(clean);
}

/** Build a shareable invite link (`/play/tabletop/:id#key=...`). */
export function roomInviteUrl(origin: string, roomId: string, shareKey: string): string {
  const hash = shareKey ? `#key=${encodeURIComponent(shareKey)}` : "";
  return `${origin.replace(/\/$/, "")}/play/tabletop/${encodeURIComponent(roomId)}${hash}`;
}

/** Build the QR link a phone scans to join a specific seat as its rear camera. */
export function phoneCameraUrl(
  origin: string,
  roomId: string,
  seat: number,
  camToken: string,
  shareKey: string,
): string {
  const params = new URLSearchParams();
  params.set("seat", String(seat));
  params.set("cam", camToken);
  if (shareKey) params.set("key", shareKey);
  return `${origin.replace(/\/$/, "")}/play/tabletop/${encodeURIComponent(roomId)}/cam#${params.toString()}`;
}

/** Accept either a full Tabletop URL, `/play/tabletop/id#key=k`, or `id:key` / `id key`. */
export function parseInviteInput(input: string): { roomId: string; key: string } | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  try {
    const asUrl = trimmed.startsWith("http")
      ? new URL(trimmed)
      : trimmed.startsWith("/")
        ? new URL(`https://yama.invalid${trimmed}`)
        : null;
    if (asUrl) {
      const m = /\/play\/tabletop\/([^/]+)/.exec(asUrl.pathname);
      if (m?.[1]) {
        const hashKey = parseHashParams(asUrl.hash).get("key") ?? "";
        const queryKey = asUrl.searchParams.get("key") ?? "";
        return { roomId: decodeURIComponent(m[1]), key: hashKey || queryKey };
      }
    }
  } catch {
    // Fall through to plain code parsing.
  }

  const hashSplit = /^([A-Za-z0-9_-]+)#(?:key=)?([A-Za-z0-9_-]*)$/.exec(trimmed);
  if (hashSplit?.[1]) {
    return { roomId: hashSplit[1], key: hashSplit[2] ?? "" };
  }

  const sepSplit = /^([A-Za-z0-9_-]+)[:\s]+([A-Za-z0-9_-]+)$/.exec(trimmed);
  if (sepSplit?.[1]) {
    return { roomId: sepSplit[1], key: sepSplit[2] ?? "" };
  }

  if (/^[A-Za-z0-9_-]{6,48}$/.test(trimmed)) {
    return { roomId: trimmed, key: "" };
  }
  return null;
}

/** Build WebSocket URL from configured API base (`API_BASE` on native) or current origin. */
export function tabletopWsUrl(
  roomId: string,
  params: Record<string, string | number | undefined | null>,
  baseOverride?: string,
): string {
  const effectiveBase = baseOverride ?? API_BASE;
  const base = new URL(effectiveBase || window.location.origin);
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && String(v) !== "") {
      qs.set(k, String(v));
    }
  }
  if (effectiveBase && params.role !== "camera") {
    try {
      const tok = localStorage.getItem("yama.token");
      if (tok && !qs.has("token")) {
        qs.set("token", tok);
      }
    } catch {
      // Ignore storage access errors.
    }
  }
  const proto = base.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${base.host}/api/tabletop/${encodeURIComponent(roomId)}/ws?${qs.toString()}`;
}

export function terminalWsCloseError(code: number, reason?: string): string | null {
  if (code >= 4000 && code < 4100) {
    return reason?.trim() === "room expired"
      ? "This Tabletop room expired due to inactivity."
      : "This Tabletop room has ended.";
  }
  return null;
}

export interface LibraryRevTag {
  seat: number;
  epoch: number;
  rev: number;
}

export interface LibraryViewCache {
  peekCards: CardInstance[];
  peekMeta?: LibraryRevTag | null;
  libraryCards: CardInstance[];
  searchMeta?: LibraryRevTag | null;
  query: string;
  serverTag?: LibraryRevTag | null;
  predictedRev?: number | null;
}

export function emptyLibraryCache(): LibraryViewCache {
  return {
    peekCards: [],
    peekMeta: null,
    libraryCards: [],
    searchMeta: null,
    query: "",
    serverTag: null,
    predictedRev: null,
  };
}

export type LibraryMutationAction =
  | { type: "shuffle" | "draw" | "mulligan" | "reset" }
  | { type: "move_card"; instanceId: number; from: ZoneName; to: ZoneName; toBottom?: boolean };

function isTagCompatible(
  meta: LibraryRevTag | null | undefined,
  seat: number,
  target: LibraryRevTag | null,
  predictedRev: number | null,
): boolean {
  if (!meta || meta.seat !== seat) return false;
  if (!target) return true;
  if (meta.epoch !== target.epoch) return false;
  if (meta.rev === target.rev) return true;
  if (predictedRev !== null && target.rev <= predictedRev && meta.rev === predictedRev) return true;
  return meta.rev > target.rev;
}

/** Update or invalidate cached library peek/search cards when a library-mutating action occurs. */
export function applyLibraryMutationToCache(
  cache: LibraryViewCache,
  action: LibraryMutationAction,
): { cache: LibraryViewCache; refreshSearch: string | null } {
  const serverTag = cache.serverTag ?? null;
  const peekMeta = cache.peekMeta ?? null;
  const searchMeta = cache.searchMeta ?? null;
  const predictedRev = cache.predictedRev ?? null;

  if (action.type === "move_card") {
    if (action.from !== "library" && action.to !== "library") {
      return { cache, refreshSearch: null };
    }

    const nextRev = serverTag ? (predictedRev ?? serverTag.rev) + 1 : null;
    if (action.from === "library" && action.to === "library") {
      let peekCards: CardInstance[];
      if (action.toBottom) {
        peekCards = cache.peekCards.filter((c) => c.id !== action.instanceId);
      } else {
        const moved = cache.peekCards.find((c) => c.id === action.instanceId);
        peekCards = moved
          ? [moved, ...cache.peekCards.filter((c) => c.id !== action.instanceId)]
          : [];
      }
      const nextPeekMeta =
        peekCards.length > 0 &&
        serverTag &&
        peekMeta?.seat === serverTag.seat &&
        peekMeta.epoch === serverTag.epoch &&
        nextRev !== null
          ? { seat: serverTag.seat, epoch: serverTag.epoch, rev: nextRev }
          : null;
      const nextSearchMeta =
        searchMeta &&
        serverTag &&
        searchMeta.seat === serverTag.seat &&
        searchMeta.epoch === serverTag.epoch &&
        nextRev !== null
          ? { seat: serverTag.seat, epoch: serverTag.epoch, rev: nextRev }
          : searchMeta;
      return {
        cache: {
          peekCards,
          peekMeta: nextPeekMeta,
          libraryCards: cache.libraryCards,
          searchMeta: nextSearchMeta,
          query: cache.query,
          serverTag,
          predictedRev: nextRev,
        },
        refreshSearch: null,
      };
    }

    if (action.from === "library") {
      const peekCards = cache.peekCards.filter((c) => c.id !== action.instanceId);
      const libraryCards = cache.libraryCards.filter((c) => c.id !== action.instanceId);
      const refreshSearch = cache.query.trim() ? cache.query : null;
      const nextPeekMeta =
        peekCards.length > 0 &&
        serverTag &&
        peekMeta?.seat === serverTag.seat &&
        peekMeta.epoch === serverTag.epoch &&
        nextRev !== null
          ? { seat: serverTag.seat, epoch: serverTag.epoch, rev: nextRev }
          : null;
      const nextSearchMeta =
        searchMeta &&
        serverTag &&
        searchMeta.seat === serverTag.seat &&
        searchMeta.epoch === serverTag.epoch &&
        nextRev !== null
          ? { seat: serverTag.seat, epoch: serverTag.epoch, rev: nextRev }
          : null;
      return {
        cache: {
          peekCards,
          peekMeta: nextPeekMeta,
          libraryCards,
          searchMeta: nextSearchMeta,
          query: cache.query,
          serverTag,
          predictedRev: nextRev,
        },
        refreshSearch,
      };
    }

    const refreshSearch = cache.query.trim() ? cache.query : null;
    return {
      cache: {
        peekCards: [],
        peekMeta: null,
        libraryCards: [],
        searchMeta: null,
        query: cache.query,
        serverTag,
        predictedRev: nextRev,
      },
      refreshSearch,
    };
  }

  const clearQuery = action.type === "reset" || action.type === "mulligan";
  const q = cache.query.trim();
  return {
    cache: {
      peekCards: [],
      peekMeta: null,
      libraryCards: [],
      searchMeta: null,
      query: clearQuery ? "" : cache.query,
      serverTag: action.type === "reset" ? null : serverTag,
      predictedRev: null,
    },
    refreshSearch: !clearQuery && (action.type === "shuffle" || action.type === "draw") && q ? cache.query : null,
  };
}

/** Merge a direct `peek_result` or `library_search_result` while validating the sibling cache independently. */
export function receiveLibraryResult(
  cache: LibraryViewCache,
  kind: "peek" | "search",
  seat: number | null,
  cards: CardInstance[],
  epoch?: number,
  rev?: number,
): LibraryViewCache {
  if (seat === null) return emptyLibraryCache();

  const serverTag = cache.serverTag ?? null;
  const predictedRev = cache.predictedRev ?? null;
  if (serverTag && serverTag.seat === seat) {
    if (epoch !== undefined && epoch < serverTag.epoch) return cache;
    const minRev =
      predictedRev !== null && (epoch === undefined || epoch === serverTag.epoch)
        ? Math.max(serverTag.rev, predictedRev)
        : serverTag.rev;
    if ((epoch === undefined || epoch === serverTag.epoch) && rev !== undefined && rev < minRev) {
      return cache;
    }
  }

  const tag: LibraryRevTag | null =
    epoch !== undefined && rev !== undefined
      ? { seat, epoch, rev }
      : serverTag?.seat === seat
        ? { seat, epoch: serverTag.epoch, rev: predictedRev ?? serverTag.rev }
        : null;

  let nextServerTag = serverTag;
  let nextPredictedRev = predictedRev;
  if (tag) {
    if (
      !serverTag ||
      serverTag.seat !== seat ||
      tag.epoch > serverTag.epoch ||
      (tag.epoch === serverTag.epoch && tag.rev > serverTag.rev)
    ) {
      nextServerTag = tag;
    }
    nextPredictedRev =
      predictedRev !== null && serverTag?.seat === seat && tag.epoch === serverTag.epoch && tag.rev < predictedRev
        ? predictedRev
        : null;
  }

  if (kind === "peek") {
    const keepSearch =
      cache.searchMeta != null && isTagCompatible(cache.searchMeta, seat, tag, nextPredictedRev);
    return {
      peekCards: cards,
      peekMeta: cards.length > 0 ? tag : null,
      libraryCards: keepSearch ? cache.libraryCards : [],
      searchMeta: keepSearch ? (cache.searchMeta ?? null) : null,
      query: cache.query,
      serverTag: nextServerTag,
      predictedRev: nextPredictedRev,
    };
  }

  const keepPeek =
    cache.peekCards.length > 0 && isTagCompatible(cache.peekMeta, seat, tag, nextPredictedRev);
  return {
    peekCards: keepPeek ? cache.peekCards : [],
    peekMeta: keepPeek ? (cache.peekMeta ?? null) : null,
    libraryCards: cards,
    searchMeta: tag,
    query: cache.query,
    serverTag: nextServerTag,
    predictedRev: nextPredictedRev,
  };
}

/** Reconcile independently tracked peek and search caches against an authoritative seat snapshot. */
export function reconcileLibraryCacheWithState(
  cache: LibraryViewCache,
  ownSeat: { seat: number; has_deck: boolean; library_epoch?: number; library_rev?: number } | null | undefined,
): { cache: LibraryViewCache; refreshSearch: string | null } {
  if (!ownSeat || !ownSeat.has_deck || ownSeat.library_epoch === undefined || ownSeat.library_rev === undefined) {
    if (
      cache.peekCards.length > 0 ||
      cache.libraryCards.length > 0 ||
      cache.query !== "" ||
      cache.serverTag != null ||
      cache.peekMeta != null ||
      cache.searchMeta != null ||
      cache.predictedRev != null
    ) {
      return { cache: emptyLibraryCache(), refreshSearch: null };
    }
    return { cache, refreshSearch: null };
  }

  const seat = ownSeat.seat;
  const nextEpoch = ownSeat.library_epoch;
  const nextRev = ownSeat.library_rev;
  const prevServer = cache.serverTag ?? null;
  const pred = cache.predictedRev ?? null;

  const seatChanged = prevServer !== null && prevServer.seat !== seat;
  const epochChanged = prevServer !== null && !seatChanged && prevServer.epoch !== nextEpoch;
  const withinPrediction =
    !seatChanged &&
    !epochChanged &&
    prevServer !== null &&
    pred !== null &&
    nextRev >= prevServer.rev &&
    nextRev <= pred;
  const nextPredictedRev = withinPrediction && pred !== null && nextRev < pred ? pred : null;

  const metaMatches = (meta: LibraryRevTag | null | undefined): boolean => {
    if (!meta || meta.seat !== seat || meta.epoch !== nextEpoch) return false;
    if (meta.rev === nextRev) return true;
    if (withinPrediction && pred !== null && meta.rev === pred) return true;
    return !seatChanged && !epochChanged && meta.rev > nextRev;
  };

  const keepPeek = cache.peekCards.length > 0 && metaMatches(cache.peekMeta);
  const nextPeekCards = keepPeek ? cache.peekCards : [];
  const nextPeekMeta = keepPeek ? (cache.peekMeta ?? null) : null;

  const hasSearchMeta = cache.searchMeta != null;
  const keepSearch = hasSearchMeta && metaMatches(cache.searchMeta);
  const nextLibraryCards = keepSearch ? cache.libraryCards : [];
  const nextSearchMeta = keepSearch ? (cache.searchMeta ?? null) : null;

  const shouldRefreshSearch =
    cache.query.trim().length > 0 &&
    ((hasSearchMeta && !keepSearch) || (!hasSearchMeta && (seatChanged || epochChanged)));

  const nextServerTag =
    prevServer && prevServer.seat === seat && prevServer.epoch === nextEpoch && prevServer.rev > nextRev
      ? prevServer
      : { seat, epoch: nextEpoch, rev: nextRev };

  const unchanged =
    nextPeekCards === cache.peekCards &&
    nextPeekMeta === (cache.peekMeta ?? null) &&
    nextLibraryCards === cache.libraryCards &&
    nextSearchMeta === (cache.searchMeta ?? null) &&
    nextServerTag.seat === prevServer?.seat &&
    nextServerTag.epoch === prevServer?.epoch &&
    nextServerTag.rev === prevServer?.rev &&
    nextPredictedRev === (cache.predictedRev ?? null) &&
    !shouldRefreshSearch;

  if (unchanged) {
    return { cache, refreshSearch: null };
  }

  return {
    cache: {
      peekCards: nextPeekCards,
      peekMeta: nextPeekMeta,
      libraryCards: nextLibraryCards,
      searchMeta: nextSearchMeta,
      query: cache.query,
      serverTag: nextServerTag,
      predictedRev: shouldRefreshSearch ? null : nextPredictedRev,
    },
    refreshSearch: shouldRefreshSearch ? cache.query : null,
  };
}
