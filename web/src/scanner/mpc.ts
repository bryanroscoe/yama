// MPC proxies the scanner knows by their art (docs/plans/proxy-scanning.md, "MPC proxies"): the
// MPC Autofill images a person put in their own print projects (`GET /api/scan/mpc-supplement`,
// theirs only) and MPC Autofill's card backs (`GET /api/scan/mpc-backs`). The server embeds each
// image's art box with the bundle's own embedding graph (server/src/scan_mpc.rs), so a row scores
// against the phone's query exactly as a gallery row does. No image is kept anywhere; the sheet
// shows MPC Autofill's own thumbnail.

import { fromBase64, galleryOf, type Gallery } from "./gallery";
import type { Art, ArtMatch } from "./recognizer";

/** What the scanner knows of an MPC image a match came from. */
export interface MpcMeta {
  driveId: string;
  /** "card": a face from the person's own print projects (or global catalog); "back": a card back. */
  kind: "card" | "back";
  /** The card's name (a face's), or MPC Autofill's name for a card back. */
  name: string;
  /** Who made it (MPC Autofill's source, or custom card name). */
  source: string;
  tags: string[];
  /** True when matched from the global deduplicated MPC Fill fallback gallery (.ympc). */
  global?: boolean;
}

/** MPC rows and their gallery, scored like the bundle's (`gallery.ts`). */
export interface MpcSet {
  /** The embedding model the server made its vectors with (`<bundle version>/embed`): the recognizer takes it only for the same model. */
  model: string;
  arts: (Art & { mpc: MpcMeta })[];
  gallery: Gallery;
  /** Distinct bundle frame indices used by rows in this set, so cascade stage 1 embeds them too. */
  frameIndices?: readonly number[];
}

/** A card back matched by its art: MPC Autofill's, or one the person's projects use. */
export interface MpcBackMatch {
  driveId: string;
  name: string;
  source: string;
  score: number;
}

/**
 * Match indices of MPC rows start here, past any gallery or supplement row, so an MPC match is never
 * taken for a gallery artwork (the look's kept frames, the set lock's pool).
 */
export const MPC_INDEX = 10_000_000;
/** Match indices of global MPC Fill fallback rows start here, above personal MPC rows. */
export const GLOBAL_MPC_INDEX = 20_000_000;
/** Minimum calibrated score for global MPC Fill fallback matches to compete. */
export const GLOBAL_MPC_FLOOR = 0.68;

/**
 * A card back is said to be an MPC one at this score or more, and this far ahead of the best card
 * art (a face-down card's art reads score about 0.3 to 0.5 against cards; right answers 0.8 to 0.99).
 */
export const MPC_BACK_FLOOR = 0.75;
export const MPC_BACK_LEAD = 0.05;

/**
 * A personal MPC face's art is taken for the card only when no real printing's art comes close: a
 * genuine gallery match at GENUINE_CLOSE or more, or within GENUINE_MARGIN of the MPC match, is the
 * same art as a real card, and with the finish at Regular that card is what's in hand.
 */
export const GENUINE_CLOSE = 0.65;
export const GENUINE_MARGIN = 0.1;

/** The gallery an MPC answer must match to be scored beside it: the bundle's embedding model, and its vectors' size. */
export interface MpcExpect {
  /** The server's name for the bundle's embedding (`<bundle version>/embed`). */
  model?: string;
  dim?: number;
}

/** The model key the server names an MPC answer's vectors by, for a bundle version (server/src/scan_mpc.rs `model_version`). */
export const mpcModel = (bundleVersion: string) => `${bundleVersion}/embed`;

/**
 * The server's MPC answer as rows the recognizer scores, or null when it has none or isn't for this
 * bundle's frames. `kind` keeps only the faces or only the backs. A row whose frame the bundle
 * doesn't cut is left out. With `expect`, an answer for another embedding model or of another
 * vector size than the loaded gallery's is refused (null): its scores would mean nothing here.
 */
