// The whole-card crop scanner v2's art models take (docs/plans/scanner-hardware-accel.md, "The warp stays
// outside the graph"): the card corner to corner, stretched to a 224 × 224 square, each pixel sampled at
// its centre, bilinear, zeros past the frame, rounded half to even, then ImageNet-normalised, NCHW. The
// same arithmetic, in double precision, as the Android app's CardWarp.whole and the lab's
// scanner-lab/v2/common.py `warp_whole`, so a model reads the same numbers in the web view, in the app
// and in the lab's checks.

import type { Quad, RgbaImage } from "./types";

export const WHOLE = 224;
const MEAN = [0.485, 0.456, 0.406] as const;
const STD = [0.229, 0.224, 0.225] as const;

/** The homography from the unit square onto the quad (top-left first, clockwise): [a, b, c, d, e, f, g, h]. */
export function homography(q: Quad): number[] {
  const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = q;
  const dx1 = x1 - x2;
  const dx2 = x3 - x2;
  const dx3 = x0 - x1 + x2 - x3;
  const dy1 = y1 - y2;
  const dy2 = y3 - y2;
  const dy3 = y0 - y1 + y2 - y3;
  const den = dx1 * dy2 - dx2 * dy1;
  const g = (dx3 * dy2 - dx2 * dy3) / den;
  const h = (dx1 * dy3 - dx3 * dy1) / den;
  return [x1 - x0 + g * x1, x3 - x0 + h * x3, x0, y1 - y0 + g * y1, y3 - y0 + h * y3, y0, g, h];
}

/** Round half to even, as Java's Math.rint and NumPy's rint. */
export function rint(x: number): number {
  const r = Math.round(x);
  return Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r;
}

/** The whole card at `quad` as a normalised [1, 3, side, side] tensor's data (NCHW). `rounded`, if given, gets the 0..255 values. */
export function wholeCard(frame: RgbaImage, quad: Quad, side = WHOLE, rounded?: Uint8Array): Float32Array {
  const m = homography(quad);
  const { width: w, height: h, data } = frame;
  const plane = side * side;
  const out = new Float32Array(3 * plane);
  const det = m[0]! * (m[4]! - m[5]! * m[7]!) - m[1]! * (m[3]! - m[5]! * m[6]!) + m[2]! * (m[3]! * m[7]! - m[4]! * m[6]!);
  if (!m.every(Number.isFinite) || !Number.isFinite(det) || Math.abs(det) <= 1e-9) {
    rounded?.fill(0, 0, 3 * plane);
    for (let c = 0; c < 3; c += 1) {
      const zero = -MEAN[c]! / STD[c]!;
      out.fill(zero, c * plane, (c + 1) * plane);
    }
    return out;
  }
  const px = (x: number, y: number, c: number) => (x >= 0 && x < w && y >= 0 && y < h ? data[(y * w + x) * 4 + c]! : 0);
  for (let i = 0; i < side; i += 1) {
    const v = (i + 0.5) / side;
    for (let j = 0; j < side; j += 1) {
      const u = (j + 0.5) / side;
      const z = m[6]! * u + m[7]! * v + 1;
      const x = (m[0]! * u + m[1]! * v + m[2]!) / z;
      const y = (m[3]! * u + m[4]! * v + m[5]!) / z;
      const bad = !Number.isFinite(z) || Math.abs(z) < 1e-9 || !Number.isFinite(x) || !Number.isFinite(y);
      const x0 = Math.floor(x);
      const y0 = Math.floor(y);
      const fx = x - x0;
      const fy = y - y0;
      for (let c = 0; c < 3; c += 1) {
        const s = bad ? 0 : (1 - fx) * (1 - fy) * px(x0, y0, c) + fx * (1 - fy) * px(x0 + 1, y0, c) + (1 - fx) * fy * px(x0, y0 + 1, c) + fx * fy * px(x0 + 1, y0 + 1, c);
        const r = Number.isFinite(s) ? Math.min(255, Math.max(0, rint(s))) : 0;
        if (rounded) rounded[c * plane + i * side + j] = r;
        out[c * plane + i * side + j] = (r / 255 - MEAN[c]!) / STD[c]!;
      }
    }
  }
  return out;
}
