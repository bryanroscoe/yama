// Several views of one card read as one (Dec 2026 glare audit): when consecutive frames of the same
// card, tilted a little differently, each fail to settle it, the mean of their art embeddings is
// searched too. Glare moves as the card tilts, so the views together see more of the art than any
// one of them. Offline on 779 real same-card pairs this named 2 of the 9 pairs where both frames
// failed, with no card named wrongly. Averaging a clean view (one that settles by itself) with a
// glary one hurt hard pairs badly, so a frame that settles by itself clears what's kept and the
// mean is only ever of frames that each failed. The mean is held to the same lock rules as one
// frame (ScannerView), and here to one more: its best card must be among every view's own matches.

import type { Quad } from "./types";

/** The mean is searched once this many views of the card have failed... */
export const VIEW_MIN = 3;
/** ...over at most this many, the latest. */
export const VIEW_MAX = 5;
/** Views of one card: the outline's centre moved at most this share of its size from the last view... */
const TRACK_MOVE = 0.25;
/** ...and its size changed by at most this ratio. */
const TRACK_SIZE = 1.33;

/** One frame's art read: where the card was, its embedding (`rows` × `dim`, one row per frame cut), and the cards its matches named. */
export interface ArtView {
  quad: Quad;
  vector: Float32Array;
  rows: number;
  dim: number;
  names: readonly string[];
}

const centre = (q: Quad): [number, number] => [(q[0][0] + q[1][0] + q[2][0] + q[3][0]) / 4, (q[0][1] + q[1][1] + q[2][1] + q[3][1]) / 4];
const size = (q: Quad) => Math.max(1, Math.hypot(q[0][0] - q[2][0], q[0][1] - q[2][1]), Math.hypot(q[1][0] - q[3][0], q[1][1] - q[3][1]));

/** Whether two outlines are the same card where it lies (tilted a little, moved a little), not another card. */
export function sameTrack(a: Quad, b: Quad): boolean {
  const [ax, ay] = centre(a);
  const [bx, by] = centre(b);
  const sa = size(a);
  const sb = size(b);
  const ratio = Math.max(sa, sb) / Math.min(sa, sb);
  return Math.hypot(ax - bx, ay - by) <= TRACK_MOVE * Math.max(sa, sb) && ratio <= TRACK_SIZE;
}

/** Whether two outlines of one card start from the same corner (read the same way up): their first corners nearer than their opposite ones. */
export function sameWayUp(a: Quad, b: Quad): boolean {
  return Math.hypot(a[0][0] - b[0][0], a[0][1] - b[0][1]) < Math.hypot(a[0][0] - b[2][0], a[0][1] - b[2][1]);
}

/**
 * The mean of these embeddings, row by row: each row L2-normalised first, rows a view left empty
 * (a cut it didn't embed) left out, and the mean normalised again. Rows empty in every view stay empty.
 */
export function meanEmbedding(views: readonly Pick<ArtView, "vector" | "rows" | "dim">[]): Float32Array {
  const { rows, dim } = views[0]!;
  const out = new Float32Array(rows * dim);
  for (let r = 0; r < rows; r += 1) {
    const at = r * dim;
    for (const v of views) {
      let n = 0;
      for (let i = 0; i < dim; i += 1) n += v.vector[at + i]! ** 2;
      if (!(n > 0)) continue;
      const k = 1 / Math.sqrt(n);
      for (let i = 0; i < dim; i += 1) out[at + i]! += v.vector[at + i]! * k;
    }
    let n = 0;
    for (let i = 0; i < dim; i += 1) n += out[at + i]! ** 2;
    if (!(n > 0)) continue;
    const k = 1 / Math.sqrt(n);
    for (let i = 0; i < dim; i += 1) out[at + i]! *= k;
  }
  return out;
}

/**
 * The views kept of the card being read, frame by frame. `add` a view that failed to settle the
 * card: the views to average (VIEW_MIN to VIEW_MAX of the latest, all of one outline track and one
 * embedding shape), or null. `clear` on a frame that settles by itself, no card, another card, or a
 * card taken: what's kept is forgotten.
 */
export class ViewMemory {
  private views: ArtView[] = [];

  add(view: ArtView): ArtView[] | null {
    const last = this.views[this.views.length - 1];
    // (Read the other way up, its corners start from the other end: another view, not this one's.)
    if (last && (!sameTrack(last.quad, view.quad) || !sameWayUp(last.quad, view.quad) || last.rows !== view.rows || last.dim !== view.dim)) this.views = [];
    this.views.push(view);
    if (this.views.length > VIEW_MAX) this.views.shift();
    return this.views.length >= VIEW_MIN ? [...this.views] : null;
  }

  clear(): void {
    this.views = [];
  }

  get size(): number {
    return this.views.length;
  }
}

/** Whether every view's own matches name this card (`same` compares card names): the views agree on it. */
export function viewsAgree(name: string, views: readonly Pick<ArtView, "names">[], same: (a: string, b: string) => boolean): boolean {
  return views.length > 0 && views.every((v) => v.names.some((n) => same(n, name)));
}
