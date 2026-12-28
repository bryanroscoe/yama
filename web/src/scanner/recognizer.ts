// Card recognition by artwork: find the card anywhere in a frame, then match its art against
// one vector per Scryfall illustration. Runs the three graphs of a ManaVault/oracle scanner
// bundle (MPL-2.0 weights, served by our server: see server/src/scan_bundle.rs). The glue is
// our own; docs/scanner.md has the measurements and the licence notes.
//
//   frame ─▶ detector on the middle square ─▶ detector again on a window around the card
//         ─▶ embed (the graph warps the card itself) ─▶ search ─▶ top 5 illustrations
//
// The onnxruntime namespace is passed in, so the web worker and the Node eval share this file.

import { isCardBack } from "./cardBack";
import { artGlareRead, type GlareRead } from "./glare";
import { cardSheen, type Sheen } from "./foil";
import { cardShaped } from "./cardShape";
import { ART_SURE, artLead, LEAD_MARGIN, leads, PROXY_LEAD_FLOOR, sameCard } from "./fuse";
import { meanEmbedding, ViewMemory, viewsAgree } from "./views";
import { cardThumb, frameSharpness } from "./gateFrame";
import { halfTurn } from "./image";
import { fromBase64, galleryOf, readGallery, upTo, type Gallery } from "./gallery";
import { GLOBAL_MPC_FLOOR, GLOBAL_MPC_INDEX, mpcBackOf, mpcMatches, type MpcBackMatch, type MpcMeta, type MpcSet } from "./mpc";
import { searchMpcGallery, type MpcGallery } from "./mpcGallery";
import type { Point, Quad, RgbaImage } from "./types";
import { textured } from "./accel";
import { galleryOfV2, type GalleryV2 } from "./galleryV2";
import { WHOLE, wholeCard } from "./warp";

/** `manifest.constants` of the bundle. */
export interface BundleConstants {
  /** Side of the first detector window, in frame pixels. */
  scene: number;
  /** Side of the detector's input. */
  det_input: number;
  /** Views the detector votes over; its `up` output sums one unit vector per view. */
  rotations: number;
  /** Share of the second window the card's long side should fill. */
  refine_fill: number;
  refine_min_side: number;
  card_aspect: number;
  /** The embed graph's frame cuts, in its output's row order ("modern", "old", …). */
  frame_names?: string[];
}

/** One gallery illustration, in gallery order. */
export interface Art {
  /** Scryfall ID of a printing with this art; a back face is `<id>-1`. */
  id: string;
  name: string;
  set: string;
  number: string;
  illustrationId: string | null;
  layout: string;
  /** Printings that share this art, all languages (from the bundle). */
  printings: number;
  /**
   * An MPC image from the person's own print projects (mpc.ts): `id` is then the printing it's filed
   * as (the newest English printing of its card), and its art is the image's, not that printing's.
   */
  mpc?: MpcMeta;
}

export interface ArtMatch extends Art {
  index: number;
  /** Cosine similarity less the bundle's frame and hub penalties. Right answers score about 0.8 to 0.99. */
  score: number;
  /**
   * An MPC face's (`mpc`) only: the best genuine match's score in the same read (gallery or
   * supplement), so a proxy's art is told from a real card's with the same art (mpc.ts `regularTop`).
   */
  genuine?: number;
}

export interface Recognition {
  /** The card's corners in frame pixels, top-left first as printed, or null when no card is in view. */
  quad: Quad | null;
  /** Share of the detector's views that agreed on the card's top (0 to 1). */
  upright: number;
  /** Best first. Empty when no card is in view. */
  matches: ArtMatch[];
  /**
   * With a pool set (the set lock): the best matches among the pool's artworks only, best first.
   * Scored exactly as `matches` are, so the two compare directly.
   */
  pool?: ArtMatch[];
  /** The card in view looks like a standard card back (cardBack.ts): it's face down. */
  back?: boolean;
  /**
   * The share of the card's art blown out by glare (glare.ts), at the corners the art was read at.
   * Measured here, on the frame itself: the frame's pixels are handed to the worker, so the page
   * can't read them after the call. With a card only.
   */
  glare?: number;
  /** Of `glare`: the share hazed rather than clipped, and the art's quarter with the most (glare.ts GlareRead). */
  haze?: number;
  glareCorner?: 0 | 1 | 2 | 3;
  /**
   * Consecutive views of this card that each failed to settle it, read as one (views.ts): the mean
   * of their art embeddings searched, when its best card is among every view's matches. Absent
   * otherwise (and always with the set lock). `n`: how many views.
   */
  views?: { matches: ArtMatch[]; n: number };
  /** The sheen of the card's text box (foil.ts), measured here for the same reason. With a card only. */
  sheen?: Sheen;
  /**
   * False when the outline isn't card-shaped (cardShape.ts: a column of overlapping cards, a sliver,
   * a card tilted far enough to look square): its art match may not name the card by itself, though
   * the card is still in view (its holds stand, its title may be read). Absent when it is card-shaped.
   */
  shaped?: false;
  /**
   * `cuts`: frame cuts the art model embedded (all of them, or fewer when the first stage of a cascade
   * settled it). `runs`: each graph run's milliseconds this frame, by graph (the speed test, speed.ts,
   * reads them: a detector pass, the art embedding, the search).
   */
  timings: { detectMs: number; embedMs: number; totalMs: number; cuts?: number; runs?: GraphRuns; escalated?: boolean };
  /**
   * `matchAt` with `turn`: the art was also read with the card turned half round, because upright
   * was doubtful (`true`), and that read won (`"won"`); absent when it wasn't read.
   */
  turned?: true | "won";
  /**
   * `matchAt` with `remote`: how many of the frame's art reads ran elsewhere (the app's own code),
   * their milliseconds there, and why one didn't (then this frame's were read here).
   */
  remote?: { reads: number; ms: number[]; failed?: string };
  /**
   * The card in view is a card back the scanner knows by its art (mpc.ts): one of MPC Autofill's, or
   * one the person's print projects use; sure of it (MPC_BACK_FLOOR) and ahead of every card's art.
   */
  mpcBack?: MpcBackMatch;
}

/** An art read run elsewhere (the app's own code): every row of the embedding for these cuts (all without). */
export type RemoteEmbed = (quad: Quad, cuts: number[] | undefined) => Promise<{ data: Float32Array; rows: number; dim: number; ms?: number }>;

/** Milliseconds of each graph run in one frame, in the order they ran. */
export interface GraphRuns {
  detector: number[];
  embed: number[];
  search: number[];
}

/** Where the card is in a frame and what the placement gate needs of it (gate.ts), with no art match. */
export interface Located {
  /** The card's corners in frame pixels, or null when no card is in view. */
  quad: Quad | null;
  upright: number;
  /** The card looks like a standard card back (cardBack.ts). */
  back?: boolean;
  /** How sharp the card is in this frame (gateFrame.ts), and its thumbnail. With a card only. */
  sharpness?: number;
  thumb?: Uint8Array;
  detectMs: number;
}

/**
 * A scanner v2 art model's own space (docs/scanner.md, "Scanner v2"): its gallery (galleryV2.ts) and
 * artworks in place of the bundle's search graph, its calibration onto fuse.ts's score scale, and
 * optionally the accurate tier to ask when it doesn't settle a frame (`escalate`: its graph and its
 * calibration; the same gallery). Its embed graph takes `card`, the whole card at 224 × 224 (warp.ts).
 */
export interface ArtSpace {
  gallery: GalleryV2;
  calibration: readonly [number, number];
  escalate?: { graph: Uint8Array; calibration: readonly [number, number] } | null;
}

/** How many of a v2 gallery's best rows a frame's read lists (the search graph's top 5). */
const V2_TOP = 5;