export function parseMpc(json: unknown, frameNames: readonly string[], kind: "card" | "back", expect: MpcExpect = {}): MpcSet | null {
  const s = json as { model?: string; dim?: number; columns?: string[]; rows?: unknown[][]; frames?: string[]; vectors?: string };
  if (!s || typeof s !== "object" || typeof s.model !== "string" || !s.model || typeof s.dim !== "number" || !Array.isArray(s.columns) || !Array.isArray(s.rows) || !Array.isArray(s.frames) || typeof s.vectors !== "string") return null;
  if (expect.model !== undefined && s.model !== expect.model) return null;
  if (expect.dim !== undefined && s.dim !== expect.dim) return null;
  if (!Number.isInteger(s.dim) || s.dim <= 0) return null;
  const { dim, columns, rows, frames } = s;
  if (rows.length === 0 || frames.length !== rows.length) return null;
  const at = (name: string) => columns.indexOf(name);
  const col = { id: at("drive_id"), name: at("name"), source: at("source"), tags: at("tags"), kind: at("kind"), printing: at("id"), set: at("set"), number: at("number") };
  const bytes = fromBase64(s.vectors);
  const all = new Uint16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 2));
  if (all.length !== rows.length * dim) return null;
  const arts: MpcSet["arts"] = [];
  const keep: number[] = [];
  const frame: number[] = [];
  rows.forEach((r, i) => {
    const str = (c: number) => (c >= 0 && typeof r[c] === "string" ? (r[c] as string) : "");
    // (The card backs' answer has no kind: every row is a back.)
    const rowKind = col.kind >= 0 && r[col.kind] === "card" ? "card" : "back";
    if (rowKind !== kind) return;
    const f = frameNames.indexOf(frames[i] ?? "modern");
    const fi = f >= 0 ? f : frameNames.indexOf("modern");
    if (fi < 0) return;
    const printing = str(col.printing);
    // A face is filed as a printing of its card: one the server couldn't name can't be.
    if (kind === "card" && !printing) return;
    const tags = col.tags >= 0 && Array.isArray(r[col.tags]) ? (r[col.tags] as unknown[]).filter((t): t is string => typeof t === "string") : [];
    const mpc: MpcMeta = { driveId: str(col.id), kind, name: str(col.name), source: str(col.source), tags };
    arts.push({ id: printing, name: kind === "card" ? mpc.name : "MPC card back", set: str(col.set), number: str(col.number), illustrationId: null, layout: "normal", printings: 1, mpc });
    keep.push(i);
    frame.push(fi);
  });
  if (arts.length === 0) return null;
  const vectors = new Uint16Array(keep.length * dim);
  keep.forEach((i, k) => vectors.set(all.subarray(i * dim, (i + 1) * dim), k * dim));
  return { model: s.model, arts, gallery: galleryOf(vectors, Int32Array.from(frame), new Float32Array(keep.length), dim), frameIndices: [...new Set(frame)] };
}

/** Every index from 0 to n − 1. */
function* upTo(n: number): Generator<number> {
  for (let i = 0; i < n; i += 1) yield i;
}

/**
 * Whether an MPC face's match is art no real printing has: no genuine match (`genuine`, the best
 * gallery or supplement score of the same read) at GENUINE_CLOSE or within GENUINE_MARGIN of it.
 */
export function distinctArt(score: number, genuine: number | undefined): boolean {
  if (genuine === undefined) return true;
  return genuine < GENUINE_CLOSE && score - genuine > GENUINE_MARGIN;
}

/** Whether two names are the same card's (a double-faced card's name or either face's), ignoring case. */
function sameCardName(a: string, b: string): boolean {
  const faces = (n: string) => [n, ...n.split(" // ")].map((x) => x.trim().toLowerCase());
  const fa = faces(a);
  return faces(b).some((x) => fa.includes(x));
}

/**
 * The match a found card is named by. An MPC face from the person's own projects is taken as one
 * (a proxy) only with the finish at Proxy, or when its art is distinct from every real printing's;
 * otherwise the best genuine match is (or, none listed, the same match as a real card's), so a real
 * card with the same art as a proxy the person printed is never filed as a proxy by itself, and its
 * collector line is read as any card's.
 *
 * `titled`: the card's title read confirmed the MPC face's card. Its identity then stands: only a
 * genuine match of the same card replaces it, never another card's whose art merely came close
 * (review of #285); with none, it's the same match as a real card's, its printing worked out as any
 * card's.
 */
