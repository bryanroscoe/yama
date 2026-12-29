// The numbers a project or the Calibrate page uses from its print profile: as they are now, and
// saved where they belong, the printer and paper's, the paper and cutter's, or the cutter's own.
import { cleanSettings, GROUP_KEYS, LIVE_KEYS, NUMBER_GROUPS, numberKey, numbersOf, upToDate, type NumberGroup, type PrintSettings } from "@yama/core/print";
import { useQuery, type QueryClient } from "@tanstack/react-query";
import { ApiError } from "../api";
import { type At, gearKey, getGear, listProfiles, logKey, patchProfile, profilesKey, putCutFile, putGear, putNumbers, type CutFormat, type Gear, type GearKind, type Profile } from "./api";
import { keepProfile, newProfileId } from "./profileCache";

type List = { profiles: Profile[]; max: number };

export const useGear = (enabled = true) => useQuery({ queryKey: gearKey, queryFn: ({ signal }) => getGear(signal), staleTime: 60_000, enabled });

/** The gear as the server saved it; every profile's numbers may have changed with it. */
export const keepGear = (qc: QueryClient, saved: Gear) => {
  qc.setQueryData(gearKey, saved);
  void qc.invalidateQueries({ queryKey: profilesKey });
};

/** As long as a download waits for the numbers as they are now, before it uses the ones here. */
const WAIT_MS = 4000;

/**
 * Settings with their profile's numbers read again, for something about to be printed or cut: they
 * may have been measured since, on another device. With no answer they stay as they are here.
 */
export async function numbersNow(qc: QueryClient, s: PrintSettings): Promise<(x: PrintSettings) => PrintSettings> {
  if (!s.profileId || !NUMBER_GROUPS.some((g) => s[LIVE_KEYS[g]])) return (x) => x;
  const read = qc.fetchQuery({ queryKey: profilesKey, queryFn: () => listProfiles(), staleTime: 2000, networkMode: "always", retry: false }).catch(() => null);
  await Promise.race([read, new Promise((r) => setTimeout(r, WAIT_MS))]);
  const p = qc.getQueryData<List>(profilesKey)?.profiles.find((x) => x.id === s.profileId);
  return p ? (x) => upToDate(x, p, cleanSettings(p.settings)) : (x) => x;
}

/** Where a profile's numbers are as this page shows it, for the groups these settings set (`At`). */
export function placeOf(p: Profile, given: Partial<PrintSettings>): At {
  const kept = cleanSettings(p.settings);
  const { printer_id, paper_id, cutter_id } = p;
  return Object.fromEntries(
    NUMBER_GROUPS.filter((g) => GROUP_KEYS[g].some((k) => k in given)).map((g) => [
      g,
      { ...(g === "backs" || g === "colour" ? { printer_id, paper_id } : g === "cut_offset" ? { cutter_id } : { paper_id, cutter_id }), key: numberKey(g, kept) },
    ]),
  );
}

/** Reads the profiles again when the server says one is no longer as this page showed it, so what's there now is looked at before saving again. */
export const reloadMoved = async (qc: QueryClient, e: unknown): Promise<void> => {
  if (!(e instanceof ApiError && e.status === 409)) return;
  void qc.invalidateQueries({ queryKey: gearKey });
  await qc.invalidateQueries({ queryKey: profilesKey });
};

/**
 * Saves numbers measured with these settings where their profile gets them: its gear's, for these
 * settings' own mat and turn, or the profile's own. `paper` is another paper the sheet was on.
 */
