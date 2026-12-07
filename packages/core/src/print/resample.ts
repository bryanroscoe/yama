// Resizing a picture's pixels: Lanczos (three lobes), the sharp standard upscaler, and the step
// after the AI upscaler (which makes 4x) down to the size the sheet needs. Pure, so it runs in a
// worker and in tests.

/** RGBA pixels, row by row. */
export interface Pixels {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

const LOBES = 3;

function lanczos(x: number): number {
  if (x === 0) return 1;
  if (x <= -LOBES || x >= LOBES) return 0;
  const px = Math.PI * x;
  return (LOBES * Math.sin(px) * Math.sin(px / LOBES)) / (px * px);
}

/** For each output pixel along one axis: the first input pixel it reads, how many, and their weights (summing to 1). */
function weights(from: number, to: number): { start: Int32Array; taps: number; w: Float32Array } {
  const scale = to / from;
  // Shrinking widens the filter, so detail averages instead of aliasing.
  const stretch = Math.max(1, 1 / scale);
  const reach = LOBES * stretch;
  const taps = Math.ceil(reach) * 2 + 1;
  const start = new Int32Array(to);
  const w = new Float32Array(to * taps);
  for (let i = 0; i < to; i++) {
    const centre = (i + 0.5) / scale - 0.5;
    const first = Math.floor(centre - reach) + 1;
    start[i] = first;
    let sum = 0;
    for (let k = 0; k < taps; k++) {
      const v = lanczos((first + k - centre) / stretch);
      w[i * taps + k] = v;
      sum += v;
    }
    for (let k = 0; k < taps; k++) w[i * taps + k]! /= sum || 1;
  }
  return { start, taps, w };
}

const clampIndex = (i: number, n: number) => (i < 0 ? 0 : i >= n ? n - 1 : i);

/**
 * `src` resized to `width` x `height` with a Lanczos filter, edges extended. Alpha is resized
 * like the colours, so give it opaque pixels (a card with its corners filled in).
 */
export function lanczosResize(src: Pixels, width: number, height: number): Pixels {
  width = Math.max(1, Math.round(width));
  height = Math.max(1, Math.round(height));
  if (width === src.width && height === src.height) return { data: new Uint8ClampedArray(src.data), width, height };
  const sw = src.width;
  const sh = src.height;
  // Across first, into a band as tall as the source.
  const across = weights(sw, width);
  const mid = new Uint8ClampedArray(width * sh * 4);
  for (let y = 0; y < sh; y++) {
    const row = y * sw * 4;
    const out = y * width * 4;
    for (let x = 0; x < width; x++) {
      const s0 = across.start[x]!;
      const base = x * across.taps;
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let k = 0; k < across.taps; k++) {
        const wt = across.w[base + k]!;
        if (wt === 0) continue;
        const at = row + clampIndex(s0 + k, sw) * 4;
        r += src.data[at]! * wt;
        g += src.data[at + 1]! * wt;
        b += src.data[at + 2]! * wt;
        a += src.data[at + 3]! * wt;
      }
      mid[out + x * 4] = r;
      mid[out + x * 4 + 1] = g;
      mid[out + x * 4 + 2] = b;
      mid[out + x * 4 + 3] = a;
    }
  }
  // Then down.
  const down = weights(sh, height);
  const data = new Uint8ClampedArray(width * height * 4);
  const rowBytes = width * 4;
  // One output row's running sums.
  const acc = new Float32Array(rowBytes);
  for (let y = 0; y < height; y++) {
    const s0 = down.start[y]!;
    const base = y * down.taps;
    acc.fill(0);
    for (let k = 0; k < down.taps; k++) {
      const wt = down.w[base + k]!;
      if (wt === 0) continue;
      const row = clampIndex(s0 + k, sh) * rowBytes;
      for (let i = 0; i < rowBytes; i++) acc[i]! += mid[row + i]! * wt;
    }
    data.set(acc, y * rowBytes);
  }
  return { data, width, height };
}

/** A print's colour settings (percent; gamma 1 is none). */
export interface Colour {
  brightness: number;
  contrast: number;
  saturation: number;
  gamma: number;
}

export const changesColour = (c: Colour) => c.brightness !== 0 || c.contrast !== 0 || c.saturation !== 0 || c.gamma !== 1;

/**
 * Change the pixels' colour in place, for a printer that prints darker or duller than the screen:
 * gamma (above 1 lifts the shadows), then brightness (scales every channel), contrast (about mid
 * grey) and saturation (away from or toward each pixel's grey).
 */
export function adjustColour(px: Pixels, c: Colour): void {
  if (!changesColour(c)) return;
  const lut = new Uint8ClampedArray(256);
  const bright = 1 + c.brightness / 100;
  const contrast = 1 + c.contrast / 100;
  for (let v = 0; v < 256; v++) {
    let x = Math.pow(v / 255, 1 / c.gamma) * bright;
    x = (x - 0.5) * contrast + 0.5;
    lut[v] = Math.round(x * 255);
  }
  const sat = 1 + c.saturation / 100;
  const d = px.data;
  for (let i = 0; i < d.length; i += 4) {
    const r = lut[d[i]!]!;
    const g = lut[d[i + 1]!]!;
    const b = lut[d[i + 2]!]!;
    if (sat === 1) {
      d[i] = r;
      d[i + 1] = g;
      d[i + 2] = b;
    } else {
      const grey = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      d[i] = grey + (r - grey) * sat;
      d[i + 1] = grey + (g - grey) * sat;
      d[i + 2] = grey + (b - grey) * sat;
    }
  }
}
