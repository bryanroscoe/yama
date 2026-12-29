// Printers, papers and cutters (server/src/print/gear.rs; ARCHITECTURE.md, "Printers, papers and
// cutters"): which settings are measured numbers, whose they are, and what they are now for a
// project that follows its profile.
import { colourWords } from "./colourTest";
import { changesColour } from "./resample";
import type { CutMat } from "./shared/studio3Writer";
import { cleanSettings, DEFAULT_SETTINGS, type PrintSettings } from "./types";

/** The settings that move together: back alignment, colour, Cut offset, the cutting machine's settings. */
export const NUMBER_GROUPS = ["backs", "colour", "cut_offset", "cut_settings"] as const;
export type NumberGroup = (typeof NUMBER_GROUPS)[number];

export const GROUP_KEYS = {
  backs: ["backRotate", "backOffsetX", "backOffsetY"],
  colour: ["brightness", "contrast", "saturation", "gamma"],
  cut_offset: ["cutShiftX", "cutShiftY"],
  cut_settings: ["cutMaterial", "cutDepth", "cutForce", "cutSpeed", "cutPasses"],
} as const satisfies Record<NumberGroup, readonly (keyof PrintSettings)[]>;

/** Whether a project follows a group (`PrintSettings`; the server's `LIVE_KEYS`). */
export const LIVE_KEYS = { backs: "liveBacks", colour: "liveColour", cut_offset: "liveCutOffset", cut_settings: "liveCutSettings" } as const satisfies Record<NumberGroup, keyof PrintSettings>;

export const GROUP_WORDS: Record<NumberGroup, string> = { backs: "Back alignment", colour: "Colour", cut_offset: "Cut offset", cut_settings: "Cutter settings" };

type Numbers = Partial<PrintSettings>;

/**
 * How a profile gets a group's numbers: from its printer, paper or cutter ("gear"), which may not
 * have them yet ("unset"); its own, because the owner chose so ("own") or hasn't yet said which is
 * right ("ask"); or its own because it names no gear for them ("free").
 */
export type NumberState = "gear" | "unset" | "ask" | "own" | "free";

/** A print profile as far as its numbers go (server gear.rs `profile_json`). */
export interface GearProfile {
  id: string;
  settings: unknown;
  numbers?: Partial<Record<NumberGroup, NumberState>>;
  /** Its gear's numbers: Cut offset by mat, back alignment by `sheetTurn`, the others under "". */
  gear_numbers?: Partial<Record<NumberGroup, Record<string, Numbers>>>;
}

/** How a sheet is turned for its backs, as the back alignment is kept: "hand-same/landscape". */
export const sheetTurn = (s: Pick<PrintSettings, "flip" | "landscape">) => `${s.flip}/${s.landscape ? "landscape" : "portrait"}`;

/** Which of a group's numbers these settings use: the mat's Cut offset, the turn's back alignment. */
export const numberKey = (g: NumberGroup, s: Pick<PrintSettings, "cutMat" | "flip" | "landscape">) => (g === "cut_offset" ? s.cutMat : g === "backs" ? sheetTurn(s) : "");

/** A group's settings out of a whole set, one left out at Yama's own. */
export const numbersOf = (g: NumberGroup, from: Numbers): Numbers => Object.fromEntries(GROUP_KEYS[g].map((k) => [k, from[k] ?? DEFAULT_SETTINGS[k]]));

export const sameNumbers = (g: NumberGroup, a: Numbers, b: Numbers) => {
  const [x, y] = [numbersOf(g, a), numbersOf(g, b)];
  return GROUP_KEYS[g].every((k) => {
    const [p, q] = [x[k], y[k]];
    return typeof p === "number" && typeof q === "number" ? Math.abs(p - q) < 1e-9 : p === q;
  });
};

/**
 * A group's numbers now, for settings on this profile, and how the profile has them. They follow
 * the settings' own mat and turn, which needn't be the profile's (the server's `Account::current`).
 * `kept` is the profile's settings, cleaned.
 */
export function currentNumbers(g: NumberGroup, s: PrintSettings, p: GearProfile, kept: PrintSettings): { value: Numbers; state: NumberState } {
  const state = p.numbers?.[g] ?? "free";
  if (state === "free" || ((state === "ask" || state === "own") && numberKey(g, s) === numberKey(g, kept))) return { value: numbersOf(g, kept), state };
  const all = p.gear_numbers?.[g] ?? {};
  const found = Object.hasOwn(all, numberKey(g, s)) ? all[numberKey(g, s)] : undefined;
  return found ? { value: numbersOf(g, found), state: "gear" } : { value: numbersOf(g, {}), state: "unset" };
}

/** Settings with every number they follow as it is now; the same object when none changed. */
export function upToDate(s: PrintSettings, p: GearProfile, kept: PrintSettings): PrintSettings {
  let out = s;
  for (const g of NUMBER_GROUPS) {
    if (!s[LIVE_KEYS[g]]) continue;
    const { value } = currentNumbers(g, s, p, kept);
    if (!sameNumbers(g, s, value)) out = { ...out, ...value };
  }
  return out;
}

