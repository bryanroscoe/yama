// The laptop rail, full or slim (Bryan, 7 Dec 2026: "we don't always need the nav for the app
// shown in full glory ... It's meant to be more full-page"). Full is the wordmark and the tabs by
// name; slim is a column of icons, each named on hover and to a screen reader. The choice is this
// device's, kept in localStorage; until someone makes it, a workspace page (one that wants the
// whole window, as a design tool does) opens slim and every other page full. Phones keep their
// bottom tab bar either way.

import { useSyncExternalStore } from "react";

export type Rail = "full" | "slim";

export const RAIL_KEY = "yama.rail";

/** The stored choice, or null when there is none or storage can't be read (blocked, private mode). */
function stored(): Rail | null {
  try {
    const v = localStorage.getItem(RAIL_KEY);
    return v === "full" || v === "slim" ? v : null;
  } catch {
    return null;
  }
}

let chosen: Rail | null = typeof window === "undefined" ? null : stored();
/** The last choice couldn't be saved (storage blocked or full): only memory has it. */
let unsaved = false;
const listeners = new Set<() => void>();
const emit = () => {
  for (const l of listeners) l();
};

/** Another tab chose: this one follows. */
function onStorage(e: StorageEvent) {
  if (e.key !== RAIL_KEY && e.key !== null) return;
  chosen = stored();
  emit();
}

function subscribe(l: () => void) {
  if (!listeners.size) {
    // Nothing was listening (the frame was away: a followed table, the offline screen), so
    // another tab may have chosen meanwhile. A choice only memory holds stays.
    if (!unsaved) chosen = stored();
    window.addEventListener("storage", onStorage);
  }
  listeners.add(l);
  return () => {
    listeners.delete(l);
    if (!listeners.size) window.removeEventListener("storage", onStorage);
  };
}

/** What this device chose, or null if it hasn't. */
export function useRailChoice(): Rail | null {
  return useSyncExternalStore(subscribe, () => chosen, () => null);
}

/** Pressing the rail's toggle: the choice holds on every page from now on, even where storage is
 *  blocked (for as long as the page stays open). */
export function chooseRail(rail: Rail) {
  chosen = rail;
  try {
    localStorage.setItem(RAIL_KEY, rail);
    unsaved = false;
  } catch {
    // Storage blocked or full: the choice lasts until the page closes.
    unsaved = true;
  }
  emit();
}

/**
 * Pages that work like a design tool and want the whole window: no column cap, and the rail
 * slim until someone chooses. For now the print builder (`/print/<id>`; "new", "log", "custom" and "calibrate" are
 * pages of their own, and a shared project at `/print/s/<token>` is for reading).
 */
export function isWorkspace(pathname: string): boolean {
  return /^\/print\/(?!(?:new|log|custom|calibrate)\/?$)[^/]+\/?$/.test(pathname);
}

/** The rail on the page at `pathname`: the device's choice, else slim on a workspace and full elsewhere. */
export function railFor(choice: Rail | null, pathname: string): Rail {
  return choice ?? (isWorkspace(pathname) ? "slim" : "full");
}

/** For tests: forget the choice held in memory (as a fresh page load with nothing stored would). */
export function resetRailForTests() {
  unsaved = false;
  chosen = stored();
  emit();
}
