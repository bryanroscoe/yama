// MPC proxies the scanner knows by their art (docs/plans/proxy-scanning.md, "MPC proxies"): the
// MPC Autofill images a person put in their own print projects (`GET /api/scan/mpc-supplement`,
// theirs only) and MPC Autofill's card backs (`GET /api/scan/mpc-backs`). The server embeds each
// image's art box with the bundle's own embedding graph (server/src/scan_mpc.rs), so a row scores
// against the phone's query exactly as a gallery row does. No image is kept anywhere; the sheet
// shows MPC Autofill's own thumbnail.

import { fromBase64, galleryOf, type Gallery } from "./gallery";
import type { Art } from "./recognizer";

/** What the scanner knows of an MPC image a match came from. */
export interface MpcMeta {
  driveId: string;
  /** "card": a face from the person's own print projects; "back": a card back. */
  kind: "card" | "back";
  /** The card's name (a face's), or MPC Autofill's name for a card back. */
  name: string;
  /** Who made it (MPC Autofill's source). */
  source: string;
  tags: string[];
}

/** MPC rows and their gallery, scored like the bundle's (`gallery.ts`). */
export interface MpcSet {
  arts: (Art & { mpc: MpcMeta })[];
  gallery: Gallery;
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

/**
 * A card back is said to be an MPC one at this score or more, and this far ahead of the best card
 * art (a face-down card's art reads score about 0.3 to 0.5 against cards; right answers 0.8 to 0.99).
 */
export const MPC_BACK_FLOOR = 0.75;
export const MPC_BACK_LEAD = 0.05;

/**
 * The server's MPC answer as rows the recognizer scores, or null when it has none or isn't for this
 * bundle's frames. `kind` keeps only the faces or only the backs. A row whose frame the bundle
 * doesn't cut is left out.
 */
export function parseMpc(json: unknown, frameNames: readonly string[], kind: "card" | "back"): MpcSet | null {
  const s = json as { dim?: number; columns?: string[]; rows?: unknown[][]; frames?: string[]; vectors?: string };
  if (!s || typeof s !== "object" || typeof s.dim !== "number" || !Array.isArray(s.columns) || !Array.isArray(s.rows) || !Array.isArray(s.frames) || typeof s.vectors !== "string") return null;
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
  return { arts, gallery: galleryOf(vectors, Int32Array.from(frame), new Float32Array(keep.length), dim) };
}

/** Every index from 0 to n − 1. */
function* upTo(n: number): Generator<number> {
  for (let i = 0; i < n; i += 1) yield i;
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