export interface Recognizer {
  /**
   * `onSeen` is told where the card finder placed the card (or null) as soon as it has, before the
   * art is matched: the outline over the camera doesn't wait for the card to be named. With `at`
   * (a quad `locate` gave for this very frame) the finder isn't run again: the art at those
   * corners is matched.
   */
  identify(frame: RgbaImage, onSeen?: (quad: Quad | null) => void, at?: Quad | null): Promise<Recognition>;
  /**
   * The card finder alone: where the card is, how sharp, and its thumbnail. For the placement gate.
   * With `handed` (corners another finder placed on this very frame: the app's own, nativeCamera.ts)
   * the finder isn't run: the card is described at those corners, or there is none.
   */
  locate(frame: RgbaImage, handed?: Handed): Promise<Located>;
  /**
   * The art at corners found elsewhere (the app's own card finder found them on this very frame):
   * none (`quad` null) is no card, and nothing runs. With `turn`, a read whose upright answer is
   * doubtful is read again with the card turned half round, and the better kept (the plan's item
   * 20: the finder looks once, not four ways round).
   */
  matchAt(frame: RgbaImage, handed: Handed, opts?: { turn?: boolean; remote?: RemoteEmbed }): Promise<Recognition>;
  /**
   * The card's corners in another picture of it (`frame`: its full-resolution cut), one pass about
   * where it was, or null when no card is there (refind.ts). The card being tracked is left alone.
   */
  refind(frame: RgbaImage, was: Quad): Promise<Quad | null>;
  /** Forget the tracked card (after it was accepted, say). */
  reset(): void;
  /**
   * Also search just these artworks (gallery indices) each frame, into `Recognition.pool`; null
   * stops. False when the bundle's search graph can't be read for this (then nothing is pooled).
   */
  setPool(indices: number[] | null): boolean;
  /**
   * Match with this embed graph from now on (another art query model with the same inputs and
   * output: models.ts). It's compiled and warmed before it takes over, so frames meanwhile use the
   * one before; a graph that fails to load leaves that one running.
   */
  setEmbed(graph: Uint8Array, space?: ArtSpace | null): Promise<void>;
  /**
   * Find cards with this detector graph from now on (another card finder with the bundle detector's
   * input and outputs: models.ts). Compiled and warmed first, as setEmbed; one that fails to load or
   * run leaves the one before running.
   */
  setDetector(graph: Uint8Array): Promise<void>;
  /**
   * The MPC proxies to know by their art (mpc.ts, mpcGallery.ts): the person's own faces (`cards`),
   * card backs (`backs`), and the global MPC Fill fallback gallery (`global`), searched only when
   * primary recognition didn't settle. Each given replaces the one before; null clears it.
   */
  setMpc(sets: { cards?: MpcSet | null; backs?: (MpcSet | null)[]; global?: MpcGallery | null }): void;
  /** Numbers per vector of the bundle's gallery (null when its search graph can't be read): an MPC answer must match it. */
  readonly galleryDim?: number | null;
}

/** Corners another card finder placed on a frame, and how sure it was a card is there (0 to 1). */
export interface Handed {
  quad: Quad | null;
  upright?: number;
}

/** Pool matches kept per frame. */
const POOL_TOP = 3;

/**
 * Which way up the art was read for the card last read (`matchAt` with `turn`): upright when that
 * read was sure, else the better of upright and half round. So a card lying there isn't read
 * twice on every frame: the same card (near where it was, about as big, its corners where they
 * were) is read the way it was, and only a new card, or a doubtful read naming another card than
 * the one remembered, is read both ways again.
 */
export class TurnMemory {
  private last: { quad: Quad; name: string | null } | null = null;

  /**
   * The quad to read first: as given or turned half round, whichever puts its corners where the
   * remembered card's were. Never a quarter: the finder's long edges stay the card's sides, so a
   * card turned a quarter in place is a new reading, not this one.
   */
  first(quad: Quad): { quad: Quad; known: boolean; name: string | null } {
    const m = this.last;
    if (!m || !near(quad, m.quad)) return { quad, known: false, name: null };
    const turned = halfTurn(quad);
    const pick = cornerGap(turned, m.quad) < cornerGap(quad, m.quad) ? turned : quad;
    if (cornerGap(pick, m.quad) > 0.15 * shortSide(m.quad)) return { quad, known: false, name: null };
    return { quad: pick, known: true, name: m.name };
  }

  learn(won: Quad, name: string | null) {
    this.last = { quad: won, name };
  }

  forget() {
    this.last = null;
  }
}

/** The furthest any corner of `a` is from the same corner of `b`. */
const cornerGap = (a: Quad, b: Quad): number => Math.max(...a.map((p, i) => Math.hypot(p[0] - b[i]![0], p[1] - b[i]![1])));

const centreOf = (q: Quad): Point => [(q[0][0] + q[1][0] + q[2][0] + q[3][0]) / 4, (q[0][1] + q[1][1] + q[2][1] + q[3][1]) / 4];

/** The same card's corners: its centre within a quarter of its short side, its size within 20%. */
function near(a: Quad, b: Quad): boolean {
  const sa = shortSide(a);
  const sb = shortSide(b);
  const [ax, ay] = centreOf(a);
  const [bx, by] = centreOf(b);
  return sb > 0 && sa / sb >= 0.8 && sa / sb <= 1.25 && Math.hypot(ax - bx, ay - by) <= 0.25 * sb;
}

/** The models a GPU tier may run (accel.ts): the card finder and the art model's query side. */
export type AccelRole = "detector" | "embed" | "escalate";
/** Gives a model's WASM session a GPU tier, or hands it back (createRecognizer's `extras.accelerate`). */
export type Accelerate = (role: AccelRole, cpu: Session, graph: Uint8Array, warm: Record<string, unknown>, checks?: () => Record<string, unknown>[]) => Promise<Session>;

/** The parts of onnxruntime-web this uses. */
export interface OrtLike {
  InferenceSession: { create(model: Uint8Array, options?: object): Promise<Session> };
  Tensor: new (type: "uint8" | "float32" | "int64", data: Uint8Array | Float32Array | BigInt64Array, dims: readonly number[]) => unknown;
}

/**
 * The embed cascade. An embed graph with a `cuts` input (int64, which of its frame cuts to embed; the
 * others' rows come back as zeros, which the search scores at minus their penalty) is run on the modern
 * and old cuts first: 92% of the gallery's rows are in those frames, and two cuts cost about a ninth of
 * the network's time for 17. When that alone puts a card FIRST_FLOOR or more and LEAD_MARGIN ahead of
 * every other card listed (artLead, as the live lead rule judges), that's the frame's answer; otherwise
 * the other cuts are embedded too and everything is searched, as without the cascade. Measured offline
 * on yama-art-20261118 (cardvision lab, 20 Nov 2026): on 1,840 held-out simulated captures, the lead
 * rule locked the same 96.2% right, 0 wrong and 9 unknown cards as all 17 cuts, with 89.8% settled by
 * the first stage; on the 124 real photos, the same 94.4%, 0 wrong, 87.1% by the first stage. At 0.65
 * the first stage locked 2 simulated captures wrongly (a Murder as Demonic Consultation, a Spirit token
 * as Arcane Signet), so it asks for more than the lead rule. 0.70 since 22 Nov 2026, when the cascade
 * became the default (docs/scanner.md, "The faster models as the defaults"): on the real photos and
 * 1,840 more simulated frames, with each card finder, 3 of the 42 first stages that settled between
 * 0.68 and 0.70 named the wrong card where all 17 cuts named the right one; none of the 3,373 that
 * settled at 0.70 or more did.
 */
