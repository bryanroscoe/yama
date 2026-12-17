// Global MPC Fill fallback gallery (.ympc): deduplicated int8 vectors with per-frame IVF-Flat
// clustering across MPC Fill's card catalog, searched on fallback when primary Scryfall +
// personal Tier-1 recognition didn't already settle the card. Zero images are stored or shipped.
//
// Binary layout (little-endian, version 1):
//   "YMPC" (4 B), u32 headLen, UTF-8 JSON header, 0-padding to 4 B,
//   followed for each IVF block by:
//     float32 centroids[k * dim]
//     uint32  offsets[k + 1]   (offsets[0] == 0, offsets[k] == rows)
//     uint32  cardIdx[rows]
//     float32 scale[rows]
//     float32 penalty[rows]
//     int8    q[rows * dim]
//     0-padding to 4 B.

export interface MpcGalleryCard {
  name: string;
  id: string;
  set: string;
  number: string;
}

export interface MpcGalleryBlock {
  frame: number;
  k: number;
  rows: number;
  baseRow: number;
  centroids: Float32Array;
  offsets: Uint32Array;
  cardIdx: Uint32Array;
  scale: Float32Array;
  penalty: Float32Array;
  q: Int8Array;
}

export interface MpcGallery {
  model: string;
  dim: number;
  count: number;
  frameNames: string[];
  nProbe: number;
  cards: MpcGalleryCard[];
  blocks: MpcGalleryBlock[];
}

export interface MpcGalleryHit extends MpcGalleryCard {
  cardIdx: number;
  rowIndex: number;
  score: number;
}

interface RawHeader {
  version?: unknown;
  model?: unknown;
  dim?: unknown;
  count?: unknown;
  frame_names?: unknown;
  n_probe?: unknown;
  cards?: unknown;
  ivf?: unknown;
}

const MAX_GALLERY_BYTES = 192 * 1024 * 1024;
const MAX_GALLERY_HEADER_BYTES = 64 * 1024 * 1024;
const MAX_GALLERY_DIM = 512;
const MAX_GALLERY_FRAMES = 16;
const MAX_GALLERY_N_PROBE = 256;
const MAX_GALLERY_K = 4096;
const MAX_GALLERY_SCALE = 0.02;
const MIN_GALLERY_PENALTY = 0.0;
const MAX_GALLERY_PENALTY = 0.50;

