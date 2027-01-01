// The print project endpoints (server/src/print.rs) and MPC Autofill's image search
// (server/src/mpc.rs, through the server: mpcfill.com sends no CORS headers).
import type { MpcImage } from "@yama/core/plan";
import type { CalibrationRecord, CutMat, CutRecord, GearProfile, ImageRef, NumberGroup, PageSize, PrintProject, PrintSettings } from "@yama/core/print";
import { api } from "../api";

export type Visibility = "private" | "link" | "public";
export type Status = "in_progress" | "done";

interface ProjectHead {
  id: string;
  name: string;
  copies: number;
  version: number;
  visibility: Visibility;
  share_token: string | null;
  deck_id: string | null;
  status: Status;
  done_at: string | null;
  created_at: string;
  updated_at: string;
}

/** A project in the list: no document, its first picture for the tile, and how often it was printed. */
export interface ProjectRow extends ProjectHead {
  lines: number;
  reprints?: number;
  /** A reprint project: it collects cards marked to reprint in others. */
  for_reprints?: boolean;
  cover: { name: string; front: ImageRef } | null;
  printed: number;
  last_printed: string | null;
}

/** A project with its document, as stored (clean it with `cleanProject` before use). */
export interface ProjectFull extends ProjectHead {
  doc: unknown;
}

export interface SharedProject {
  name: string;
  doc: unknown;
  visibility: Visibility;
  copies: number;
  updated_at: string;
  handle: string | null;
}

export const projectsKey = ["print-projects"] as const;
export const projectKey = (id: string) => ["print-project", id] as const;

const at = (id: string) => `/api/print/projects/${encodeURIComponent(id)}`;

export const listProjects = (signal?: AbortSignal) => api<{ projects: ProjectRow[]; max: number }>("/api/print/projects", { signal });

export const getProject = (id: string, signal?: AbortSignal) => api<ProjectFull>(at(id), { signal });

/** Save a project; `version` is the one this copy was made from (0 for a new project). */
export const saveProject = (id: string, p: PrintProject, version: number, deckId?: string | null) =>
  api<ProjectFull>(at(id), { method: "PUT", json: { ...body(p, version), deck_id: deckId ?? null } });

const body = (p: PrintProject, version: number) => ({
  name: p.name,
  doc: { cards: p.cards, back: p.back, settings: p.settings, ...(p.forReprints ? { forReprints: true } : {}) },
  version,
});

/** One of several projects saved together; `unprinted` refuses one done or printed meanwhile. */
export interface SaveTogether {
  id: string;
  project: PrintProject;
  version: number;
  unprinted?: boolean;
}

/** Save several projects, or none: one changed elsewhere refuses them all (409). Answers in order. */
export const saveTogether = async (all: SaveTogether[]): Promise<ProjectFull[]> =>
  (await api<{ projects: ProjectFull[] }>("/api/print/projects", { method: "PUT", json: { projects: all.map((s) => ({ id: s.id, ...body(s.project, s.version), unprinted: !!s.unprinted })) } })).projects;

export const deleteProject = (id: string) => api<{ deleted: string }>(at(id), { method: "DELETE" });

/** Share a project, or stop. `version` is the saved version on screen: the server refuses to share any other. */
export const shareProject = (id: string, visibility: Visibility, resetLink = false, version?: number) =>
  api<{ visibility: Visibility; share_token: string | null }>(`${at(id)}/share`, { method: "POST", json: { visibility, reset_link: resetLink, version } });

export const setStatus = (id: string, status: Status) => api<{ status: Status; done_at: string | null }>(`${at(id)}/status`, { method: "POST", json: { status } });

/** One printing a finished batch adds as proxies: the one pictured (`exact`), else Yama's reference printing of the card. */
export interface BatchLine {
  name: string;
  scryfall_id: string;
  set: string;
  number: string;
  qty: number;
  credited?: number;
  exact: boolean;
}

/** What recording `sets` finished sets would add, from the project as saved at `version`. */
export interface BatchPreview {
  copies: number;
  lines: BatchLine[];
  skipped: { name: string; qty: number }[];
  version: number;
  status: Status;
  sets: number;
}