export const FIRST_STAGE = ["modern", "old"];
export const FIRST_FLOOR = 0.7;
/**
 * When `matchAt` tries a card turned half round because upright didn't settle, only flip the
 * finder's orientation when the turned read settles, leads, or reaches at least TURN_FLOOR and
 * beats upright by TURN_MARGIN. Two noisy ~0.50 misses (e.g. a glary surge foil) must not flip
 * an upright card upside down and break title/collector OCR.
 */
export const TURN_FLOOR = 0.62;
export const TURN_MARGIN = 0.05;
export interface Session {
  readonly inputNames: readonly string[];
  run(feeds: Record<string, unknown>): Promise<Record<string, { data: unknown }>>;
  release?(): Promise<void>;
}

/** Detector votes below this saw nothing card-like (empty tables vote under 0.2, cards over 0.9). */
const EMPTY = 0.25;
/** A card is in view at this vote and at least this short side in frame pixels. */
const IN_VIEW = 0.5;
const MIN_SHORT = 60;
/**
 * Below this, the found "card" is a plain surface: no frame, title or rules text. Mean brightness
 * step between neighbouring samples of a 32 × 44 grid over the card (0 to 255; `cardDetail`). Scryfall scans and
 * photographed cards measure well above it; a white sheet, a wall or a sleeve back well below.
 * Without it a blank white view matched Mystery Booster 2's Whiteout, whose art box is printed
 * blank (Bryan, 13 Nov 2026).
 */
export const MIN_DETAIL = 4;
/** Re-run the whole-scene pass at least this often while tracking, so tracking can't stick. */
const RETRACK_EVERY = 8;

interface Window {
  cx: number;
  cy: number;
  side: number;
}

interface Detection {
  quad: Quad;
  vote: number;
  centre: Point;
  short: number;
}

/**
 * The `side` px square around (cx, cy), resampled bilinearly to `size` px with edges repeated
 * past the frame. Window pixel = k · (frame pixel − centre) + size / 2, with k = size / side, on
 * integer pixel coordinates (OpenCV's warpAffine convention, which the detector was trained with).
 */
export function sampleWindow(frame: RgbaImage, w: Window, size: number): Uint8Array {
  const out = new Uint8Array(size * size * 4);
  const k = size / w.side;
  const { width, height, data } = frame;
  for (let j = 0; j < size; j += 1) {
    const fy = Math.min(height - 1, Math.max(0, (j - size / 2) / k + w.cy));
    const y0 = Math.floor(fy);
    const y1 = Math.min(height - 1, y0 + 1);
    const ty = fy - y0;
    for (let i = 0; i < size; i += 1) {
      const fx = Math.min(width - 1, Math.max(0, (i - size / 2) / k + w.cx));
      const x0 = Math.floor(fx);
      const x1 = Math.min(width - 1, x0 + 1);
      const tx = fx - x0;
      const a = (y0 * width + x0) * 4;
      const b = (y0 * width + x1) * 4;
      const c = (y1 * width + x0) * 4;
      const d = (y1 * width + x1) * 4;
      const o = (j * size + i) * 4;
      for (let ch = 0; ch < 3; ch += 1) {
        const top = data[a + ch]! + (data[b + ch]! - data[a + ch]!) * tx;
        const bottom = data[c + ch]! + (data[d + ch]! - data[c + ch]!) * tx;
        out[o + ch] = Math.round(top + (bottom - top) * ty);
      }
      out[o + 3] = 255;
    }
  }
  return out;
}

const toFrame = (p: Point, w: Window, size: number): Point => {
  const k = size / w.side;
  return [(p[0] - size / 2) / k + w.cx, (p[1] - size / 2) / k + w.cy];
};

/**
 * How much is printed inside `quad`: the mean absolute brightness step between neighbouring
 * points of a grid laid across it (5% in from each edge, so the table around doesn't count),
 * each point a small average so sensor noise doesn't count either.
 */
export function cardDetail(frame: RgbaImage, quad: Quad): number {
  const [a, b, c, d] = quad;
  const cols = 32;
  const rows = 44;
  const lum = new Float32Array(cols * rows);
  for (let j = 0; j < rows; j++) {
    const v = 0.05 + (0.9 * j) / (rows - 1);
    for (let i = 0; i < cols; i++) {
      const u = 0.05 + (0.9 * i) / (cols - 1);
      // Bilinear across the four corners (top-left, top-right, bottom-right, bottom-left).
      const x = (1 - v) * ((1 - u) * a[0] + u * b[0]) + v * ((1 - u) * d[0] + u * c[0]);
      const y = (1 - v) * ((1 - u) * a[1] + u * b[1]) + v * ((1 - u) * d[1] + u * c[1]);
      // A 5 × 5 average at each point, so camera noise on a blank surface doesn't read as print.
      let total = 0;
      let count = 0;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const px = Math.min(frame.width - 1, Math.max(0, Math.round(x) + dx));
          const py = Math.min(frame.height - 1, Math.max(0, Math.round(y) + dy));
          const k = (py * frame.width + px) * 4;
          total += 0.299 * frame.data[k]! + 0.587 * frame.data[k + 1]! + 0.114 * frame.data[k + 2]!;
          count++;
        }
      }
      lum[j * cols + i] = total / count;
    }
  }
  let sum = 0;
  let n = 0;
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      const here = lum[j * cols + i]!;
      if (i + 1 < cols) (sum += Math.abs(here - lum[j * cols + i + 1]!)), n++;
      if (j + 1 < rows) (sum += Math.abs(here - lum[(j + 1) * cols + i]!)), n++;
    }
  }
  return n ? sum / n : 0;
}

const shortSide = (q: Quad) => Math.min(...q.map((p, i) => Math.hypot(q[(i + 1) % 4]![0] - p[0], q[(i + 1) % 4]![1] - p[1])));

/** Whether the quad is a convex quadrilateral: every turn along its edges is the same way. */
export function convex(q: Quad): boolean {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const [a, b, c] = [q[i]!, q[(i + 1) % 4]!, q[(i + 2) % 4]!];
    const cross = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
    if (cross === 0 || (sign && Math.sign(cross) !== sign)) return false;
    sign = Math.sign(cross);
  }
  return true;
}

/**
 * The part of the frame the embed graph reads for this quad: the quad's bounding box and a few pixels
 * beyond (bilinear sampling reads the next pixel too), within the frame, with the quad moved to match.
 * The graph converts the whole scene to float before it warps the card out of it; given just the card's
 * box it does that for about a third of the pixels and returns the same embeddings (largest difference
 * 3e-4, cosine 0.999999, on simulated frames; cardvision lab, 20 Nov 2026): the graph normalises the
 * warp's grid by the scene's own size, so a cut scene only shifts it. Past the frame's edge the graph
 * pads with zeros, so the box stops at the frame's edge exactly as the frame does.
 */
export function cardWindow(frame: RgbaImage, quad: Quad): { frame: RgbaImage; quad: Quad } {
  const box = cardBox(frame.width, frame.height, quad);
  if (!box) return { frame, quad };
  const { x0, y0, x1, y1 } = box;
  const w = x1 - x0;
  const h = y1 - y0;
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) data.set(frame.data.subarray(((y0 + y) * frame.width + x0) * 4, ((y0 + y) * frame.width + x1) * 4), y * w * 4);
  return { frame: { width: w, height: h, data }, quad: quad.map(([x, y]) => [x - x0, y - y0]) as Quad };
}

/**
 * The box `cardWindow` cuts for this quad from a `width` × `height` frame, or null where the frame
 * is read as it is: nothing to gain, or a quad off the frame or folded over itself (a corner dragged
 * past the diagonal samples far outside the corners' box). The app's art reader cuts the same
 * (CardFinder.java, `cardWindow`).
 */
