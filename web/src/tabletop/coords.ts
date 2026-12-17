// Coordinate transforms between rendered `<video>` tiles and raw video pixels.
// Handles `object-fit: cover` vs `contain` and optional 180-degree seat rotation.

import type { Quad } from "../scanner/types";

export interface BoxRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export type VideoFit = "cover" | "contain";

export interface NormalizedVideoPoint {
  /** Normalized point [0..1] in rendered video-frame space (after applying seat 180deg flip). */
  dispX: number;
  dispY: number;
  /** Normalized point [0..1] in raw `<video>` pixel space (before CSS rotation). */
  rawX: number;
  rawY: number;
  /** Visible sub-region of the rendered tile as `[left, top, width, height]` normalized to tile box. */
  overlayLeft: number;
  overlayTop: number;
  overlayWidth: number;
  overlayHeight: number;
}

export interface CropWindow {
  /** Source rectangle in raw unrotated `<video>` pixels. */
  sx: number;
  sy: number;
  sw: number;
  sh: number;
  /** Output canvas side in pixels. */
  outSize: number;
  /** Whether the crop was rotated 180deg when drawn into the canvas. */
  rotated: boolean;
  /** Total video width and height in pixels. */
  videoWidth: number;
  videoHeight: number;
}

const clamp01 = (v: number): number => Math.max(0, Math.min(1, v));

/**
 * Compute how a video of size `(videoWidth, videoHeight)` fits inside a box of size
 * `(boxW, boxH)` under CSS `object-fit: cover | contain` with centered positioning.
 * Returns normalized tile bounds and offsets.
 */
export function renderedVideoBox(
  boxW: number,
  boxH: number,
  videoW: number,
  videoH: number,
  fit: VideoFit = "cover",
): { drawLeft: number; drawTop: number; drawW: number; drawH: number } | null {
  if (boxW <= 0 || boxH <= 0 || videoW <= 0 || videoH <= 0) return null;
  const scale = fit === "cover" ? Math.max(boxW / videoW, boxH / videoH) : Math.min(boxW / videoW, boxH / videoH);
  const drawW = videoW * scale;
  const drawH = videoH * scale;
  return {
    drawLeft: (boxW - drawW) / 2,
    drawTop: (boxH - drawH) / 2,
    drawW,
    drawH,
  };
}

/**
 * Map a pointer `(clientX, clientY)` on a `<video>` tile element to normalized video-frame
 * coordinates. Returns `null` when clicking outside letterboxed `contain` video or invalid dims.
 */
export function clientToVideoPoint(
  clientX: number,
  clientY: number,
  rect: BoxRect,
  videoWidth: number,
  videoHeight: number,
  rotated: boolean,
  fit: VideoFit = "cover",
): NormalizedVideoPoint | null {
  const box = renderedVideoBox(rect.width, rect.height, videoWidth, videoHeight, fit);
  if (!box) return null;

  const EPS = 1e-6;
  const localX = clientX - rect.left;
  const localY = clientY - rect.top;
  if (localX < -EPS || localY < -EPS || localX > rect.width + EPS || localY > rect.height + EPS) {
    return null;
  }

  const u = (localX - box.drawLeft) / box.drawW;
  const v = (localY - box.drawTop) / box.drawH;
  if (u < -EPS || v < -EPS || u > 1 + EPS || v > 1 + EPS) {
    return null;
  }

  const dispX = clamp01(u);
  const dispY = clamp01(v);
  return {
    dispX,
    dispY,
    rawX: rotated ? 1 - dispX : dispX,
    rawY: rotated ? 1 - dispY : dispY,
    overlayLeft: box.drawLeft / rect.width,
    overlayTop: box.drawTop / rect.height,
    overlayWidth: box.drawW / rect.width,
    overlayHeight: box.drawH / rect.height,
  };
}

/**
 * Plan a square crop window around a click point `(dispX, dispY)` in rendered video-frame space.
 * When `rotated` is true, the caller rotates the drawn slice 180deg so the detector sees cards
 * upright matching the rendered screen orientation.
 */
export function planClickCrop(
  videoWidth: number,
  videoHeight: number,
  dispX: number,
  dispY: number,
  opts?: { rotated?: boolean; boxFraction?: number; minSidePx?: number; outSize?: number },
): CropWindow {
  const rotated = opts?.rotated ?? false;
  const boxFraction = opts?.boxFraction ?? 0.45;
  const minSidePx = opts?.minSidePx ?? 240;
  const outSize = opts?.outSize ?? 480;

  const shortSide = Math.min(videoWidth, videoHeight);
  const side = Math.min(shortSide, Math.max(Math.min(shortSide, minSidePx), Math.round(shortSide * boxFraction)));

  const rawCenterX = (rotated ? 1 - clamp01(dispX) : clamp01(dispX)) * videoWidth;
  const rawCenterY = (rotated ? 1 - clamp01(dispY) : clamp01(dispY)) * videoHeight;

  const half = side / 2;
  const sx = Math.max(0, Math.min(videoWidth - side, rawCenterX - half));
  const sy = Math.max(0, Math.min(videoHeight - side, rawCenterY - half));

  return {
    sx: Math.round(sx),
    sy: Math.round(sy),
    sw: Math.round(side),
    sh: Math.round(side),
    outSize,
    rotated,
    videoWidth,
    videoHeight,
  };
}

/**
 * Map a card corner quad detected in `crop`'s output canvas (`[0..outSize]`) back into
 * normalized rendered video-frame coordinates (`[0..1]`), accounting for 180deg rotation.
 */
export function cropQuadToDispNorm(quad: Quad, crop: CropWindow): [number, number][] {
  return quad.map(([qx, qy]) => {
    const fx = clamp01(qx / crop.outSize);
    const fy = clamp01(qy / crop.outSize);
    if (!crop.rotated) {
      return [
        clamp01((crop.sx + fx * crop.sw) / crop.videoWidth),
        clamp01((crop.sy + fy * crop.sh) / crop.videoHeight),
      ];
    }
    // Crop pixels were rotated 180deg: (fx, fy) in canvas came from (sx + (1 - fx) * sw, sy + (1 - fy) * sh)
    // in raw pixels, whose display coord is 1 - rawCoord.
    const rawX = crop.sx + (1 - fx) * crop.sw;
    const rawY = crop.sy + (1 - fy) * crop.sh;
    return [
      clamp01(1 - rawX / crop.videoWidth),
      clamp01(1 - rawY / crop.videoHeight),
    ];
  });
}

/**
 * Map a normalized video-frame point `[0..1]` (`dispX, dispY` or a corner from `cropQuadToDispNorm`)
 * to percentage `[0..100, 0..100]` relative to a tile box with `object-fit: cover | contain`.
 */
export function videoNormToTilePercent(
  normX: number,
  normY: number,
  rectW: number,
  rectH: number,
  videoW: number,
  videoH: number,
  fit: VideoFit = "cover",
): [number, number] {
  const box = renderedVideoBox(rectW, rectH, videoW, videoH, fit);
  if (!box) return [normX * 100, normY * 100];
  const px = box.drawLeft + normX * box.drawW;
  const py = box.drawTop + normY * box.drawH;
  return [(px / rectW) * 100, (py / rectH) * 100];
}
