// Draws what mark.ts saw on a strip's left half: letters of each row (green), every other blob (grey),
// for looking at a misread. `node mark-debug.mjs OUT_DIR strip.jpg...` (run where the photos are).
import { readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import jpeg from "jpeg-js";
import { inkBlobs, letterRows, MARK_SEARCH_WIDTH, readMarkGlyph } from "../../web/src/scanner/mark";
import { toGray } from "../../web/src/scanner/image";

const [outDir, ...files] = process.argv.slice(2);
for (const f of files) {
  const raw = jpeg.decode(readFileSync(f), { useTArray: true, formatAsRGBA: true });
  const img = { width: raw.width, height: raw.height, data: new Uint8ClampedArray(raw.data) };
  const g = toGray(img);
  const W = Math.round(img.width * MARK_SEARCH_WIDTH);
  const out = new Uint8Array(W * img.height * 2 * 4);
  const put = (x: number, y: number, c: number[]) => {
    if (x < 0 || x >= W || y < 0 || y >= img.height * 2) return;
    const p = (y * W + x) * 4;
    out[p] = c[0]!;
    out[p + 1] = c[1]!;
    out[p + 2] = c[2]!;
    out[p + 3] = 255;
  };
  for (let y = 0; y < img.height; y += 1) for (let x = 0; x < W; x += 1) {
    const p = (y * img.width + x) * 4;
    put(x, y, [img.data[p]!, img.data[p + 1]!, img.data[p + 2]!]);
    const v = g.data[y * img.width + x]! >> 1;
    put(x, y + img.height, [v, v, v]);
  }
  const box = (b: { x0: number; y0: number; x1: number; y1: number }, c: number[], dy: number) => {
    for (let x = b.x0; x <= b.x1; x += 1) { put(x, b.y0 + dy, c); put(x, b.y1 + dy, c); }
    for (let y = b.y0; y <= b.y1; y += 1) { put(b.x0, y + dy, c); put(b.x1, y + dy, c); }
  };
  for (const dark of [false, true]) {
    const blobs = inkBlobs(g, W, dark, Math.max(2, Math.round(img.width * 0.02))).blobs;
    const rows = letterRows(blobs, img.width);
    const inRow = new Set(rows.flatMap((r) => r.letters));
    for (const r of rows) console.log(dark ? "dark" : "light", "row h", r.h, r.letters.map((b) => `${b.x0},${b.y0} ${b.x1 - b.x0 + 1}x${b.y1 - b.y0 + 1}`).join(" | "));
    for (const b of blobs) if (b.area > 3) box(b, inRow.has(b) ? (dark ? [255, 0, 255] : [0, 255, 0]) : [90, 90, 160], img.height);
  }
  const r = readMarkGlyph(img);
  writeFileSync(join(outDir, basename(dirname(f)).slice(0, 8) + ".jpg"), jpeg.encode({ width: W, height: img.height * 2, data: out }, 85).data);
  console.log(basename(dirname(f)).slice(0, 8), JSON.stringify(r));
}