/** A finished batch recorded in the collection (print/batch.rs). */
export interface Batch {
  id: string;
  project_version: number;
  sets: number;
  container_id: string | null;
  container_name: string | null;
  copies: number;
  lines: BatchLine[];
  skipped: { name: string; qty: number }[];
  created_at: string;
}

export const batchesKey = (id: string, sets: number, version: number) => ["print-batches", id, sets, version] as const;

export const listBatches = (id: string, sets: number, signal?: AbortSignal) => api<{ batches: Batch[]; preview: BatchPreview }>(`${at(id)}/batches?sets=${sets}`, { signal });

/** Record a finished batch. `batchId` is made once per dialog, so a resend adds nothing; `version` is the one previewed. */
export const recordBatch = (id: string, body: { batch_id: string; sets: number; container_id: string | null; version: number; seen: number }) =>
  api<{ batch: Batch; replayed: boolean }>(`${at(id)}/batches`, { method: "POST", json: body });

// ── print profiles: named settings for a printer and its paper ─────────────

export interface Profile extends GearProfile {
  id: string;
  name: string;
  printer: string;
  paper: string;
  /** The printer, paper and cutter it names, by id ("" for none), and the cutter's name. */
  printer_id?: string;
  paper_id?: string;
  cutter_id?: string;
  cutter?: string;
  /** What to choose in the computer's print dialog for its printer and paper. */
  preset?: Preset | null;
  notes: string;
  default: boolean;
  settings: unknown;
  /** Every calibration sheet read for this printer and paper (core cleanCalibrationLog reads it). */
  calibration_log?: unknown;
  /** Every cut test sheet cut for this printer and its cutter (core cleanCutLog reads it). */
  cut_log?: unknown;
  created_at: string;
  updated_at: string;
}

export const profilesKey = ["print-profiles"] as const;
export const listProfiles = (signal?: AbortSignal) => api<{ profiles: Profile[]; max: number }>("/api/print/profiles", { signal });
/** With `printer_id`, `paper_id` and `cutter_id` its numbers are theirs; `keep_numbers` counts the settings' own as measured with them. */
export type ProfileBody = { name: string; notes: string; default: boolean; settings: unknown; keep_numbers?: boolean } & (
  | { printer: string; paper: string }
  | { printer_id: string; paper_id: string; cutter_id: string }
);
export const putProfile = (id: string, p: ProfileBody) =>
  api<Profile>(`/api/print/profiles/${encodeURIComponent(id)}`, { method: "PUT", json: p });
/**
 * Where a profile was when its numbers were read or typed: whose they are, and the mat or turn. The
 * server refuses them (409) if it has other gear, another mat or another turn by then.
 */
export type At = Partial<Record<NumberGroup, { printer_id?: string; paper_id?: string; cutter_id?: string; key?: string }>>;
const given = (at?: At) => (at && Object.keys(at).length ? { at } : {});
/** Changes only these settings of a profile, on the server's own copy: an edit made elsewhere meanwhile is kept. Give `at` with measured numbers. */
export const patchProfile = (id: string, settings: Partial<PrintSettings>, at?: At) =>
  api<Profile>(`/api/print/profiles/${encodeURIComponent(id)}`, { method: "PATCH", json: { settings, ...given(at) } });
/** Changes only these words of a profile (or whether it's the default), likewise: its settings and logs stay as the server has them. */
export const patchProfileWords = (id: string, words: Partial<Pick<Profile, "name" | "printer_id" | "paper_id" | "cutter_id" | "notes" | "default">> & { settings?: Partial<PrintSettings>; own?: Partial<Record<NumberGroup, "keep" | "follow">> }) =>
  api<Profile>(`/api/print/profiles/${encodeURIComponent(id)}`, { method: "PATCH", json: words });
/** Adds a calibration sheet to a profile's log (once per record id). */
export const addCalibration = (id: string, record: CalibrationRecord, at?: At) =>
  api<Profile>(`/api/print/profiles/${encodeURIComponent(id)}/calibration`, { method: "POST", json: { record, ...given(at) } });
