// Scanner v2's gallery (docs/scanner.md, "Scanner v2"): one 256-number vector per artwork face, made by
// the accurate v2 model from each clean Scryfall picture, int8 with a step per row, and a hub penalty
// per row. Every v2 tier (fast, balanced, accurate) searches this one gallery, so the scanner can ask
// the accurate model about a frame the fast one didn't settle without another download.
//
// The file (`.ygv2`, scanner-lab/v2/gallery.py), little-endian:
//   "YGV2", u32 header length, the header (UTF-8 JSON: version, dim, count, columns, rows), zero
//   padding to 4 bytes, float32 scale[count], float32 penalty[count], int8 q[count × dim].
// A row's score for an L2-normalised query e: (e · q_row) × scale_row − penalty_row, then each model's
// own calibration `[a, b]`: a × score + b, which puts it on the scale fuse.ts's thresholds read
// (ART_SURE, LEAD_MARGIN, the lead floors), calibrated on synthetic hold-out cards and training
// negatives (scanner-lab/v2/eval.py).

import type { Gallery } from "./gallery";
import { parseArts, type Art } from "./recognizer";
export { sha256Hex } from "./scanCache";

export interface GalleryV2 {
  arts: Art[];
  dim: number;
  count: number;
  q: Int8Array;
  scale: Float32Array;
  penalty: Float32Array;
}

/** Read a `.ygv2` file. Throws when it isn't one, or its parts don't add up. */
export function readGalleryV2(bytes: Uint8Array): GalleryV2 {
  const bad = () => new Error("The v2 art gallery isn't in a form the scanner reads");
  if (bytes.length < 8 || String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!) !== "YGV2") throw bad();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headLen = view.getUint32(4, true);
  if (8 + headLen > bytes.length) throw bad();
  const head = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + headLen))) as { version?: number; dim?: number; count?: number; columns?: string[]; rows?: unknown[][] };
  const { dim, count } = head;
  if (head.version !== 1 || typeof dim !== "number" || typeof count !== "number" || !Number.isInteger(dim) || !Number.isInteger(count) || dim <= 0 || count <= 0) throw bad();
  let p = 8 + headLen;
  p += (4 - (p % 4)) % 4;
  if (p + count * 8 + count * dim !== bytes.length) throw bad();
  // Copies, so the arrays are aligned whatever the file's buffer was.
  const floats = (at: number) => new Float32Array(bytes.slice(at, at + count * 4).buffer);
  const scale = floats(p);
  const penalty = floats(p + count * 4);
  for (let i = 0; i < count; i += 1) {
    if (!Number.isFinite(scale[i]) || !Number.isFinite(penalty[i])) throw bad();
  }
  const q = new Int8Array(bytes.slice(p + count * 8, p + count * 8 + count * dim).buffer);
  const arts = parseArts({ columns: head.columns ?? [], rows: head.rows ?? [] });
  if (arts.length !== count) throw bad();
  return { arts, dim, count, q, scale, penalty };
}

/** One row's raw score: (e · q_row) × scale_row − penalty_row. */
function rawScore(g: GalleryV2, e: Float32Array, row: number): number {
  const { q, dim } = g;
  const o = row * dim;
  let s = 0;
  for (let j = 0; j < dim; j += 1) s += e[j]! * q[o + j]!;
  return s * g.scale[row]! - g.penalty[row]!;
}

/**
 * The gallery searched as recognizer.ts searches any gallery, with one model's calibration
 * (`[a, b]`): `search(e, indices, k)` scores those rows against the embedding `e` (one row, `dim`
 * long), best first.
 */
export function galleryOfV2(g: GalleryV2, calibration: readonly [number, number] = [1, 0]): Gallery {
  const [a, b] = calibration;
  return {
    count: g.count,
    dim: g.dim,
    search(embeddings, indices, k) {
      if (embeddings.length < g.dim) throw new Error("The embedding is shorter than the v2 gallery's vectors");
      const raw = embeddings.length === g.dim ? embeddings : embeddings.subarray(0, g.dim);
      let normSq = 0;
      for (let j = 0; j < g.dim; j += 1) normSq += raw[j]! * raw[j]!;
      const norm = Math.sqrt(normSq);
      if (!Number.isFinite(norm) || norm === 0) return [];
      const e = Math.abs(norm - 1) <= 1e-4 ? raw : Float32Array.from(raw, (v) => v / norm);
      // A small sorted list of the best k: k is 5 to 20 here.
      const best: { index: number; score: number }[] = [];
      for (const index of indices) {
        if (index < 0 || index >= g.count) continue;
        const score = a * rawScore(g, e, index) + b;
        if (best.length < k) {
          best.push({ index, score });
          best.sort((x, y) => y.score - x.score);
        } else if (score > best[k - 1]!.score) {
          best[k - 1] = { index, score };
          best.sort((x, y) => y.score - x.score);
        }
      }
      return best;
    },
    row(index) {
      const out = new Float32Array(g.dim);
      const s = g.scale[index]!;
      for (let j = 0; j < g.dim; j += 1) out[j] = g.q[index * g.dim + j]! * s;
      return out;
    },
  };
}
