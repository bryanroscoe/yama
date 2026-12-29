// What the last calibration sheet made in this browser for each print profile was printed and cut
// with, so one paper's sheet is never read with another's numbers. Its readings are
// worked out from those settings, not the project's: reading it against a light changes the back
// alignment before the same sheet is cut and read again, and adding a sheet's numbers to ones it
// already gave would count them twice.
import { calibrationBase, type BackFit, type CutFit, type PrintSettings } from "@yama/core/print";

export type SheetMade = BackFit & CutFit;

const KEY = "yama-calibration-sheets";
const CHANGED = "yama-calibration-sheet";
/** Profiles whose last sheet is kept: as many as an account has (server profiles.rs MAX_PROFILES). */
const KEPT = 50;
type For = Partial<Pick<PrintSettings, "profileId">>;
/** Whose sheet it is: a profile's, or a project's that follows none. */
const owner = (s: For) => s.profileId || "none";

function kept(): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(KEY) ?? "null");
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
const FIELDS = ["backRotate", "backOffsetX", "backOffsetY", "cutShiftX", "cutShiftY"] as const;

/** What a calibration sheet made with these settings prints with: no back alignment when its corrections are off. */
export const madeWith = (s: PrintSettings): SheetMade => ({ ...calibrationBase(s), cutShiftX: s.cutShiftX, cutShiftY: s.cutShiftY });

function store(s: For, made: SheetMade, at: string): void {
  try {
    const { [owner(s)]: _, ...others } = kept();
    // The newest is written last, so the oldest go first.
    localStorage.setItem(KEY, JSON.stringify(Object.fromEntries([...Object.entries(others).slice(1 - KEPT), [owner(s), { ...made, at }]])));
    window.dispatchEvent(new Event(CHANGED));
  } catch {
    // Private browsing: the reader starts from the settings, and asks for the sheet's label either way.
  }
}

export const rememberSheet = (s: PrintSettings): void => store(s, madeWith(s), new Date().toISOString());

/** The calibration sheet's own cut file was downloaded: its Cut offset is the one that sheet is cut with, whatever the page's label says. */
export function rememberCutFile(s: Pick<PrintSettings, "cutShiftX" | "cutShiftY"> & For): void {
  const last = lastSheet(s);
  if (last) store(s, { ...last.made, cutShiftX: s.cutShiftX, cutShiftY: s.cutShiftY }, last.at);
}

/** The last calibration sheet made in this browser for these settings' profile, and when; null with none kept. */
export function lastSheet(s: For): { made: SheetMade; at: string } | null {
  const all = kept();
  const v = (Object.hasOwn(all, owner(s)) ? all[owner(s)] : null) as (Partial<SheetMade> & { at?: unknown }) | null;
  if (!v || typeof v.at !== "string" || Number.isNaN(Date.parse(v.at)) || !FIELDS.every((k) => typeof v[k] === "number" && Number.isFinite(v[k]))) return null;
  return { made: Object.fromEntries(FIELDS.map((k) => [k, v[k]])) as unknown as SheetMade, at: v.at };
}

/** Calls back when a calibration sheet or its cut file is made here (the Export dialog can, with the reader open). */
export function onSheetMade(heard: () => void): () => void {
  window.addEventListener(CHANGED, heard);
  return () => window.removeEventListener(CHANGED, heard);
}