const sheetAt = (id: string, record: string) => `/api/print/profiles/${encodeURIComponent(id)}/calibration/${encodeURIComponent(record)}`;
/** Leaves one sheet out of the average, or puts it back. */
export const skipCalibration = (id: string, record: string, skip: boolean) => api<Profile>(sheetAt(id, record), { method: "PUT", json: { skip } });
/** Takes one sheet out of the log. */
export const removeCalibration = (id: string, record: string) => api<Profile>(sheetAt(id, record), { method: "DELETE" });

/** Adds a cut test sheet to a profile's cut log (once per record id). */
export const addCut = (id: string, record: CutRecord, at?: At) => api<Profile>(`/api/print/profiles/${encodeURIComponent(id)}/cuts`, { method: "POST", json: { record, ...given(at) } });
const cutAt = (id: string, record: string) => `/api/print/profiles/${encodeURIComponent(id)}/cuts/${encodeURIComponent(record)}`;
/** Leaves a cut sheet out of the average, or puts it back. */
export const skipCut = (id: string, record: string, skip: boolean) => api<Profile>(cutAt(id, record), { method: "PUT", json: { skip } });
/** Takes a cut sheet out of the log. */
export const removeCut = (id: string, record: string) => api<Profile>(cutAt(id, record), { method: "DELETE" });
export const deleteProfile = (id: string) => api<{ deleted: string }>(`/api/print/profiles/${encodeURIComponent(id)}`, { method: "DELETE" });

// ── printers, papers and cutters, and the numbers that belong to them ─────

export type GearKind = "printer" | "paper" | "cutter";

/** What to choose in the computer's print dialog, in the owner's words. Yama only shows it. */
export interface Preset {
  id: string;
  /** The one to use; the others are alternatives. */
  chosen: boolean;
  name?: string;
  computer?: string;
  media?: string;
  icc?: string;
  quality?: string;
  feed?: string;
  thick?: boolean;
  drying?: string;
  colour_management?: string;
  scale?: string;
  notes?: string;
}

export interface GearItem {
  id: string;
  name: string;
  notes: string;
  profiles: { id: string; name: string }[];
}
export interface Paper extends GearItem {
  page: PageSize | null;
  page_w: number | null;
  page_h: number | null;
}
/** A day the owner calibrated the cutter's own Print & Cut in Silhouette Studio: cuts from before it aren't in the average. */
export interface StudioChange {
  id: string;
  date: string;
  time: string | null;
  note: string;
  after: string[];
}
export interface Cutter extends GearItem {
  offsets: Partial<Record<CutMat, Partial<PrintSettings>>>;
  cut_log: unknown;
  studio: StudioChange[];
  /** Mats with no cut test since it was last calibrated in Studio. */
  needs_test: CutMat[];
}
/** A printer with a paper: its back alignment by turn (core `sheetTurn`), colour, sheets and presets. */
export interface Setup {
  printer_id: string;
  paper_id: string;
  backs: Record<string, Partial<PrintSettings>>;
  colour: Partial<PrintSettings> | null;
  calibration_log: unknown;
  presets: Preset[];
}
/** A number that profiles sharing a printer, paper or cutter disagree on, for the owner to settle. */
export interface GearQuestion {
  what: NumberGroup;
  printer_id: string;
  paper_id: string;
  cutter_id: string;
  key: string;
  current: Partial<PrintSettings> | null;
  choices: { value: Partial<PrintSettings>; profiles: { id: string; name: string }[] }[];
}
export interface Gear {
  printers: GearItem[];
  papers: Paper[];
  cutters: Cutter[];
  setups: Setup[];
  cut_settings: { paper_id: string; cutter_id: string; value: Partial<PrintSettings> }[];
  questions: GearQuestion[];
  max: number;
}