export function cardBox(width: number, height: number, quad: Quad): { x0: number; y0: number; x1: number; y1: number } | null {
  const xs = quad.map((p) => p[0]);
  const ys = quad.map((p) => p[1]);
  const x0 = Math.max(0, Math.floor(Math.min(...xs)) - 2);
  const y0 = Math.max(0, Math.floor(Math.min(...ys)) - 2);
  const x1 = Math.min(width, Math.ceil(Math.max(...xs)) + 3);
  const y1 = Math.min(height, Math.ceil(Math.max(...ys)) + 3);
  const whole = x0 === 0 && y0 === 0 && x1 === width && y1 === height;
  if (whole || !(x1 - x0 >= 2 && y1 - y0 >= 2) || [...xs, ...ys].some((v) => !Number.isFinite(v)) || !convex(quad)) return null;
  return { x0, y0, x1, y1 };
}

/**
 * Artworks the bundle doesn't know, embedded by Yama's server with the bundle's own embedding
 * graph (server/src/scan_art.rs): their index rows and a gallery scored like the graph's.
 */
export interface Supplement {
  arts: Art[];
  gallery: Gallery;
}

/** The server's supplement file. Throws when it isn't for this bundle or doesn't add up. */
export function parseSupplement(json: unknown, bundleVersion?: string): Supplement {
  const s = json as { bundle?: string; dim?: number; frames?: number[]; penalties?: number[]; vectors?: string };
  if (!s || typeof s !== "object" || !Array.isArray(s.frames) || !Array.isArray(s.penalties) || typeof s.vectors !== "string" || typeof s.dim !== "number") {
    throw new Error("The artwork supplement isn't in a form the scanner reads");
  }
  if (bundleVersion && s.bundle !== bundleVersion) throw new Error(`The artwork supplement is for bundle ${s.bundle}, not ${bundleVersion}`);
  const arts = parseArts(json);
  const bytes = fromBase64(s.vectors);
  const vectors = new Uint16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 2));
  const gallery = galleryOf(vectors, Int32Array.from(s.frames), Float32Array.from(s.penalties), s.dim);
  if (gallery.count !== arts.length) throw new Error("The artwork supplement's rows don't match its vectors");
  return { arts, gallery };
}

/** Best first, at most `k`, from lists that are each best first. */
const mergeTop = (k: number, ...lists: ArtMatch[][]): ArtMatch[] => lists.flat().sort((a, b) => b.score - a.score).slice(0, k);

/**
 * `arts` is the bundle's index (the search graph's rows). A supplement's artworks follow it,
 * numbered from `arts.length` up, so `ArtMatch.index` and the set lock's pool cover both
 * (`poolIndices` over `arts` then `supplement.arts`). `hidden` (evals only) takes bundle rows out
 * of the search, to test the supplement on artworks the bundle has.
 */
