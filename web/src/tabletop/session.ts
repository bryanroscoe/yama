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

export interface LibraryViewCache {
  peekCards: CardInstance[];
  libraryCards: CardInstance[];
  query: string;
}

export type LibraryMutationAction =
  | { type: "shuffle" | "draw" | "mulligan" | "reset" }
  | { type: "move_card"; instanceId: number; from: ZoneName; to: ZoneName; toBottom?: boolean };

/** Update or invalidate cached library peek/search cards when a library-mutating action occurs. */
export function applyLibraryMutationToCache(
  cache: LibraryViewCache,
  action: LibraryMutationAction,
): { cache: LibraryViewCache; refreshSearch: string | null } {
  if (action.type === "move_card") {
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
      return {
        cache: { peekCards, libraryCards: cache.libraryCards, query: cache.query },
        refreshSearch: null,
      };
    }
    const peekCards =
      action.from === "library"
        ? cache.peekCards.filter((c) => c.id !== action.instanceId)
        : action.to === "library"
          ? []
          : cache.peekCards;
    const libraryCards =
      action.from === "library"
        ? cache.libraryCards.filter((c) => c.id !== action.instanceId)
        : action.to === "library"
          ? []
          : cache.libraryCards;
    const refreshSearch =
      (action.from === "library" || action.to === "library") && cache.query.trim()
        ? cache.query
        : null;
    return {
      cache: { peekCards, libraryCards, query: cache.query },
      refreshSearch,
    };
  }
  const clearQuery = action.type === "reset" || action.type === "mulligan";
  const q = cache.query.trim();
  return {
    cache: {
      peekCards: [],
      libraryCards: [],
      query: clearQuery ? "" : cache.query,
    },
    refreshSearch: !clearQuery && (action.type === "shuffle" || action.type === "draw") && q ? cache.query : null,
  };
}
