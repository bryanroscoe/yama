// Client-side card detection and art embedding on a clicked point in a live video feed.
// Uses Yama's existing scanner (`ArtRecognizer`) without sending video frames over the server.

import { loadArtRecognizer, type ArtRecognizer, type BundleInfo, type LoadState } from "../scanner/artClient";
import type { RgbaImage } from "../scanner/types";
import { cropQuadToDispNorm, planClickCrop, type CropWindow } from "./coords";
import type { AssistScanPayload, ScanCandidate } from "./types";

export interface VideoSourceSeat {
  seat: number;
  claimed: boolean;
  mode: "video" | "digital";
  video_peer_id?: string;
  video_seq?: number;
  camera_rotated: boolean;
}

export interface SpotlightVideoSource {
  peerId: string;
  videoSeq: number;
  rotated: boolean;
}

export interface VideoSourceSnapshot {
  seat: number;
  videoPeerId: string;
  videoSeq: number;
  rotated: boolean;
  epoch: number;
  sig: string;
}

export function seatVideoSignature(seat: VideoSourceSeat | undefined | null): string {
  if (!seat || !seat.claimed || seat.mode !== "video" || !seat.video_peer_id) {
    return "";
  }
  return `${seat.video_peer_id}:${seat.video_seq ?? 0}:${seat.camera_rotated ? 1 : 0}`;
}

export function spotlightMatchesSeat(
  sp: {
    target_seat?: number | null;
    quad?: [number, number][] | null;
    source_peer_id?: string | null;
    source_video_seq?: number | null;
    source_rotated?: boolean | null;
  },
  seat: VideoSourceSeat | undefined | null,
): boolean {
  if (
    !seat ||
    sp.target_seat !== seat.seat ||
    !sp.quad ||
    !sp.source_peer_id ||
    !sp.source_video_seq ||
    sp.source_rotated == null
  ) {
    return false;
  }
  return (
    seat.claimed &&
    seat.mode === "video" &&
    seat.video_peer_id === sp.source_peer_id &&
    (seat.video_seq ?? 0) === sp.source_video_seq &&
    !!seat.camera_rotated === sp.source_rotated
  );
}

/** Tracks per-seat video-source identity/sequence/rotation epochs so delayed scans invalidate cleanly. */
export function createSeatSourceTracker() {
  let prevSigs: Record<number, string> = {};
  const epochs: Record<number, number> = {};

  const bump = (seatIdx: number): number => {
    const next = (epochs[seatIdx] ?? 0) + 1;
    epochs[seatIdx] = next;
    return next;
  };

  const observeSeats = (seats: readonly VideoSourceSeat[]): number[] => {
    const changed: number[] = [];
    for (const seat of seats) {
      const sig = seatVideoSignature(seat);
      const prev = prevSigs[seat.seat];
      if (prev !== sig) {
        prevSigs[seat.seat] = sig;
        bump(seat.seat);
        if (prev !== undefined) {
          changed.push(seat.seat);
        }
      }
    }
    return changed;
  };

  const capture = (seat: VideoSourceSeat | undefined | null): VideoSourceSnapshot | null => {
    const sig = seatVideoSignature(seat);
    if (!seat || !sig || !seat.video_peer_id) return null;
    return {
      seat: seat.seat,
      videoPeerId: seat.video_peer_id,
      videoSeq: seat.video_seq ?? 0,
      rotated: !!seat.camera_rotated,
      epoch: epochs[seat.seat] ?? 0,
      sig,
    };
  };

  const isValid = (
    snap: Pick<VideoSourceSnapshot, "seat" | "epoch" | "sig">,
    currentSeat: VideoSourceSeat | undefined | null,
  ): boolean => {
    if ((epochs[snap.seat] ?? 0) !== snap.epoch) return false;
    return seatVideoSignature(currentSeat) === snap.sig;
  };

  const resetAll = (): number[] => {
    const keys = Object.keys(prevSigs).map(Number);
    prevSigs = {};
    for (const k of keys) bump(k);
    return keys;
  };

  return {
    bump,
    observeSeats,
    capture,
    isValid,
    resetAll,
    epochOf: (seatIdx: number) => epochs[seatIdx] ?? 0,
  };
}

export interface ExtractedCrop {
  image: RgbaImage;
  crop: CropWindow;
}

export type ScanRecognizer = Pick<ArtRecognizer, "reset" | "locate" | "matchAt">;