export async function createRecognizer(
  ort: OrtLike,
  graphs: { detector: Uint8Array; embed: Uint8Array; search: Uint8Array },
  constants: BundleConstants,
  arts: Art[],
  supplement?: Supplement | null,
  /**
   * `cascade: false` embeds every cut at once even when the art model could cascade (a GPU gains
   * nothing from it). `accelerate` may give the card finder's and the art model's sessions a GPU
   * tier (accel.ts): it's handed the WASM session, the graph and a made-up input to check the GPU
   * against, and returns the session to run (the WASM one where the GPU isn't used or fails).
   * `mpcModel`: the server's name for this bundle's embedding (mpc.ts `mpcModel`); MPC sets are taken only for it.
   */
  extras: { hidden?: number[]; cascade?: boolean; accelerate?: Accelerate; mpcModel?: string; space?: ArtSpace | null } = {},
): Promise<Recognizer> {
  const options = { executionProviders: ["wasm"], graphOptimizationLevel: "all" };
  const size = constants.det_input;
  const frameNames = constants.frame_names ?? [];
  const allCuts = frameNames.map((_, i) => i);
  // The cascade (FIRST_STAGE): which cuts each stage embeds, for an embed graph that takes `cuts`.
  const firstCuts = allCuts.filter((i) => FIRST_STAGE.includes(frameNames[i]!));
  const otherCuts = allCuts.filter((i) => !FIRST_STAGE.includes(frameNames[i]!));
  /** A made-up input for each model, to warm its GPU session and check it against the CPU's. */
  const warmFor = (role: AccelRole, session: Session, cuts: number[] = firstCuts.length ? firstCuts : allCuts.length ? [allCuts[0]!] : [0]): Record<string, unknown> => {
    if (role === "detector") return { window: new ort.Tensor("uint8", textured(size * size * 4), [size, size, 4]) };
    if (session.inputNames.includes("card")) {
      const img: RgbaImage = { width: 260, height: 360, data: new Uint8ClampedArray(textured(260 * 360 * 4, 7)) };
      return { card: new ort.Tensor("float32", wholeCard(img, [[5, 5], [255, 5], [255, 355], [5, 355]]), [1, 3, WHOLE, WHOLE]) };
    }
    const w = 260;
    const h = 360;
    const feeds: Record<string, unknown> = {
      scene: new ort.Tensor("uint8", textured(w * h * 4, 7), [h, w, 4]),
      quad: new ort.Tensor("float32", Float32Array.from([5, 5, 255, 5, 255, 355, 5, 355]), [4, 2]),
    };
    if (session.inputNames.includes("cuts")) feeds.cuts = new ort.Tensor("int64", BigInt64Array.from(cuts, (i) => BigInt(i)), [cuts.length]);
    return feeds;
  };
  /** The other cuts frames run (the second stage's, and all at once under a set lock): a GPU right for the first few can be wrong for these. */
  const checksFor = (role: AccelRole, session: Session): Record<string, unknown>[] =>
    role === "embed" && session.inputNames.includes("cuts") && otherCuts.length ? [otherCuts, allCuts].map((c) => warmFor(role, session, c)) : [];
  /** The WASM session for a graph, given its GPU tier where `accelerate` gives one. */
  const sessionFor = async (role: AccelRole, graph: Uint8Array): Promise<Session> => {
    const cpu = await ort.InferenceSession.create(graph, options);
    if (!extras.accelerate) return cpu;
    try {
      return await extras.accelerate(role, cpu, graph, warmFor(role, cpu), () => checksFor(role, cpu));
    } catch (e) {
      // The GPU's check couldn't even run the CPU's warm-up: the CPU's session, as without one.
      console.warn(`The ${role}'s GPU check didn't run`, e);
      return cpu;
    }
  };
  // One at a time: three parallel compiles peak higher in memory, which phones notice.
  let detector = await sessionFor("detector", graphs.detector);
  let embed = await sessionFor("embed", graphs.embed);
  if (embed.inputNames.includes("card") !== !!extras.space) {
    await detector.release?.().catch(() => undefined);
    await embed.release?.().catch(() => undefined);
    throw new Error(extras.space ? "This art model isn't a whole-card v2 model" : "A whole-card v2 art model needs its gallery");
  }
  /** The v2 space the embed graph searches (null: the bundle's search graph), and its accurate tier. */
  interface Space {
    arts: Art[];
    gallery: Gallery;
    escalate: { session: Session; gallery: Gallery } | null;
  }
  const spaceOf = async (sp: ArtSpace | null | undefined): Promise<Space | null> => {
    if (!sp) return null;
    let escalate: Space["escalate"] = null;
    if (sp.escalate) {
      try {
        // Use the distinct `"escalate"` role so the accurate tier's session never overwrites the
        // primary embed model's accelerator report.
        escalate = { session: await sessionFor("escalate", sp.escalate.graph), gallery: galleryOfV2(sp.gallery, sp.escalate.calibration) };
      } catch (e) {
        // Without its accurate tier the fast one still reads every frame.
        console.warn("The accurate art model didn't load; the fast one reads alone", e);
      }
    }
    return { arts: sp.gallery.arts, gallery: galleryOfV2(sp.gallery, sp.calibration), escalate };
  };
  let space = await spaceOf(extras.space);
  const search = await ort.InferenceSession.create(graphs.search, options);
  // Bundles since gallery-20261106 (manifest `search_mask`) also take `mask`, one value per
  // artwork in arts.json order: above 0 competes, 0 scores -3. Ones search the whole gallery,
  // exactly as the graph without the input does. Older bundles take only `embeddings`.
  const masked = search.inputNames.includes("mask");
  const hidden = new Set(extras.hidden ?? []);
  if (hidden.size && !masked) throw new Error("This bundle's search graph can't hide artworks");
  const maskValues = new Float32Array(arts.length).fill(1);
  for (const i of hidden) if (i >= 0 && i < arts.length) maskValues[i] = 0;
  const everyArt = masked ? new ort.Tensor("float32", maskValues, [arts.length]) : null;
  const extra = supplement ?? null;
  const bundleCount = arts.length;
  let gallery: Gallery | null = null;
  try {
    gallery = readGallery(graphs.search);
  } catch (e) {
    console.warn("The set lock can't search this bundle", e);
  }
  let pool: number[] | null = null;
  // The person's MPC faces, card backs, and global MPC Fill fallback gallery (setMpc).
  let mpcCards: MpcSet | null = null;
  let mpcBacks: (MpcSet | null)[] = [];
  let mpcGlobal: MpcGallery | null = null;
  const now = () => performance.now();

  // Each graph run's time, into the frame's own record (Recognition.timings.runs): passed down, so a
  // model switch warming up meanwhile never counts in a frame's.
  const noRuns = (): GraphRuns => ({ detector: [], embed: [], search: [] });
  const timed = async <T>(into: GraphRuns, graph: keyof GraphRuns, run: () => Promise<T>): Promise<T> => {
    const t = now();
    const out = await run();
    into[graph].push(now() - t);
    return out;
  };

  const detect = async (frame: RgbaImage, w: Window, session: Session = detector, into: GraphRuns = noRuns()): Promise<Detection> => {
    const window = new ort.Tensor("uint8", sampleWindow(frame, w, size), [size, size, 4]);
    const out = await timed(into, "detector", () => session.run({ window }));
    const q = out.quad!.data as Float32Array;
    const up = out.up!.data as Float32Array;
    const c = out.centre!.data as Float32Array;
    return {
      quad: [0, 1, 2, 3].map((i) => toFrame([q[i * 2]!, q[i * 2 + 1]!], w, size)) as Quad,
      vote: Math.hypot(up[0]!, up[1]!) / constants.rotations,
      centre: toFrame([c[0]!, c[1]!], w, size),
      short: (out.short!.data as Float32Array)[0]! * (w.side / size),
    };
  };
  // The second pass: the card's long side fills `refine_fill` of the window.
  const around = (d: Pick<Detection, "centre" | "short">): Window => ({
    cx: d.centre[0],
    cy: d.centre[1],
    side: Math.max((d.short * constants.card_aspect) / constants.refine_fill, constants.refine_min_side),
  });

  /** A frame's art reads run elsewhere (`matchAt`'s `remote`), as they go. */
  interface RemoteRun {
    embed: RemoteEmbed;
    reads: number;
    ms: number[];
    failed?: string;
  }

  const stagesFor = (session: Session) =>
    extras.cascade !== false && session.inputNames.includes("cuts") && firstCuts.length === FIRST_STAGE.length && otherCuts.length ? { first: firstCuts, rest: otherCuts } : null;
  /**
   * The first stage settles the frame: a card FIRST_FLOOR or more, LEAD_MARGIN ahead of every other
   * card listed. Also what makes a read at handed corners doubtful enough to read turned half round
   * (`matchAt`, `turn`), whichever art model runs.
   */
  const settles = (out: ArtMatch[]) => !!out[0] && out[0].score >= FIRST_FLOOR && artLead(out) >= LEAD_MARGIN;
  /** Whole-card v2 escalation matches eval.py's calibrated lock rule (`>= ART_SURE` outright, or `>= LEAD_FLOOR` with `>= LEAD_MARGIN`). */
  const settlesV2 = (out: ArtMatch[]) => !!out[0] && (out[0].score >= ART_SURE || leads(out[0].score, artLead(out)));
  /** The embed graph's output for these cuts (every cut when it takes `cuts` and none are named). */
  const embedRun = async (session: Session, whole: RgbaImage, at: Quad, cuts?: number[], into: GraphRuns = noRuns(), remote?: RemoteRun) => {
    const takesCuts = session.inputNames.includes("cuts");
    const takesCard = session.inputNames.includes("card");
    if (takesCuts && !frameNames.length) throw new Error("This art model needs the bundle's frame names");
    // Read in the app (the same model file, on the same pixels): this worker searches what it gives.
    // One that fails is read here, this frame on.
    if (remote && !remote.failed) {
      try {
        const t = now();
        const got = await remote.embed(at, takesCuts ? (cuts ?? allCuts) : undefined);
        // Its rows are the frame cuts this worker searches, every one of them a number.
        const rows = takesCard ? 1 : frameNames.length;
        if (got.data.length !== got.rows * got.dim || (rows > 0 && got.rows !== rows) || !got.data.every(Number.isFinite)) throw new Error("The app's art read isn't an embedding");
        into.embed.push(now() - t);
        remote.reads += 1;
        if (got.ms != null) remote.ms.push(got.ms);
        return new ort.Tensor("float32", got.data, [got.rows, got.dim]) as { data: Float32Array };
      } catch (e) {
        remote.failed = e instanceof Error ? e.message : String(e);
      }
    }
    if (takesCard) {
      // A v2 model: the whole card cut here (warp.ts), the network alone in the graph.
      const card = new ort.Tensor("float32", wholeCard(whole, at), [1, 3, WHOLE, WHOLE]);
      return Object.values(await timed(into, "embed", () => session.run({ card })))[0]!;
    }
    const { frame, quad } = cardWindow(whole, at);
    const scene = new ort.Tensor("uint8", new Uint8Array(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength), [frame.height, frame.width, 4]);
    const feeds: Record<string, unknown> = { scene, quad: new ort.Tensor("float32", Float32Array.from(quad.flat()), [4, 2]) };
    if (takesCuts) {
      const c = cuts ?? allCuts;
      feeds.cuts = new ort.Tensor("int64", BigInt64Array.from(c, (i) => BigInt(i)), [c.length]);
    }
    return Object.values(await timed(into, "embed", () => session.run(feeds)))[0]!;
  };
  /** A frame's art read: the matches, the embedding searched (its shape), and the search, to search another embedding the same way. */
  interface MatchRead {
    matches: ArtMatch[];
    pool?: ArtMatch[];
    cuts?: number;
    escalated?: boolean;
    vector: Float32Array;
    shape: { rows: number; dim: number; dims: readonly number[] };
    rank: (embedding: unknown) => Promise<ArtMatch[]>;
  }
  const match = async (frame: RgbaImage, quad: Quad, into: GraphRuns = noRuns(), remote?: RemoteRun): Promise<MatchRead> => {
    if (space) return matchV2(space, embed, pool, frame, quad, into, remote);
    const fromExtra = (vector: Float32Array, local: Iterable<number>, k: number): ArtMatch[] =>
      extra ? extra.gallery.search(vector, local, k).flatMap(({ index, score }) => (extra.arts[index] ? [{ ...extra.arts[index]!, index: bundleCount + index, score }] : [])) : [];
    const rank = async (embedding: unknown): Promise<ArtMatch[]> => {
      const ranked = await timed(into, "search", () => search.run(everyArt ? { embeddings: embedding, mask: everyArt } : { embeddings: embedding }));
      const indices = ranked.indices!.data as BigInt64Array | Int32Array;
      const scores = ranked.scores!.data as Float32Array;
      const graphTop: ArtMatch[] = [];
      for (let i = 0; i < indices.length; i += 1) {
        const index = Number(indices[i]);
        const art = arts[index];
        // A masked or padded row scores below -1; real scores are cosines.
        if (art && scores[i]! >= -1) graphTop.push({ ...art, index, score: scores[i]! });
      }
      const vector = (embedding as { data: Float32Array }).data;
      // The supplement is scored exactly as the graph scores its rows, so the two merge by score.
      const merged = extra ? mergeTop(Math.max(indices.length, 1), graphTop, fromExtra(vector, upTo(extra.gallery.count), indices.length)) : graphTop;
      // The person's MPC faces too (mpc.ts): embedded by the server as gallery rows are, so they merge by score as well.
      const best = merged[0]?.score ?? -1;
      const personal = mpcMatches(mpcCards, vector, Math.max(indices.length, 1)).map((m) => ({ ...m, genuine: best }));
      return personal.length ? mergeTop(Math.max(indices.length, 1), merged, personal) : merged;
    };
    const searchGlobal = (vector: Float32Array, current: ArtMatch[]): ArtMatch[] => {
      if (!mpcGlobal || settles(current)) return current;
      const t = now();
      const topN = Math.max(current.length, 5);
      const bestGenuine = current.filter((m) => !m.mpc).reduce((b, m) => Math.max(b, m.score), -1);
      const globalHits = searchMpcGallery(mpcGlobal, vector, frameNames, topN)
        .filter((h) => h.score >= GLOBAL_MPC_FLOOR)
        .map((h): ArtMatch => ({
          id: h.id,
          name: h.name,
          set: h.set,
          number: h.number,
          illustrationId: null,
          layout: "normal",
          printings: 1,
          index: GLOBAL_MPC_INDEX + h.rowIndex,
          score: h.score,
          genuine: bestGenuine,
          mpc: { driveId: "", kind: "card", name: h.name, source: "", tags: [], global: true },
        }));
      into.search.push(now() - t);
      return globalHits.length ? mergeTop(topN, current, globalHits) : current;
    };
    const rankWithGlobal = async (embedding: unknown): Promise<ArtMatch[]> =>
      searchGlobal((embedding as { data: Float32Array }).data, await rank(embedding));
    // The session and pool this frame runs with (setEmbed and setPool may change them meanwhile).
    // With the set lock every cut is embedded at once: the pool's best can be in any frame.
    const session = embed;
    const lockPool = pool;
    const baseCascade = lockPool ? null : stagesFor(session);
    // Include any cut frames needed by loaded personal MPC faces/backs in stage 1 (never global
    // .ympc frames, so regular cards pay 0 ms overhead on stage 1).
    const mpcCuts = [mpcCards, ...mpcBacks].flatMap((s) => s?.frameIndices ?? []);
    const cascade =
      baseCascade && mpcCuts.length > 0
        ? (() => {
            const firstSet = new Set([...baseCascade.first, ...mpcCuts]);
            const rest = baseCascade.rest.filter((i) => !firstSet.has(i));
            return rest.length > 0 ? { first: [...firstSet], rest } : null;
          })()
        : baseCascade;
    let embedding: unknown = await embedRun(session, frame, quad, cascade?.first, into, remote);
    let out = await rank(embedding);
    let cuts = cascade ? cascade.first.length : frameNames.length || undefined;
    if (cascade && !settles(out)) {
      const first = (embedding as { data: Float32Array }).data;
      const rest = ((await embedRun(session, frame, quad, cascade.rest, into, remote)) as { data: Float32Array }).data;
      // Each stage fills only its own cuts' rows, so the whole embedding is their sum.
      const sum = Float32Array.from(first, (v, i) => v + rest[i]!);
      embedding = new ort.Tensor("float32", sum, [frameNames.length, sum.length / frameNames.length]);
      out = await rank(embedding);
      cuts = frameNames.length;
    }
    const vector = (embedding as { data: Float32Array }).data;
    out = searchGlobal(vector, out);
    const dims = (embedding as { dims?: readonly number[] }).dims;
    const shape = { rows: dims?.length === 2 ? dims[0]! : 1, dim: dims?.length === 2 ? dims[1]! : vector.length, dims: dims ?? [vector.length] };
    if (!lockPool || !gallery) return { matches: out, cuts, vector, shape, rank: rankWithGlobal };
    const main = lockPool.filter((i) => i < bundleCount && !hidden.has(i));
    const local = lockPool.filter((i) => i >= bundleCount).map((i) => i - bundleCount);
    const pooled = mergeTop(
      POOL_TOP,
      gallery.search(vector, main, POOL_TOP).flatMap(({ index, score }) => (arts[index] ? [{ ...arts[index]!, index, score }] : [])),
      fromExtra(vector, local, POOL_TOP),
    );
    return { matches: out, pool: pooled, cuts, vector, shape, rank: rankWithGlobal };
  };

  /**
   * A v2 model's read: the whole card embedded once, searched in its own gallery (no supplement: the
   * v2 gallery is made from every artwork Scryfall had when it was built). Not settled, and with an
   * accurate tier: the accurate model reads the same crop in the worker, and its answer is kept.
   */
  const matchV2 = async (sp: Space, session: Session, lockPool: number[] | null, frame: RgbaImage, quad: Quad, into: GraphRuns, remote?: RemoteRun): Promise<MatchRead> => {
    const searchIn = (g: Gallery) => async (embedding: unknown): Promise<ArtMatch[]> => {
      const vector = (embedding as { data: Float32Array }).data;
      const t = now();
      const top = g.search(vector, upTo(g.count), V2_TOP).flatMap(({ index, score }) => (sp.arts[index] ? [{ ...sp.arts[index]!, index, score }] : []));
      into.search.push(now() - t);
      return top;
    };
    let rank = searchIn(sp.gallery);
    let g = sp.gallery;
    let embedding: unknown = await embedRun(session, frame, quad, undefined, into, remote);
    let out = await rank(embedding);
    let escalated: boolean | undefined;
    if (sp.escalate && !settlesV2(out)) {
      try {
        const more = await embedRun(sp.escalate.session, frame, quad, undefined, into);
        const escRank = searchIn(sp.escalate.gallery);
        const escOut = await escRank(more);
        if (escOut.length > 0) {
          out = escOut;
          embedding = more;
          rank = escRank;
          g = sp.escalate.gallery;
          escalated = true;
        }
      } catch {
        // Optional escalation failure keeps the primary read.
      }
    }
    const vector = (embedding as { data: Float32Array }).data;
    const shape = { rows: 1, dim: vector.length, dims: [1, vector.length] as readonly number[] };
    const pooled = lockPool ? g.search(vector, lockPool, POOL_TOP).flatMap(({ index, score }) => (sp.arts[index] ? [{ ...sp.arts[index]!, index, score }] : [])) : undefined;
    return { matches: out, ...(pooled ? { pool: pooled } : {}), cuts: 1, ...(escalated ? { escalated } : {}), vector, shape, rank };
  };

  /**
   * Views of the card being read that each failed to settle it (views.ts): this frame's added, and
   * the mean of the latest searched once there are enough. A frame that settles by itself (sure, or
   * leading every other card), or one with the set lock, clears them.
   */
  const views = new ViewMemory();
  const viewsOf = async (quad: Quad, got: MatchRead): Promise<Recognition["views"]> => {
    const top = got.matches[0];
    // (Clean at the lowest floor the scanner may lock at, a proxy's: never averaged in.)
    if (got.pool || !top || top.score >= ART_SURE || leads(top.score, artLead(got.matches), PROXY_LEAD_FLOOR)) {
      views.clear();
      return undefined;
    }
    const kept = views.add({ quad, vector: Float32Array.from(got.vector), rows: got.shape.rows, dim: got.shape.dim, names: got.matches.map((m) => m.name) });
    if (!kept) return undefined;
    const mean = new ort.Tensor("float32", meanEmbedding(kept), [...got.shape.dims]);
    const matches = await got.rank(mean);
    const best = matches[0];
    return best && viewsAgree(best.name, kept, sameCard) ? { matches, n: kept.length } : undefined;
  };
  const glareOf = (frame: RgbaImage, quad: Quad): Pick<Recognition, "glare" | "haze" | "glareCorner"> => {
    const g: GlareRead = artGlareRead(frame, quad);
    return { glare: g.share, ...(g.haze > 0 ? { haze: g.haze } : {}), ...(g.corner != null ? { glareCorner: g.corner } : {}) };
  };

  /** A card back known by its art, for this read (mpc.ts `mpcBackOf`). */
  const backOf = (got: MatchRead | null): Pick<Recognition, "mpcBack"> => {
    // The backs are the bundle model's vectors: a v2 model's read is in another space.
    if (!got || mpcBacks.length === 0 || space) return {};
    const b = mpcBackOf(mpcBacks, got.vector, got.matches[0]?.score ?? 0);
    return b ? { mpcBack: b } : {};
  };

  let tracked: Window | null = null;
  let trackedFor = 0;

  /** The card finder's passes on a frame: the detection, and whether it is a card in view; each pass timed into `runs`. */
  const find = async (frame: RgbaImage, runs: GraphRuns = noRuns()): Promise<{ fine: Detection; inView: boolean }> => {
    let fine: Detection | null = null;
    // While the card stays put, one pass on last frame's card window is enough.
    if (tracked && trackedFor < RETRACK_EVERY) {
      const d = await detect(frame, tracked, detector, runs);
      const next = around(d);
      const moved = Math.hypot(next.cx - tracked.cx, next.cy - tracked.cy);
      const ratio = next.side / tracked.side;
      if (d.vote >= EMPTY && moved <= tracked.side * 0.1 && ratio >= 0.8 && ratio <= 1.25) fine = d;
    }
    const wasTracking = !!fine;
    if (!fine) {
      const centre = { cx: frame.width / 2, cy: frame.height / 2 };
      let coarse = await detect(frame, { ...centre, side: constants.scene }, detector, runs);
      // A card held close can overflow the middle square; look at the whole frame too.
      const whole = Math.max(frame.width, frame.height);
      if (coarse.vote < EMPTY && whole > constants.scene * 1.1) coarse = await detect(frame, { ...centre, side: whole }, detector, runs);
      fine = coarse.vote >= EMPTY ? await detect(frame, around(coarse), detector, runs) : coarse;
    }
    const inView = fine.vote >= IN_VIEW && shortSide(fine.quad) >= MIN_SHORT && cardDetail(frame, fine.quad) >= MIN_DETAIL;
    tracked = inView ? around(fine) : null;
    trackedFor = inView && wasTracking ? trackedFor + 1 : 0;
    return { fine, inView };
  };

  const refind = async (frame: RgbaImage, was: Quad): Promise<Quad | null> => {
    const centre: Point = [was.reduce((n, p) => n + p[0], 0) / 4, was.reduce((n, p) => n + p[1], 0) / 4];
    const again = await detect(frame, around({ centre, short: shortSide(was) }));
    return again.vote >= IN_VIEW ? again.quad : null;
  };

  const locate = async (frame: RgbaImage, handed?: Handed): Promise<Located> => {
    const t0 = now();
    const { fine, inView } = handed ? { fine: { quad: handed.quad!, vote: handed.upright ?? (handed.quad ? 1 : 0) }, inView: !!handed.quad } : await find(frame);
    // (The view empty: the views kept are of a card that's gone. The placement gate reads only here between its reads.)
    if (!inView) {
      views.clear();
      return { quad: null, upright: fine.vote, detectMs: now() - t0 };
    }
    const back = isCardBack(frame, fine.quad);
    return { quad: fine.quad, upright: fine.vote, ...(back ? { back } : {}), sharpness: frameSharpness(frame, fine.quad), thumb: cardThumb(frame, fine.quad), detectMs: now() - t0 };
  };

  const turns = new TurnMemory();
  const matchAt = async (frame: RgbaImage, handed: Handed, opts: { turn?: boolean; remote?: RemoteEmbed } = {}): Promise<Recognition> => {
    const t0 = now();
    const runs = noRuns();
    const remote: RemoteRun | undefined = opts.remote ? { embed: opts.remote, reads: 0, ms: [] } : undefined;
    const upright = handed.upright ?? (handed.quad ? 1 : 0);
    if (!handed.quad) {
      turns.forget();
      views.clear();
      return { quad: null, upright, matches: [], pool: pool && (gallery || space) ? [] : undefined, timings: { detectMs: 0, embedMs: 0, totalMs: now() - t0, cuts: 0, runs } };
    }
    const back = isCardBack(frame, handed.quad);
    const plan = opts.turn ? turns.first(handed.quad) : { quad: handed.quad, known: true, name: null };
    let quad = plan.quad;
    let got = await match(frame, quad, runs, remote);
    let { cuts, ...found } = { cuts: got.cuts, matches: got.matches, ...(got.pool ? { pool: got.pool } : {}) };
    let turned: Recognition["turned"];
    const top = found.matches[0];
    // Doubtful upright: read it the other way up too, unless this card was already read both ways
    // and the read still names the card it was then.
    if (opts.turn && !settles(found.matches) && !(plan.known && (top?.name ?? null) === plan.name)) {
      const other = halfTurn(quad);
      const gotAgain = await match(frame, other, runs, remote);
      const { cuts: otherCuts, ...again } = { cuts: gotAgain.cuts, matches: gotAgain.matches, ...(gotAgain.pool ? { pool: gotAgain.pool } : {}) };
      turned = true;
      const againTop = again.matches[0]?.score ?? -Infinity;
      const topScore = top?.score ?? -Infinity;
      const topLeads = !!top && leads(topScore, artLead(found.matches));
      const againLeads = !!again.matches[0] && leads(againTop, artLead(again.matches));
      const better = againTop > topScore;
      if (
        better &&
        (settles(again.matches) ||
          (againLeads && (!topLeads || againTop - topScore >= TURN_MARGIN)) ||
          (!topLeads && againTop >= TURN_FLOOR && againTop - topScore >= TURN_MARGIN))
      ) {
        quad = other;
        found = again;
        cuts = otherCuts;
        got = gotAgain;
        turned = "won";
      }
    }
    if (opts.turn) turns.learn(quad, found.matches[0]?.name ?? null);
    const viewed = await viewsOf(quad, got);
    const t2 = now();
    return {
      quad,
      upright,
      ...found,
      ...(back ? { back } : {}),
      ...backOf(got),
      ...glareOf(frame, quad),
      ...(viewed ? { views: viewed } : {}),
      sheen: cardSheen(frame, quad),
      ...(cardShaped(quad) ? {} : { shaped: false as const }),
      timings: { detectMs: 0, embedMs: t2 - t0, totalMs: t2 - t0, cuts, runs, ...(got.escalated ? { escalated: true } : {}) },
      ...(turned ? { turned } : {}),
      ...(remote ? { remote: { reads: remote.reads, ms: remote.ms, ...(remote.failed ? { failed: remote.failed } : {}) } } : {}),
    };
  };

  const identify = async (frame: RgbaImage, onSeen?: (quad: Quad | null) => void, at?: Quad | null): Promise<Recognition> => {
    const t0 = now();
    const runs = noRuns();
    // The gate's read: the finder already placed the card in this frame (`locate`).
    const { fine, inView } = at ? { fine: { quad: at, vote: 1 }, inView: true } : await find(frame, runs);
    const t1 = now();
    onSeen?.(inView ? fine.quad : null);
    const back = inView && isCardBack(frame, fine.quad);
    const got = inView ? await match(frame, fine.quad, runs) : null;
    const { cuts, ...found } = got ? { cuts: got.cuts, matches: got.matches, ...(got.pool ? { pool: got.pool } : {}) } : { matches: [], pool: pool && (gallery || space) ? [] : undefined, cuts: 0 };
    if (!got) views.clear();
    const viewed = got ? await viewsOf(fine.quad, got) : undefined;
    const t2 = now();
    return { quad: inView ? fine.quad : null, upright: fine.vote, ...found, ...(back ? { back } : {}), ...backOf(got), ...(inView ? { ...glareOf(frame, fine.quad), ...(viewed ? { views: viewed } : {}), sheen: cardSheen(frame, fine.quad), ...(cardShaped(fine.quad) ? {} : { shaped: false as const }) } : {}), timings: { detectMs: t1 - t0, embedMs: t2 - t1, totalMs: t2 - t0, cuts, runs, ...(got?.escalated ? { escalated: true } : {}) } };
  };

  // Each graph's first run sets up its kernels; pay that before the first real frame without
  // scanning every cut of the cascade on a blank frame.
  const blank: RgbaImage = { width: constants.scene, height: constants.scene, data: new Uint8ClampedArray(constants.scene ** 2 * 4).fill(255) };
  const h = constants.scene / 2;
  const blankQuad: Quad = [[h - 125, h - 175], [h + 125, h - 175], [h + 125, h + 175], [h - 125, h + 175]];
  await detect(blank, { cx: h, cy: h, side: constants.scene });
  const warmEmb = await embedRun(embed, blank, blankQuad, stagesFor(embed)?.first);
  if (!space) await search.run(everyArt ? { embeddings: warmEmb, mask: everyArt } : { embeddings: warmEmb });
  tracked = null;
  views.clear();

  return {
    identify,
    locate,
    matchAt,
    refind,
    reset() {
      tracked = null;
      trackedFor = 0;
      turns.forget();
      views.clear();
    },
    setPool(indices) {
      if (!gallery && !space) {
        pool = null;
        return false;
      }
      pool = indices;
      return true;
    },
    async setEmbed(graph, sp) {
      const next = await sessionFor("embed", graph);
      let nextSpace: Space | null = null;
      try {
        // A v2 graph searches its own gallery, and a graph for the bundle's gallery none (their vectors differ).
        if (next.inputNames.includes("card") !== !!sp) throw new Error(sp ? "This art model isn't a whole-card v2 model" : "A whole-card v2 art model needs its gallery");
        nextSpace = await spaceOf(sp);
        await embedRun(next, blank, blankQuad, stagesFor(next)?.first);
      } catch (e) {
        await next.release?.().catch(() => undefined);
        await nextSpace?.escalate?.session.release?.().catch(() => undefined);
        throw e;
      }
      const old = embed;
      const oldEscalate = space?.escalate?.session;
      embed = next;
      // The set lock's pool numbers the old gallery's rows: the worker sets it again for this one.
      if (space?.arts !== nextSpace?.arts) pool = null;
      space = nextSpace;
      // Another model's embeddings aren't to be averaged with this one's.
      views.clear();
      // A frame already being matched may still be running the old one: let it finish first.
      setTimeout(() => {
        void old.release?.().catch(() => undefined);
        void oldEscalate?.release?.().catch(() => undefined);
      }, 5000);
    },
    async setDetector(graph) {
      const next = await sessionFor("detector", graph);
      try {
        // Its outputs must be the bundle detector's: a pass on a blank window reads them all.
        const d = await detect(blank, { cx: constants.scene / 2, cy: constants.scene / 2, side: constants.scene }, next);
        if (![...d.quad.flat(), ...d.centre, d.vote, d.short].every(Number.isFinite)) throw new Error("This card finder's outputs aren't the bundle detector's");
      } catch (e) {
        await next.release?.().catch(() => undefined);
        throw e;
      }
      const old = detector;
      detector = next;
      tracked = null;
      setTimeout(() => void old.release?.().catch(() => undefined), 5000);
    },
    galleryDim: gallery?.dim ?? extra?.gallery.dim ?? null,
    setMpc(sets) {
      // Vectors of another model or size than the gallery's would be scored as nonsense: such a set
      // is dropped, and so is every set while either isn't known here (fails closed).
      const dimNow = gallery?.dim ?? extra?.gallery.dim ?? null;
      const modelNow = extras.mpcModel ?? null;
      const fits = (set: MpcSet | null | undefined): set is MpcSet => !!set && dimNow != null && modelNow != null && set.gallery.dim === dimNow && set.model === modelNow;
      const fitsGlobal = (g: MpcGallery | null | undefined): g is MpcGallery =>
        !!g && dimNow != null && modelNow != null && g.dim === dimNow && g.model === modelNow;
      if (sets.cards !== undefined) mpcCards = fits(sets.cards) ? sets.cards : null;
      if (sets.backs !== undefined) mpcBacks = sets.backs.filter(fits);
      if (sets.global !== undefined) mpcGlobal = fitsGlobal(sets.global) ? sets.global : null;
      // Views averaged with other rows known are another search's.
      views.clear();
    },
  };
}