export const gearKey = ["print-gear"] as const;
export const getGear = (signal?: AbortSignal) => api<Gear>("/api/print/gear", { signal });
const gearAt = (id: string) => `/api/print/gear/${encodeURIComponent(id)}`;
/** Make a printer, paper or cutter, or change what's given. */
export const putGear = (id: string, item: { kind?: GearKind; name?: string; notes?: string; page?: PageSize | null; page_w?: number; page_h?: number }) => api<Gear>(gearAt(id), { method: "PUT", json: item });
export const deleteGear = (id: string) => api<Gear>(gearAt(id), { method: "DELETE" });
/** Makes two of a kind one: `into` stays, with both ones' sheets. */
export const mergeGear = (id: string, into: string) => api<Gear>(`${gearAt(id)}/merge`, { method: "POST", json: { into } });
export const addStudio = (cutter: string, change: { id: string; date: string; time?: string; note?: string; after?: string[] }) => api<Gear>(`${gearAt(cutter)}/studio`, { method: "POST", json: change });
export const removeStudio = (cutter: string, change: string) => api<Gear>(`${gearAt(cutter)}/studio/${encodeURIComponent(change)}`, { method: "DELETE" });
/** Sets numbers on what they belong to; with `everyone`, every profile with it uses them; with `if_unset`, only where there are none. */
export const putNumbers = (n: Pick<GearQuestion, "what" | "printer_id" | "paper_id" | "cutter_id" | "key"> & { value: Partial<PrintSettings> | null; everyone?: boolean; if_unset?: boolean }) =>
  api<Gear>("/api/print/numbers", { method: "PUT", json: n });
export const putPreset = (id: string, preset: Record<string, unknown>) => api<Gear>(`/api/print/presets/${encodeURIComponent(id)}`, { method: "PUT", json: preset });
export const deletePreset = (id: string) => api<Gear>(`/api/print/presets/${encodeURIComponent(id)}`, { method: "DELETE" });

// ── the print log ───────────────────────────────────────────────────────────

/** "alignment": a duplex test sheet (the calibration sheet since 13 Dec 2026, the alignment test before). */
export type LogMode = "fronts" | "duplex" | "backs" | "alignment";
/** A cut tried on a print (8 Dec 2026): the cutting machine's settings, null when not noted, and whether it went through. */
export interface CutTry {
  id: string;
  at: string;
  material: string;
  depth: number | null;
  force: number | null;
  speed: number | null;
  passes: number | null;
  result: "through" | "partly" | "not_through";
  note: string;
}
export interface LogEntry {
  id: string;
  project_id: string | null;
  project_name: string;
  profile_name: string | null;
  mode: LogMode;
  sheets: number;
  cards: number;
  pages: string | null;
  dpi: number | null;
  printer: string;
  outcome: "good" | "reprint" | null;
  note: string;
  /** Cuts tried on it, oldest first. */
  cuts: CutTry[];
  printed_at: string;
}

/** A cut file on their computer whose Cut offset has changed since it was made. */
export interface OldCutFile {
  id: string;
  project_id: string;
  project_name: string;
  cutter: string | null;
  mat: CutMat;
  format: CutFormat;
  made_at: string;
  offset: Partial<PrintSettings>;
  now: Partial<PrintSettings>;
  /** The project keeps a Cut offset of its own, so a file made as it is would have the old one again. */
  own_offset?: boolean;
}
export type CutFormat = "studio3" | "dxf" | "svg";
/** Notes a cut file made from a project, once per id. */
export const putCutFile = (id: string, f: { project_id: string; profile_id: string; mat: CutMat; offset: Partial<PrintSettings>; format: CutFormat }) =>
  api<{ noted: string }>(`/api/print/cut-files/${encodeURIComponent(id)}`, { method: "PUT", json: f });
export const dropCutFile = (id: string) => api<{ deleted: string }>(`/api/print/cut-files/${encodeURIComponent(id)}`, { method: "DELETE" });

