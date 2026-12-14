// Drag-and-drop and tap-to-swap seat rearrangement on the life counter table.
//
// Panels rotate inside `.panel-inner`, while each `.panel` grid cell stays axis-aligned in screen
// space. Hit-testing reads `.panel[data-seat]` boxes in viewport coordinates so dragging works the
// same across 0°, 90°, 180°, and 270° panels on touch screens and desktop pointers alike.

import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { openLayers } from "../components/Dialog";

/** How long to hold a player's name chip before unlocking rearrange mode and picking up the seat. */
export const LONG_PRESS_MS = 450;

/** Pointer travel (px) that cancels a pending long-press or turns a press in rearrange mode into a drag. */
export const DRAG_THRESHOLD_PX = 10;

export interface Rect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface SeatRect extends Rect {
  seat: number;
}

export interface DragState {
  seat: number;
  x: number;
  y: number;
  hoverSeat: number | null;
}

/** True once the pointer has moved beyond `threshold` pixels from its starting point. */
export function exceededThreshold(startX: number, startY: number, x: number, y: number, threshold = DRAG_THRESHOLD_PX): boolean {
  return Math.hypot(x - startX, y - startY) > threshold;
}

/**
 * Which seat's panel contains screen-space point `(x, y)`. Returns null when the point lies over
 * `blocked` (the center hub button), outside every panel, or on `excludeSeat` (a seat cannot swap
 * with itself).
 */
export function hitTestSeat(rects: readonly SeatRect[], x: number, y: number, excludeSeat?: number, blocked?: Rect | null): number | null {
  if (blocked && x >= blocked.left && x <= blocked.right && y >= blocked.top && y <= blocked.bottom) {
    return null;
  }
  for (const r of rects) {
    if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
      return r.seat === excludeSeat ? null : r.seat;
    }
  }
  return null;
}

/** Measure the center hub button inside the table container, if visible, so drops on it never swap seats. */
export function readHubRect(container: ParentNode | null): Rect | null {
  const hub = container?.querySelector<HTMLElement>(".hub");
  if (!hub) return null;
  const r = hub.getBoundingClientRect();
  if (r.width === 0 && r.height === 0) return null;
  return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
}

/** Measure every rendered seat panel inside the table container in viewport coordinates. */
export function readSeatRects(container: ParentNode | null): SeatRect[] {
  if (!container) return [];
  const out: SeatRect[] = [];
  for (const el of container.querySelectorAll<HTMLElement>(".panel[data-seat]")) {
    const raw = el.dataset.seat;
    if (raw === undefined || raw === "") continue;
    const seat = Number(raw);
    if (!Number.isInteger(seat)) continue;
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) continue;
    out.push({ seat, left: r.left, right: r.right, top: r.top, bottom: r.bottom });
  }
  return out;
}

/**
 * Tap-to-swap state transition in rearrange mode: first tap selects a seat, tapping the same seat
 * cancels selection, tapping a second seat swaps the pair and clears selection.
 */
export function nextTapSelection(selected: number | null, seat: number): { selected: number | null; swap: [number, number] | null } {
  if (selected === null) return { selected: seat, swap: null };
  if (selected === seat) return { selected: null, swap: null };
  return { selected: null, swap: [selected, seat] };
}

/** Seat rearranging is host-only, whole-table only, for 2+ players, and exclusive with commander damage. */
export function canRearrangeSeats(opts: {
  following: boolean;
  personal: boolean;
  playerCount: number;
  attack: boolean;
  taking: boolean;
}): boolean {
  return !opts.following && !opts.personal && opts.playerCount > 1 && !opts.attack && !opts.taking;
}

type Gesture =
  | {
      kind: "longpress";
      seat: number;
      pointerId: number;
      startX: number;
      startY: number;
      x: number;
      y: number;
      timer: number;
    }
  | {
      kind: "panel";
      seat: number;
      pointerId: number;
      startX: number;
      startY: number;
      x: number;
      y: number;
      dragging: boolean;
      hoverSeat: number | null;
      captureEl: HTMLElement | null;
    };

export interface UseSeatRearrangeOptions {
  eligible: boolean;
  dialogOpen: boolean;
  /** True when the automatic lethal-loss dialog is showing (suppressed once rearrange mode is active). */
  lethalOpen?: boolean;
  tableRef: RefObject<HTMLElement | null>;
  nameOf: (seat: number) => string;
  onSwap: (a: number, b: number) => void;
}