/** Parse a `.ympc` global MPC gallery buffer. Throws on any format, alignment, or size error. */
export function readMpcGallery(bytes: Uint8Array): MpcGallery {
  const bad = (why = "The global MPC art gallery isn't in a form the scanner reads") => new Error(why);
  if (bytes.length < 8 || bytes.length > MAX_GALLERY_BYTES || String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!) !== "YMPC") throw bad();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headLen = view.getUint32(4, true);
  if (headLen < 2 || headLen > MAX_GALLERY_HEADER_BYTES || 8 + headLen > bytes.length) throw bad();
  const head = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + headLen))) as RawHeader;
  const { version, model, dim, count, frame_names: frameNames, n_probe: nProbe, cards: rawCards, ivf } = head;
  if (
    version !== 1 ||
    typeof model !== "string" ||
    !model ||
    typeof dim !== "number" ||
    !Number.isInteger(dim) ||
    dim <= 0 ||
    dim > MAX_GALLERY_DIM ||
    typeof count !== "number" ||
    !Number.isInteger(count) ||
    count <= 0 ||
    !Array.isArray(frameNames) ||
    frameNames.length === 0 ||
    frameNames.length > MAX_GALLERY_FRAMES ||
    !frameNames.every((f): f is string => typeof f === "string" && f.trim().length > 0) ||
    typeof nProbe !== "number" ||
    !Number.isInteger(nProbe) ||
    nProbe <= 0 ||
    nProbe > MAX_GALLERY_N_PROBE ||
    !Array.isArray(rawCards) ||
    rawCards.length === 0 ||
    !Array.isArray(ivf) ||
    ivf.length === 0 ||
    ivf.length > frameNames.length
  ) {
    throw bad();
  }
  const cards: MpcGalleryCard[] = rawCards.map((c) => {
    if (!Array.isArray(c) || c.length < 4 || typeof c[0] !== "string" || typeof c[1] !== "string") throw bad();
    const name = c[0].trim();
    const id = c[1].trim();
    if (!name || !id) throw bad();
    return {
      name: c[0],
      id: c[1],
      set: String(c[2] ?? ""),
      number: String(c[3] ?? ""),
    };
  });

  let p = 8 + headLen;
  p += (4 - (p % 4)) % 4;
  if (p > bytes.length) throw bad();
  let totalRows = 0;
  const blocks: MpcGalleryBlock[] = [];
  const alignedView = <T extends ArrayBufferView>(
    Ctor: new (buf: ArrayBufferLike, byteOffset: number, len: number) => T,
    countElems: number,
    byteLen: number,
  ): T => {
    const absOff = bytes.byteOffset + p;
    if (absOff % 4 === 0) return new Ctor(bytes.buffer, absOff, countElems);
    return new Ctor(bytes.slice(p, p + byteLen).buffer, 0, countElems);
  };
  const seenFrames = new Set<number>();

  for (const rawBlock of ivf) {
    if (!rawBlock || typeof rawBlock !== "object") throw bad();
    const { frame, k, rows } = rawBlock as { frame?: unknown; k?: unknown; rows?: unknown };
    if (
      typeof frame !== "number" ||
      !Number.isInteger(frame) ||
      frame < 0 ||
      frame >= frameNames.length ||
      seenFrames.has(frame) ||
      typeof k !== "number" ||
      !Number.isInteger(k) ||
      k <= 0 ||
      k > MAX_GALLERY_K ||
      typeof rows !== "number" ||
      !Number.isInteger(rows) ||
      rows <= 0
    ) {
      throw bad();
    }
    seenFrames.add(frame);
    const need = k * dim * 4 + (k + 1) * 4 + rows * 12 + rows * dim;
    if (!Number.isSafeInteger(need) || p + need > bytes.length) throw bad();

    const centroids = alignedView(Float32Array, k * dim, k * dim * 4);
    p += k * dim * 4;
    const offsets = alignedView(Uint32Array, k + 1, (k + 1) * 4);
    p += (k + 1) * 4;
    const cardIdx = alignedView(Uint32Array, rows, rows * 4);
    p += rows * 4;
    const scale = alignedView(Float32Array, rows, rows * 4);
    p += rows * 4;
    const penalty = alignedView(Float32Array, rows, rows * 4);
    p += rows * 4;
    const q = new Int8Array(bytes.buffer, bytes.byteOffset + p, rows * dim);
    p += rows * dim;
    p += (4 - (p % 4)) % 4;
    if (p > bytes.length) throw bad();

    if (offsets[0] !== 0 || offsets[k] !== rows) throw bad();
    for (let i = 0; i < k; i += 1) {
      if (offsets[i]! > offsets[i + 1]!) throw bad();
    }
    for (let c = 0; c < k; c += 1) {
      let normSq = 0;
      const base = c * dim;
      for (let j = 0; j < dim; j += 1) {
        const v = centroids[base + j]!;
        if (!Number.isFinite(v)) throw bad();
        normSq += v * v;
      }
      const norm = Math.sqrt(normSq);
      if (norm < 0.9 || norm > 1.1) throw bad();
    }
    for (let i = 0; i < rows; i += 1) {
      const sc = scale[i]!;
      const pen = penalty[i]!;
      if (
        cardIdx[i]! >= cards.length ||
        !Number.isFinite(sc) ||
        sc < 0 ||
        sc > MAX_GALLERY_SCALE ||
        !Number.isFinite(pen) ||
        pen < MIN_GALLERY_PENALTY ||
        pen > MAX_GALLERY_PENALTY
      ) {
        throw bad();
      }
      let rowNormSq = 0;
      const rowBase = i * dim;
      for (let j = 0; j < dim; j += 1) {
        const v = q[rowBase + j]! * sc;
        rowNormSq += v * v;
      }
      if (!Number.isFinite(rowNormSq) || rowNormSq < 0.75 || rowNormSq > 1.25) throw bad();
    }
    blocks.push({ frame, k, rows, baseRow: totalRows, centroids, offsets, cardIdx, scale, penalty, q });
    totalRows += rows;
  }

  if (totalRows !== count || p !== bytes.length) throw bad();
  return { model, dim, count, frameNames, nProbe, cards, blocks };
}