export const logKey = (project?: string) => ["print-log", project ?? "all"] as const;
/** A page of the log, newest first (`before`: the last page's `next`), and the whole log's print count and last print. */
export const listLog = (project?: string, signal?: AbortSignal, before?: string) => {
  const q = new URLSearchParams();
  if (project) q.set("project", project);
  if (before) q.set("before", before);
  return api<{ entries: LogEntry[]; next: string | null; printed: number; last_printed: string | null; old_cut_files?: OldCutFile[] }>(`/api/print/log${q.size ? `?${q}` : ""}`, { signal });
};
export const putLog = (
  id: string,
  entry: Partial<Omit<LogEntry, "id" | "printed_at" | "project_name" | "cuts">> & {
    project_name?: string;
    /** A cut tried: added, or put in place of the one with its id. */
    cut?: Omit<CutTry, "at">;
    /** A cut's id, to take it away. */
    remove_cut?: string;
  },
) =>
  api<LogEntry>(`/api/print/log/${encodeURIComponent(id)}`, { method: "PUT", json: entry });
export const deleteLog = (id: string) => api<{ deleted: string }>(`/api/print/log/${encodeURIComponent(id)}`, { method: "DELETE" });

export const getShared = (token: string, signal?: AbortSignal) => api<SharedProject>(`/api/public/print/${encodeURIComponent(token)}`, { signal });

export const defaultsKey = ["print-defaults"] as const;
export const getDefaults = (signal?: AbortSignal) => api<{ settings: unknown }>("/api/print/defaults", { signal });
export const putDefaults = (settings: unknown) => api<{ settings: unknown }>("/api/print/defaults", { method: "PUT", json: { settings } });

/** What Yama knows about a name (print.rs `resolve`). */
export interface Resolved {
  name: string;
  found: boolean;
  oracle_id?: string;
  card?: string;
  type?: string;
  mv?: number;
  colors?: string;
  layout?: string | null;
  token?: boolean;
  back_name?: string | null;
  printing?: { id: string; set: string; number: string } | null;
}

/** Names one lookup takes (print.rs MAX_RESOLVE). */
const RESOLVE_AT_ONCE = 1000;

/** What Yama knows about each name, a thousand at a time. */
export async function resolveCards(cards: { name: string; set?: string; number?: string }[]): Promise<{ cards: Resolved[] }> {
  const out: Resolved[] = [];
  for (let i = 0; i < cards.length; i += RESOLVE_AT_ONCE) {
    out.push(...(await api<{ cards: Resolved[] }>("/api/print/resolve", { method: "POST", json: { cards: cards.slice(i, i + RESOLVE_AT_ONCE) } })).cards);
  }
  return { cards: out };
}

/** One of a card's printings, for the picker. */
export interface Printing {
  id: string;
  set: string;
  set_name: string;
  number: string;
  released: string | null;
  image: string | null;
  back_image: string | null;
  digital: boolean;
  promo_types: string[];
  frame_effects: string[];
  border: string | null;
  full_art: boolean;
}

export const printingsKey = (oracleId: string) => ["print-printings", oracleId] as const;
export const getPrintings = (oracleId: string, signal?: AbortSignal) => api<{ printings: Printing[] }>(`/api/print/printings/${encodeURIComponent(oracleId)}`, { signal });

/** MPC Autofill's images for each name, best first. */
export interface MpcAnswer {
  cards: Record<string, MpcImage[]>;
  tokens?: Record<string, MpcImage[]>;
  cardbacks: MpcImage[];
  source: string;
  fetched_at: string;
}

/** MPC Autofill takes 1,224 different names in one search (server/src/mpc.rs). */
export const MPC_NAMES = 1224;

/** Every image MPC Autofill has of one name (up to 400), not its usual first 40: the picker's Show all. */
export const searchMpcWide = (name: string, token: boolean) => api<MpcAnswer>("/api/mpc/images", { method: "POST", json: { cards: token ? [] : [name], tokens: token ? [name] : [], wide: true } });
/** The usual answer holds at most this many images a name (server/src/mpc.rs `PER_CARD`). */
export const MPC_PER_CARD = 40;
export const searchMpc = (cards: string[], tokens: string[] = [], cardbacks = false) =>
  api<MpcAnswer>("/api/mpc/images", { method: "POST", json: { cards: cards.slice(0, MPC_NAMES), tokens: tokens.slice(0, Math.max(0, MPC_NAMES - cards.length)), cardbacks } });
