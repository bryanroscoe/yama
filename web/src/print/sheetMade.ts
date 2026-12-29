// What the last calibration sheet made in this browser was printed and cut with, kept for the whole
// combination it was made with: the printer, the paper, how it's turned, the cutter and the mat. So
// one paper's sheet is never read with another's numbers, or one mat's with the other's. Its readings are
// worked out from those settings, not the project's: reading it against a light changes the back
// alignment before the same sheet is cut and read again, and adding a sheet's numbers to ones it
// already gave would count them twice.
import { calibrationBase, sheetTurn, type BackFit, type CutFit, type PrintSettings } from "@yama/core/print";
import type { Profile } from "./api";

export type SheetMade = BackFit & CutFit;

const KEY = "yama-calibration-sheets";
const CHANGED = "yama-calibration-sheet";
/** Combinations whose last sheet is kept. */
const KEPT = 60;
type For = Pick<PrintSettings, "flip" | "landscape" | "cutMat"> & Partial<Pick<PrintSettings, "profileId">>;

/** The printer, paper and cutter a profile names, so two profiles with the same ones share a sheet; its own when it doesn't name them. */
export const gearOf = (p: Pick<Profile, "id" | "printer_id" | "paper_id" | "cutter_id"> | null | undefined) =>
  p?.printer_id && p.paper_id ? `gear:${p.printer_id}+${p.paper_id}+${p.cutter_id ?? ""}` : p ? `profile:${p.id}` : undefined;

/** Printed the same, whichever mat it's cut on. */
const printed = (s: For, gear?: string) => `${gear ?? `profile:${s.profileId || "none"}`} ${sheetTurn(s)} `;
/** Whose sheet it is. `gear` is `gearOf` the settings' profile; without it, the profile they name. */
const owner = (s: For, gear?: string) => `${printed(s, gear)}${s.cutMat}`;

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

function store(key: string, made: SheetMade, at: string): void {
  try {
    const { [key]: _, ...others } = kept();
    // The newest is written last, so the oldest go first.
    localStorage.setItem(KEY, JSON.stringify(Object.fromEntries([...Object.entries(others).slice(1 - KEPT), [key, { ...made, at }]])));
    window.dispatchEvent(new Event(CHANGED));
  } catch {
    // Private browsing: the reader starts from the settings, and asks for the sheet's label either way.
  }
}

export const rememberSheet = (s: PrintSettings, gear?: string): void => store(owner(s, gear), madeWith(s), new Date().toISOString());

/** The calibration sheet's own cut file was downloaded: its Cut offset is the one that sheet is cut with, whatever the page's label says. */
export function rememberCutFile(s: Pick<PrintSettings, "cutShiftX" | "cutShiftY"> & For, gear?: string): void {
  // Printed before the other mat was chosen: the same sheet, cut on this one.
  const last = lastSheet(s, gear) ?? newest(Object.entries(kept()).filter(([k]) => k.startsWith(printed(s, gear))).map(([, v]) => read(v)));
  if (last) store(owner(s, gear), { ...last.made, cutShiftX: s.cutShiftX, cutShiftY: s.cutShiftY }, last.at);
}
type Last = { made: SheetMade; at: string };
const newest = (all: (Last | null)[]) => all.reduce((a, b) => (!a || (b && b.at > a.at) ? b : a), null);

function read(raw: unknown): Last | null {
  const v = raw as (Partial<SheetMade> & { at?: unknown }) | null;
  if (!v || typeof v.at !== "string" || Number.isNaN(Date.parse(v.at)) || !FIELDS.every((k) => typeof v[k] === "number" && Number.isFinite(v[k]))) return null;
  return { made: Object.fromEntries(FIELDS.map((k) => [k, v[k]])) as unknown as SheetMade, at: v.at };
}

/** The last calibration sheet made in this browser for these settings' printer, paper, turn, cutter and mat, and when; null with none kept. */
export function lastSheet(s: For, gear?: string): Last | null {
  const all = kept();
  const key = owner(s, gear);
  return Object.hasOwn(all, key) ? read(all[key]) : null;
}

/** Calls back when a calibration sheet or its cut file is made here (the Export dialog can, with the reader open). */
export function onSheetMade(heard: () => void): () => void {
  window.addEventListener(CHANGED, heard);
  return () => window.removeEventListener(CHANGED, heard);
}