export function regularTop<T extends ArtMatch>(top: T, matches: readonly T[], proxyFinish: boolean, titled = false): T {
  if (!top.mpc || proxyFinish) return top;
  const genuines = matches.filter((m) => !m.mpc).sort((a, b) => b.score - a.score);
  // Global MPC Fill gallery hits never force proxy finish or skip printing verification outside Proxy mode.
  if (!top.mpc.global && distinctArt(top.score, top.genuine ?? genuines[0]?.score)) return top;
  const genuine = titled ? genuines.find((m) => sameCardName(m.name, top.name)) : genuines[0];
  if (genuine) return genuine;
  const { mpc: _mpc, genuine: _genuine, ...plain } = top;
  return plain as T;
}

/**
 * Whether a read is of an MPC proxy's card back known by its art (`Recognition.mpcBack`, sure by
 * MPC_BACK_FLOOR and ahead of every card's art). It comes first, before a held card's reads, and
 * wins over the standard back's colour test (`Recognition.back`, cardBack.ts) when both fire: a
 * vector match to one known back is the surer reading than a colour heuristic.
 */
export function mpcBackWins(r: { mpcBack?: MpcBackMatch; back?: boolean; quad?: unknown }): boolean {
  return !!r.mpcBack && !!r.quad;
}

/** The person's MPC faces best first for an embedding, as art matches numbered from `base`. */
export function mpcMatches(set: MpcSet | null, embedding: Float32Array, k: number, base = MPC_INDEX): (Art & { mpc: MpcMeta; index: number; score: number })[] {
  if (!set) return [];
  return set.gallery.search(embedding, upTo(set.gallery.count), k).flatMap(({ index, score }) => (set.arts[index] ? [{ ...set.arts[index]!, index: base + index, score }] : []));
}

/**
 * The card back this embedding is, among `sets`, when it's sure: at least MPC_BACK_FLOOR and
 * MPC_BACK_LEAD ahead of `against` (the best card art's score). Null otherwise.
 */
export function mpcBackOf(sets: readonly (MpcSet | null)[], embedding: Float32Array, against: number): MpcBackMatch | null {
  let best: MpcBackMatch | null = null;
  for (const set of sets) {
    if (!set) continue;
    const [top] = set.gallery.search(embedding, upTo(set.gallery.count), 1);
    const art = top ? set.arts[top.index] : undefined;
    if (top && art && (!best || top.score > best.score)) best = { driveId: art.mpc.driveId, name: art.mpc.name, source: art.mpc.source, score: top.score };
  }
  return best && best.score >= MPC_BACK_FLOOR && best.score >= against + MPC_BACK_LEAD ? best : null;
}

/** The person's own MPC images, from the server: null offline, signed out or on a failure (no MPC faces then). */
export async function personalMpc(fetchJson: (path: string) => Promise<unknown>): Promise<unknown> {
  try {
    return await fetchJson("/api/scan/mpc-supplement");
  } catch {
    return null;
  }
}

/** The waits between asks while some of the person's MPC images are still being made (the server embeds them in the background). */
export const MPC_POLL_MS = [3000, 5000, 8000, 12000, 15000, 15000];

function pendingOf(personal: unknown): number {
  const p = personal && typeof personal === "object" ? (personal as { pending?: unknown }).pending : undefined;
  return typeof p === "number" && Number.isFinite(p) ? p : 0;
}

/**
 * The person's own MPC images, followed while the server is still making some: `deliver` gets the
 * first answer, then each changed one, asked again after each of `delays` while the last answer
 * said some were pending; it stops once none are, or the waits run out. A failed ask on the way
 * (offline a moment) only waits for the next. The returned stop ends it at once: no ask after it,
 * and an answer already on its way is dropped.
 */
export function followPersonalMpc(fetchJson: (path: string) => Promise<unknown>, deliver: (personal: unknown) => void, delays: readonly number[] = MPC_POLL_MS): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let last = "";
  let waiting = 0;
  let asked = 0;
  const ask = async () => {
    timer = null;
    const personal = await personalMpc(fetchJson);
    if (stopped) return;
    if (personal) {
      const text = JSON.stringify(personal);
      if (text !== last) {
        last = text;
        deliver(personal);
      }
      waiting = pendingOf(personal);
    }
    const wait = delays[asked];
    asked += 1;
    if (waiting > 0 && wait !== undefined) timer = setTimeout(() => void ask(), wait);
  };
  void ask();
  return () => {
    stopped = true;
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
}
