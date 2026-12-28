// What the last calibration sheet made in this browser was printed and cut with. Its readings are
// worked out from those settings, not the project's: reading it against a light changes the back
// alignment before the same sheet is cut and read again, and adding a sheet's numbers to ones it
// already gave would count them twice.
import { calibrationBase, type BackFit, type CutFit, type PrintSettings } from "@yama/core/print";

export type SheetMade = BackFit & CutFit;

const KEY = "yama-calibration-sheet";
const CHANGED = "yama-calibration-sheet";
const FIELDS = ["backRotate", "backOffsetX", "backOffsetY", "cutShiftX", "cutShiftY"] as const;

/** What a calibration sheet made with these settings prints with: no back alignment when its corrections are off. */
export const madeWith = (s: PrintSettings): SheetMade => ({ ...calibrationBase(s), cutShiftX: s.cutShiftX, cutShiftY: s.cutShiftY });

function store(made: SheetMade, at: string): void {
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...made, at }));
    window.dispatchEvent(new Event(CHANGED));
  } catch {
    // Private browsing: the reader starts from the settings, and asks for the sheet's label either way.
  }
}

export const rememberSheet = (s: PrintSettings): void => store(madeWith(s), new Date().toISOString());

/** The calibration sheet's own cut file was downloaded: its Cut offset is the one that sheet is cut with, whatever the page's label says. */
export function rememberCutFile(s: Pick<PrintSettings, "cutShiftX" | "cutShiftY">): void {
  const last = lastSheet();
  if (last) store({ ...last.made, cutShiftX: s.cutShiftX, cutShiftY: s.cutShiftY }, last.at);
}

/** The last calibration sheet made in this browser, and when; null with none kept. */
export function lastSheet(): { made: SheetMade; at: string } | null {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "null") as (Partial<SheetMade> & { at?: unknown }) | null;
    if (!v || typeof v.at !== "string" || Number.isNaN(Date.parse(v.at)) || !FIELDS.every((k) => typeof v[k] === "number" && Number.isFinite(v[k]))) return null;
    return { made: Object.fromEntries(FIELDS.map((k) => [k, v[k]])) as unknown as SheetMade, at: v.at };
  } catch {
    return null;
  }
}

/** Calls back when a calibration sheet or its cut file is made here (the Export dialog can, with the reader open). */
export function onSheetMade(heard: () => void): () => void {
  window.addEventListener(CHANGED, heard);
  return () => window.removeEventListener(CHANGED, heard);
}