export interface SeatRearrangeController {
  /** Whether the table is currently unlocked for rearranging seats. */
  active: boolean;
  /** The seat picked up for tap/keyboard swapping, if any. */
  selectedSeat: number | null;
  /** Live pointer-drag state once a drag is underway, or null. */
  drag: DragState | null;
  /** Screen-reader announcement for mode changes, selections, and swaps. */
  status: string;
  unlock: () => void;
  lock: (announce?: boolean) => void;
  /** Start long-press detection on a player's `.who` name chip. */
  onWhoPointerDown: (seat: number, e: ReactPointerEvent<HTMLElement>) => void;
  /** Returns true when a `.who` click should open PlayerSheet (false when unlocked or after a long-press). */
  shouldOpenPlayerSheet: () => boolean;
  /** Pointer and click handlers for a panel's rearrange overlay surface. */
  onPanelPointerDown: (seat: number, e: ReactPointerEvent<HTMLElement>) => void;
  onPanelPointerMove: (e: ReactPointerEvent<HTMLElement>) => void;
  onPanelPointerUp: (e: ReactPointerEvent<HTMLElement>) => void;
  onPanelPointerCancel: (e: ReactPointerEvent<HTMLElement>) => void;
  onPanelClick: (seat: number) => void;
  onPanelKeyDown: (e: ReactKeyboardEvent<HTMLElement>) => void;
}