/**
 * After an edit: a followed number changed by hand is the project's own from then on, with the rest
 * of its group. Naming a profile (or saying which groups follow) in the same edit is not that.
 */
export function ownWhatChanged(was: PrintSettings, now: PrintSettings): PrintSettings {
  if (was.profileId !== now.profileId) return now;
  const mine = NUMBER_GROUPS.filter((g) => was[LIVE_KEYS[g]] && now[LIVE_KEYS[g]] && numberKey(g, was) === numberKey(g, now) && !sameNumbers(g, was, now));
  return mine.length ? { ...now, ...Object.fromEntries(mine.map((g) => [LIVE_KEYS[g], false])) } : now;
}

/** Every group followed, or none. */
export const following = (on: boolean): Pick<PrintSettings, (typeof LIVE_KEYS)[NumberGroup]> => ({ liveBacks: on, liveColour: on, liveCutOffset: on, liveCutSettings: on });

/** Settings with no measured numbers: a layout, for a paper nothing was measured on. */
export const layoutOnly = (s: PrintSettings): PrintSettings => ({ ...s, ...Object.assign({}, ...NUMBER_GROUPS.map((g) => numbersOf(g, {}))) });

/** What belongs to one project, not to the profile it is saved as: sheet order, empty slots, which profile, what it follows. */
export const asProfile = (s: PrintSettings): PrintSettings => ({
  ...s,
  sort: DEFAULT_SETTINGS.sort,
  skip: [],
  profileId: null,
  calibrationCorrected: DEFAULT_SETTINGS.calibrationCorrected,
  ...following(false),
});

/** The settings a profile's layout is, without anything measured or anything that is one project's: what "Update profile" sends. */
export function layoutOf(s: PrintSettings): Partial<PrintSettings> {
  const leave = new Set<string>([...NUMBER_GROUPS.flatMap((g): string[] => [...GROUP_KEYS[g], LIVE_KEYS[g]]), "sort", "skip", "profileId", "calibrationCorrected"]);
  return Object.fromEntries(Object.entries(s).filter(([k]) => !leave.has(k)));
}

/** Whether two sets of settings lay cards out the same, whatever was measured for either. */
export const sameLayout = (a: PrintSettings, b: PrintSettings) => JSON.stringify(cleanSettings(asProfile(layoutOnly(a)))) === JSON.stringify(cleanSettings(asProfile(layoutOnly(b))));

export const MAT_WORDS: Record<CutMat, string> = { sticky: "Standard mat", electrostatic: "Electrostatic mat" };

const num = (v: number | null | undefined) => String(Math.round((v ?? 0) * 100) / 100).replace("-", "−");

/** A group's numbers in one short line: "right 0, down −0.2 mm". */
export function numberWords(g: NumberGroup, from: Numbers): string {
  const v = numbersOf(g, from);
  if (g === "backs") return `turn ${num(v.backRotate)}°, right ${num(v.backOffsetX)}, down ${num(v.backOffsetY)} mm`;
  if (g === "cut_offset") return `right ${num(v.cutShiftX)}, down ${num(v.cutShiftY)} mm`;
  if (g === "colour") {
    const colour = v as Pick<PrintSettings, "brightness" | "contrast" | "saturation" | "gamma">;
    return changesColour(colour) ? colourWords(colour) : "no change";
  }
  const parts = [v.cutMaterial?.trim(), v.cutDepth != null && `blade ${v.cutDepth}`, v.cutForce != null && `force ${v.cutForce}`, v.cutSpeed != null && `speed ${v.cutSpeed}`, v.cutPasses != null && `${v.cutPasses} ${v.cutPasses === 1 ? "pass" : "passes"}`].filter(Boolean);
  return parts.length ? parts.join(", ") : "none noted";
}

/** Why a logged sheet isn't counted, or whose paper it was logged under (gear.rs `sheets`); the logs' own cleaners (shared/) don't carry these. */
export interface SheetNote {
  /** The same sheet as another in the log. */
  copy?: true;
  /** Cut before the cutter was last calibrated in Studio. */
  beforeStudio?: true;
  /** The paper of the profile it was logged on: the sheet itself doesn't say. */
  profilePaper?: string;
}

/** A log's notes, by sheet id. */
export function sheetNotes(log: unknown): Record<string, SheetNote> {
  const out: Record<string, SheetNote> = Object.create(null) as Record<string, SheetNote>;
  for (const r of Array.isArray(log) ? (log as unknown[]) : []) {
    const v = (r ?? {}) as Record<string, unknown>;
    if (typeof v.id !== "string") continue;
    out[v.id] = {
      ...(v.copy === true && { copy: true as const }),
      ...(v.beforeStudio === true && { beforeStudio: true as const }),
      ...(typeof v.profilePaper === "string" && { profilePaper: v.profilePaper }),
    };
  }
  return out;
}