/** Draw a cropped window from `source` (`HTMLVideoElement` or `HTMLCanvasElement`), rotating 180deg when needed. */
export function extractClickCrop(
  source: CanvasImageSource,
  dims: { videoWidth: number; videoHeight: number },
  dispX: number,
  dispY: number,
  opts?: { rotated?: boolean; boxFraction?: number; outSize?: number },
): ExtractedCrop {
  const crop = planClickCrop(dims.videoWidth, dims.videoHeight, dispX, dispY, opts);
  const canvas = document.createElement("canvas");
  canvas.width = crop.outSize;
  canvas.height = crop.outSize;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) {
    throw new Error("Could not read a frame from this video.");
  }

  ctx.save();
  if (crop.rotated) {
    ctx.translate(crop.outSize, crop.outSize);
    ctx.rotate(Math.PI);
  }
  ctx.drawImage(source, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, crop.outSize, crop.outSize);
  ctx.restore();

  const imgData = ctx.getImageData(0, 0, crop.outSize, crop.outSize);
  const image: RgbaImage = {
    data: new Uint8ClampedArray(imgData.data.buffer),
    width: crop.outSize,
    height: crop.outSize,
  };
  return { image, crop };
}

/** Map a recognizer's top matches onto server `resolve_scan` candidates. */
export function recognitionCandidates(
  matches: { id: string; name: string; score: number }[],
  limit = 6,
): ScanCandidate[] {
  return matches.slice(0, limit).map((m) => ({
    scryfall_id: m.id,
    name: m.name,
    score: m.score,
  }));
}

/**
 * Identify whichever card sits at `(dispX, dispY)` on `source`.
 * Starts with a focused box around the click (`0.45` of short side); if no card outline is seen
 * (for example, a phone mounted very close to the mat), retries once with a wider window (`0.78`).
 */
export async function identifyVideoClick(
  recognizer: ScanRecognizer,
  source: CanvasImageSource,
  dims: { videoWidth: number; videoHeight: number },
  dispX: number,
  dispY: number,
  opts?: {
    rotated?: boolean;
    extract?: typeof extractClickCrop;
  },
): Promise<AssistScanPayload> {
  const extract = opts?.extract ?? extractClickCrop;
  const attempts = [0.45, 0.78];

  for (const boxFraction of attempts) {
    const first = extract(source, dims, dispX, dispY, {
      rotated: opts?.rotated,
      boxFraction,
      outSize: 480,
    });

    recognizer.reset({ frames: false });
    const located = await recognizer.locate(first.image);
    if (!located.quad) {
      continue;
    }

    const rec = await recognizer.matchAt(
      located.image,
      { quad: located.quad, upright: located.upright },
      { turn: true },
    );
    const quad = rec.quad ? cropQuadToDispNorm(rec.quad, first.crop) : cropQuadToDispNorm(located.quad, first.crop);
    return {
      candidates: recognitionCandidates(rec.matches),
      quad,
      back: Boolean(rec.back),
    };
  }

  return {
    candidates: [],
    quad: null,
    back: false,
  };
}

/** Shared singleton loader for Tabletop's client-side recognizer using room bundle info.
 *  Note: `loadArtRecognizer` acquires the internal `"yama-art-recognizer"` Web Lock itself,
 *  so this loader only deduplicates concurrent callers in-memory via a shared promise. */
export function createRoomRecognizerLoader(
  fetchBundleInfo: () => Promise<BundleInfo>,
  loadImpl: typeof loadArtRecognizer = loadArtRecognizer,
) {
  let cached: ArtRecognizer | null = null;
  let inflight: Promise<ArtRecognizer> | null = null;
  let controller: AbortController | null = null;
  let epoch = 0;

  const ensureLoaded = async (onState?: (s: LoadState) => void): Promise<ArtRecognizer> => {
    if (cached) return cached;
    if (inflight) return inflight;
    const myEpoch = ++epoch;
    const ac = new AbortController();
    controller = ac;
    const p = (async () => {
      const info = await fetchBundleInfo();
      if (ac.signal.aborted || myEpoch !== epoch) {
        throw new Error("Stopped");
      }
      const rec = await loadImpl(onState, { info, signal: ac.signal });
      if (!rec) {
        throw new Error("Card recognition bundle is not loaded on this server yet.");
      }
      if (ac.signal.aborted || myEpoch !== epoch) {
        rec.dispose();
        throw new Error("Stopped");
      }
      cached = rec;
      return rec;
    })().finally(() => {
      if (inflight === p) inflight = null;
      if (controller === ac) controller = null;
    });
    inflight = p;
    return p;
  };

  const dispose = () => {
    epoch += 1;
    controller?.abort();
    controller = null;
    inflight = null;
    cached?.dispose();
    cached = null;
  };

  return {
    ensureLoaded,
    current: () => cached,
    dispose,
  };
}