/** Coordinates unlocked seat rearrangement, `.who` long-press pickup, pointer dragging, and tap/keyboard swaps. */
export function useSeatRearrange(options: UseSeatRearrangeOptions): SeatRearrangeController {
  const [unlocked, setUnlocked] = useState(false);
  const [selectedSeat, setSelectedSeat] = useState<number | null>(null);
  const [drag, setDrag] = useState<DragState | null>(null);
  const [status, setStatus] = useState("");

  const active = unlocked && options.eligible;
  const blockingDialog = options.dialogOpen || (!active && !!options.lethalOpen);

  const optsRef = useRef(options);
  optsRef.current = options;
  const blockingDialogRef = useRef(blockingDialog);
  blockingDialogRef.current = blockingDialog;
  const activeRef = useRef(active);
  activeRef.current = active;
  const selectedRef = useRef<number | null>(selectedSeat);
  selectedRef.current = selectedSeat;

  const gestureRef = useRef<Gesture | null>(null);
  const windowCleanupRef = useRef<(() => void) | null>(null);
  const suppressClickRef = useRef<{ active: boolean; timer: number | null }>({ active: false, timer: null });

  const clearSuppressClick = useCallback(() => {
    if (suppressClickRef.current.timer !== null) {
      window.clearTimeout(suppressClickRef.current.timer);
      suppressClickRef.current.timer = null;
    }
    suppressClickRef.current.active = false;
  }, []);

  const armSuppressClick = useCallback(() => {
    clearSuppressClick();
    suppressClickRef.current.active = true;
    suppressClickRef.current.timer = window.setTimeout(() => {
      suppressClickRef.current.active = false;
      suppressClickRef.current.timer = null;
    }, 350);
  }, [clearSuppressClick]);

  const clearGesture = useCallback(() => {
    const g = gestureRef.current;
    gestureRef.current = null;
    if (g) {
      if (g.kind === "longpress") {
        window.clearTimeout(g.timer);
      } else if (g.captureEl) {
        try {
          if (g.captureEl.hasPointerCapture?.(g.pointerId)) {
            g.captureEl.releasePointerCapture(g.pointerId);
          }
        } catch {
          // Capture may already have ended.
        }
      }
    }
    windowCleanupRef.current?.();
    windowCleanupRef.current = null;
  }, []);

  const handleMove = useCallback(
    (pointerId: number, x: number, y: number) => {
      const g = gestureRef.current;
      if (!g || g.pointerId !== pointerId) return;
      if (g.kind === "longpress") {
        g.x = x;
        g.y = y;
        if (exceededThreshold(g.startX, g.startY, x, y)) {
          clearGesture();
        }
        return;
      }
      if (!g.dragging) {
        if (!exceededThreshold(g.startX, g.startY, x, y)) {
          g.x = x;
          g.y = y;
          return;
        }
        g.dragging = true;
        if (selectedRef.current !== null) {
          selectedRef.current = null;
          setSelectedSeat(null);
        }
      } else if (g.x === x && g.y === y) {
        return;
      }
      g.x = x;
      g.y = y;
      const table = optsRef.current.tableRef.current;
      const hoverSeat = hitTestSeat(readSeatRects(table), x, y, g.seat, readHubRect(table));
      g.hoverSeat = hoverSeat;
      setDrag({ seat: g.seat, x, y, hoverSeat });
    },
    [clearGesture],
  );

  const handleUp = useCallback(
    (pointerId: number, x: number, y: number) => {
      const g = gestureRef.current;
      if (!g || g.pointerId !== pointerId) return;
      clearGesture();
      if (g.kind === "longpress") return;
      setDrag(null);
      if (!g.dragging) return;
      armSuppressClick();
      const table = optsRef.current.tableRef.current;
      const target = hitTestSeat(readSeatRects(table), x, y, g.seat, readHubRect(table));
      if (target !== null && target !== g.seat) {
        optsRef.current.onSwap(g.seat, target);
        navigator.vibrate?.(12);
        setStatus(`${optsRef.current.nameOf(g.seat)} and ${optsRef.current.nameOf(target)} swapped places.`);
      }
    },
    [armSuppressClick, clearGesture],
  );

  const handleCancel = useCallback(
    (pointerId: number) => {
      const g = gestureRef.current;
      if (!g || g.pointerId !== pointerId) return;
      const wasDragging = g.kind === "panel" && g.dragging;
      clearGesture();
      setDrag(null);
      if (wasDragging) armSuppressClick();
    },
    [armSuppressClick, clearGesture],
  );

  const attachWindowTrackers = useCallback(() => {
    windowCleanupRef.current?.();
    const onMove = (ev: PointerEvent) => handleMove(ev.pointerId, ev.clientX, ev.clientY);
    const onUp = (ev: PointerEvent) => handleUp(ev.pointerId, ev.clientX, ev.clientY);
    const onCancel = (ev: PointerEvent) => handleCancel(ev.pointerId);
    const onBlur = () => {
      if (!gestureRef.current) return;
      clearGesture();
      setDrag(null);
    };
    const onVisibilityChange = () => {
      if (document.hidden) onBlur();
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("blur", onBlur);
    document.addEventListener("visibilitychange", onVisibilityChange);
    windowCleanupRef.current = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [clearGesture, handleCancel, handleMove, handleUp]);

  const unlock = useCallback(() => {
    clearGesture();
    clearSuppressClick();
    setDrag(null);
    selectedRef.current = null;
    setSelectedSeat(null);
    activeRef.current = true;
    setUnlocked(true);
    setStatus("Move seats on. Drag a seat onto another, or select two seats to swap.");
  }, [clearGesture, clearSuppressClick]);

  const lock = useCallback(
    (announce = true) => {
      clearGesture();
      clearSuppressClick();
      setDrag(null);
      selectedRef.current = null;
      setSelectedSeat(null);
      activeRef.current = false;
      setUnlocked(false);
      if (announce) setStatus("Seats locked.");
    },
    [clearGesture, clearSuppressClick],
  );

  // Exit cleanly if the table leaves an eligible state (e.g. "My seat", commander damage, or 1 player).
  useEffect(() => {
    if (!options.eligible) {
      clearGesture();
      setDrag(null);
      selectedRef.current = null;
      setSelectedSeat(null);
      setUnlocked(false);
    }
  }, [options.eligible, clearGesture]);

  // Opening any dialog cancels an in-flight drag or pending long-press so nothing stays stuck under it.
  useEffect(() => {
    if (blockingDialog) {
      clearGesture();
      setDrag(null);
    }
  }, [blockingDialog, clearGesture]);

  // Escape exits rearrange mode when no dialog or modal layer is open.
  useEffect(() => {
    if (!active) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || blockingDialogRef.current || openLayers() > 0) return;
      e.preventDefault();
      lock(true);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, lock]);

  useEffect(() => () => {
    clearGesture();
    clearSuppressClick();
  }, [clearGesture, clearSuppressClick]);

  const onWhoPointerDown = useCallback(
    (seat: number, e: ReactPointerEvent<HTMLElement>) => {
      if (!optsRef.current.eligible || activeRef.current || blockingDialogRef.current) return;
      if (e.pointerType === "mouse" && e.button !== 0) return;
      if (gestureRef.current) return;
      clearSuppressClick();
      const pointerId = e.pointerId;
      const startX = e.clientX;
      const startY = e.clientY;
      const timer = window.setTimeout(() => {
        const g = gestureRef.current;
        if (!g || g.kind !== "longpress" || g.pointerId !== pointerId) return;
        if (!optsRef.current.eligible || blockingDialogRef.current) {
          clearGesture();
          return;
        }
        navigator.vibrate?.(12);
        selectedRef.current = null;
        setSelectedSeat(null);
        activeRef.current = true;
        setUnlocked(true);
        const captureEl = optsRef.current.tableRef.current;
        try {
          captureEl?.setPointerCapture?.(pointerId);
        } catch {
          // Window listeners still track the pointer when capture is unavailable.
        }
        const hoverSeat = hitTestSeat(readSeatRects(captureEl), g.x, g.y, seat, readHubRect(captureEl));
        gestureRef.current = {
          kind: "panel",
          seat,
          pointerId,
          startX: g.startX,
          startY: g.startY,
          x: g.x,
          y: g.y,
          dragging: true,
          hoverSeat,
          captureEl,
        };
        setDrag({ seat, x: g.x, y: g.y, hoverSeat });
        setStatus(`Moving ${optsRef.current.nameOf(seat)}. Drag to another seat to swap.`);
      }, LONG_PRESS_MS);
      gestureRef.current = {
        kind: "longpress",
        seat,
        pointerId,
        startX,
        startY,
        x: startX,
        y: startY,
        timer,
      };
      attachWindowTrackers();
    },
    [attachWindowTrackers, clearGesture, clearSuppressClick],
  );

  const shouldOpenPlayerSheet = useCallback(() => {
    if (activeRef.current) return false;
    if (suppressClickRef.current.active) {
      clearSuppressClick();
      return false;
    }
    return true;
  }, [clearSuppressClick]);

  const onPanelPointerDown = useCallback(
    (seat: number, e: ReactPointerEvent<HTMLElement>) => {
      if (!activeRef.current || blockingDialogRef.current) return;
      if (e.pointerType === "mouse" && e.button !== 0) return;
      if (gestureRef.current) return;
      clearSuppressClick();
      const captureEl = e.currentTarget;
      try {
        captureEl.setPointerCapture?.(e.pointerId);
      } catch {
        // Window listeners remain active as a fallback.
      }
      gestureRef.current = {
        kind: "panel",
        seat,
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        x: e.clientX,
        y: e.clientY,
        dragging: false,
        hoverSeat: null,
        captureEl,
      };
      attachWindowTrackers();
    },
    [attachWindowTrackers, clearSuppressClick],
  );

  const onPanelPointerMove = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => handleMove(e.pointerId, e.clientX, e.clientY),
    [handleMove],
  );

  const onPanelPointerUp = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => handleUp(e.pointerId, e.clientX, e.clientY),
    [handleUp],
  );

  const onPanelPointerCancel = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => handleCancel(e.pointerId),
    [handleCancel],
  );

  const onPanelClick = useCallback(
    (seat: number) => {
      if (!activeRef.current) return;
      if (suppressClickRef.current.active) {
        clearSuppressClick();
        return;
      }
      const next = nextTapSelection(selectedRef.current, seat);
      selectedRef.current = next.selected;
      setSelectedSeat(next.selected);
      if (next.swap) {
        const [a, b] = next.swap;
        optsRef.current.onSwap(a, b);
        navigator.vibrate?.(12);
        setStatus(`${optsRef.current.nameOf(a)} and ${optsRef.current.nameOf(b)} swapped places.`);
      } else if (next.selected !== null) {
        setStatus(`${optsRef.current.nameOf(next.selected)} selected. Choose another seat to swap with.`);
      } else {
        setStatus("Selection cleared.");
      }
    },
    [clearSuppressClick],
  );

  const onPanelKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLElement>) => {
      if (e.key === "Enter" || e.key === " ") clearSuppressClick();
    },
    [clearSuppressClick],
  );

  return {
    active,
    selectedSeat: active ? selectedSeat : null,
    drag: active ? drag : null,
    status,
    unlock,
    lock,
    onWhoPointerDown,
    shouldOpenPlayerSheet,
    onPanelPointerDown,
    onPanelPointerMove,
    onPanelPointerUp,
    onPanelPointerCancel,
    onPanelClick,
    onPanelKeyDown,
  };
}
