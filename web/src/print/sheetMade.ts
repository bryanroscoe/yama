// What the last calibration sheet made in this browser was printed with. Its readings are worked
// out from those settings, not the project's: reading it against a light changes the back alignment
// before the same sheet is cut and read again, and adding a sheet's numbers to ones it already gave
// would count them twice.
import { calibrationBase, type BackFit, type CutFit, type PrintSettings } from "@yama/core/print";

export type SheetMade = BackFit & CutFit;

const KEY = "yama-calibration-sheet";
const FIELDS = ["backRotate", "backOffsetX", "backOffsetY", "cutShiftX", "cutShiftY"] as const;

/** What a calibration sheet made with these settings prints with: no back alignment when its corrections are off. */
export const madeWith = (s: PrintSettings): SheetMade => ({ ...calibrationBase(s), cutShiftX: s.cutShiftX, cutShiftY: s.cutShiftY });

export function rememberSheet(s: PrintSettings): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(madeWith(s)));
  } catch {
    // Private browsing: the reader starts from the settings now, and asks for the sheet's label either way.
  }
}

export function lastSheet(): SheetMade | null {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "null") as Partial<SheetMade> | null;
    if (!v || !FIELDS.every((k) => typeof v[k] === "number" && Number.isFinite(v[k]))) return null;
    return Object.fromEntries(FIELDS.map((k) => [k, v[k]])) as unknown as SheetMade;
  } catch {
    return null;
  }
}