export async function saveNumbers(qc: QueryClient, p: Profile, s: PrintSettings, given: Partial<PrintSettings>, paper?: string): Promise<void> {
  const kept = cleanSettings(p.settings);
  const mine: Partial<PrintSettings> = {};
  let gear: Gear | null = null;
  for (const g of NUMBER_GROUPS) {
    // Only what was measured: these settings' other numbers may be of another paper, mat or turn than where it goes.
    const value = Object.fromEntries(GROUP_KEYS[g].filter((k) => k in given).map((k) => [k, given[k]])) as Partial<PrintSettings>;
    if (!Object.keys(value).length) continue;
    const free = (p.numbers?.[g] ?? "free") === "free";
    let paperId = p.paper_id ?? "";
    if (paper && g === "backs" && !free) {
      // The sheet's record made this paper, if it was new.
      gear = await getGear();
      paperId = (gear.papers.find((x) => x.name === paper.trim()) ?? gear.papers.find((x) => x.name.toLowerCase() === paper.trim().toLowerCase()))?.id ?? "";
      if (!paperId) throw new Error(`"${paper}" isn't one of your papers.`);
    } else if (free || numberKey(g, s) === numberKey(g, kept)) {
      Object.assign(mine, value);
      continue;
    }
    gear = await putNumbers({
      what: g,
      printer_id: g === "backs" || g === "colour" ? (p.printer_id ?? "") : "",
      paper_id: g === "cut_offset" ? "" : paperId,
      cutter_id: g === "cut_offset" || g === "cut_settings" ? (p.cutter_id ?? "") : "",
      key: numberKey(g, s),
      value,
    });
  }
  if (Object.keys(mine).length) keepProfile(qc, await patchProfile(p.id, mine, placeOf(p, mine)));
  if (gear) qc.setQueryData(gearKey, gear);
  void qc.invalidateQueries({ queryKey: gearKey });
  await qc.invalidateQueries({ queryKey: profilesKey });
}

/** Printers, papers or cutters picked in a form: an id, or a name typed for a new one with the id it will have. */
export type Pick = { id: string; add?: string };
export type Picks = Record<GearKind, Pick>;

/** The one a typed name is: spelled just so, else in another case ("Koala" and "koala" can be two papers). */
export function named<T extends { name: string }>(list: T[], typed: string): T | undefined {
  const name = typed.trim();
  return name ? (list.find((x) => x.name === name) ?? list.find((x) => x.name.toLowerCase() === name.toLowerCase())) : undefined;
}

/** The ids to save, making what was typed new first. One already called that is used as it is. */
export async function settlePicks(qc: QueryClient, picks: Picks): Promise<{ printer_id: string; paper_id: string; cutter_id: string }> {
  const ids = { printer: "", paper: "", cutter: "" };
  let gear: Gear | null = null;
  for (const kind of ["printer", "paper", "cutter"] as const) {
    const { id, add } = picks[kind];
    const name = add?.trim();
    if (add === undefined) ids[kind] = id;
    else if (name) {
      gear ??= await getGear();
      const list: { id: string; name: string }[] = gear[`${kind}s`];
      const same = named(list, name);
      // An earlier try may have made one under this id by another name: that one stays as it is.
      ids[kind] = same?.id ?? (list.some((x) => x.id === id) ? newProfileId() : id);
      if (!same) gear = await putGear(ids[kind], { kind, name });
    }
  }
  if (gear) qc.setQueryData(gearKey, gear);
  return { printer_id: ids.printer, paper_id: ids.paper, cutter_id: ids.cutter };
}

/** Whose a number is, by name: "ET-8550 with Matte 250g". */
export function gearNames(gear: Gear, at: { printer_id: string; paper_id: string; cutter_id: string }): string {
  const name = (list: { id: string; name: string }[], id: string) => list.find((x) => x.id === id)?.name;
  return [name(gear.printers, at.printer_id), name(gear.papers, at.paper_id), name(gear.cutters, at.cutter_id)].filter(Boolean).join(" with ");
}

/** Several groups' numbers out of these settings. */
export const groupNumbers = (groups: NumberGroup[], s: PrintSettings): Partial<PrintSettings> => Object.assign({}, ...groups.map((g) => numbersOf(g, s))) as Partial<PrintSettings>;

/** Notes a cut file made from a project with the offset it has, so the print log can say when that's out of date. Not knowing is fine. */
export function noteCutFile(qc: QueryClient, projectId: string | undefined, s: PrintSettings, format: CutFormat): void {
  if (!projectId || !s.profileId) return;
  void putCutFile(newProfileId(), { project_id: projectId, profile_id: s.profileId, mat: s.cutMat, offset: numbersOf("cut_offset", s), format })
    .then(() => qc.invalidateQueries({ queryKey: logKey() }))
    .catch(() => {});
}