/**
 * Search the global MPC Fill IVF gallery against a bundle embedder's `[frames, dim]` output,
 * returning at most one best-scoring row per distinct card, best first. Skips frames missing or
 * unembedded (zero vector) in `embeddings`.
 */
export function searchMpcGallery(
  gallery: MpcGallery,
  embeddings: Float32Array,
  bundleFrameNames: readonly string[],
  k = 5,
): MpcGalleryHit[] {
  const { dim, nProbe, cards, blocks } = gallery;
  const bestByCard = new Map<number, { row: number; score: number }>();

  for (const block of blocks) {
    if (block.rows === 0) continue;
    const frameName = gallery.frameNames[block.frame];
    const fi = frameName ? bundleFrameNames.indexOf(frameName) : -1;
    if (fi < 0 || (fi + 1) * dim > embeddings.length) continue;

    const raw = embeddings.subarray(fi * dim, (fi + 1) * dim);
    let normSq = 0;
    for (let j = 0; j < dim; j += 1) normSq += raw[j]! * raw[j]!;
    const norm = Math.sqrt(normSq);
    // An unembedded cascade cut comes back as all zeros: skip it.
    if (!Number.isFinite(norm) || norm < 0.5) continue;
    const e = Math.abs(norm - 1) <= 1e-4 ? raw : Float32Array.from(raw, (v) => v / norm);

    // Pick top nProbe IVF centroids for this frame.
    const probeCount = Math.min(nProbe, block.k);
    const topClusters: { cluster: number; sim: number }[] = [];
    for (let c = 0; c < block.k; c += 1) {
      const off = c * dim;
      let sim = 0;
      for (let j = 0; j < dim; j += 1) sim += e[j]! * block.centroids[off + j]!;
      if (topClusters.length < probeCount) {
        topClusters.push({ cluster: c, sim });
        if (topClusters.length === probeCount) topClusters.sort((a, b) => b.sim - a.sim);
      } else if (sim > topClusters[probeCount - 1]!.sim) {
        topClusters[probeCount - 1] = { cluster: c, sim };
        topClusters.sort((a, b) => b.sim - a.sim);
      }
    }

    for (const { cluster } of topClusters) {
      const start = block.offsets[cluster]!;
      const end = block.offsets[cluster + 1]!;
      for (let r = start; r < end; r += 1) {
        const qOff = r * dim;
        let dot = 0;
        for (let j = 0; j < dim; j += 1) dot += e[j]! * block.q[qOff + j]!;
        const score = dot * block.scale[r]! - block.penalty[r]!;
        const cid = block.cardIdx[r]!;
        const prev = bestByCard.get(cid);
        if (!prev || score > prev.score) {
          bestByCard.set(cid, { row: block.baseRow + r, score });
        }
      }
    }
  }

  return [...bestByCard.entries()]
    .sort((a, b) => b[1].score - a[1].score)
    .slice(0, k)
    .map(([cardIdx, { row, score }]) => ({
      cardIdx,
      rowIndex: row,
      score,
      ...cards[cardIdx]!,
    }));
}