/** The gallery indices of the artworks these printings show (by illustration, or by the printing itself). */
export function poolIndices(gallery: Art[], keys: { illustrations: string[]; ids: string[] }): number[] {
  const ills = new Set(keys.illustrations);
  const ids = new Set(keys.ids);
  const out: number[] = [];
  gallery.forEach((a, i) => {
    if ((a.illustrationId && ills.has(a.illustrationId)) || ids.has(a.id.replace(/-1$/, ""))) out.push(i);
  });
  return out;
}

/**
 * The artwork index: the server's slim form (`{ columns, rows }`, see server/src/scan.rs) or the
 * bundle's own arts.json (a list of objects). Gallery order is kept: it is the search graph's index.
 */
export function parseArts(json: unknown): Art[] {
  if (json && typeof json === "object" && "rows" in json && "columns" in json) {
    const { columns, rows } = json as { columns: string[]; rows: unknown[][] };
    const at = (name: string) => columns.indexOf(name);
    const [id, name, set, number, ill, layout, printings] = ["id", "name", "set", "number", "illustration_id", "layout", "printings"].map(at);
    return rows.map((r) => ({
      id: String(r[id!] ?? ""),
      name: String(r[name!] ?? ""),
      set: String(r[set!] ?? ""),
      number: String(r[number!] ?? ""),
      illustrationId: typeof r[ill!] === "string" ? (r[ill!] as string) : null,
      layout: String(r[layout!] ?? "normal"),
      printings: typeof r[printings!] === "number" ? (r[printings!] as number) : 1,
    }));
  }
  if (!Array.isArray(json)) throw new Error("The artwork index is not in a form the scanner reads");
  return json.map((r: Record<string, unknown>) => ({
    id: String(r.id ?? ""),
    name: String(r.name ?? ""),
    set: String(r.set ?? ""),
    number: String(r.collector_number ?? ""),
    illustrationId: typeof r.illustration_id === "string" ? r.illustration_id : null,
    layout: String(r.layout ?? "normal"),
    printings: typeof r.printing_count === "number" ? r.printing_count : 1,
  }));
}
