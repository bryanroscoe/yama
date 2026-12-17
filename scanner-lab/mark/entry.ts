// The finish-mark backfill's reader (scanner-lab/mark/README.md): for each saved scan photo's strip,
// what the collector line's mark says by its shape (web/src/scanner/mark.ts) and by its text, read
// with the browser's OCR (PaddleOCR, paddle.ts) the way the scanner reads a line (pipeline.ts
// `readCollectorLines`, evidence.ts `finishMarks`). Bundled by build.mjs into one file run with Node
// where the photos are (saget): people's photos never leave it.
//
//   node mark-backfill.mjs --manifest m.jsonl --out results.jsonl [--paddle DIR]
//
// Each manifest line: {"id", "strip": path to strip.jpg, "set": the label's set code}. Each output
// line: {"id", "glyph": GlyphRead, "text": the reads, "votes": MarkVotes, "ms"}.
import { readFileSync, writeFileSync, appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import jpeg from "jpeg-js";
import { readMarkGlyph } from "../../web/src/scanner/mark";
import { finishMarks } from "../../web/src/scanner/evidence";
import { readCollectorLines } from "../../web/src/scanner/pipeline";
import { stripQuad } from "../../web/src/scanner/crops";
import { createPaddleOcr, type OrtLike } from "../../web/src/scanner/paddle";
import type { OcrEngine } from "../../web/src/scanner/types";

const args = process.argv.slice(2);
const opt = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i < 0 ? undefined : args[i + 1];
};
const manifest = opt("manifest");
const out = opt("out");
if (!manifest || !out) throw new Error("--manifest and --out are needed");
const paddleDir = opt("paddle");

async function paddle(dir: string): Promise<OcrEngine> {
  const ort = (await import("onnxruntime-web")) as unknown as OrtLike & { env: { wasm: { numThreads: number } } };
  ort.env.wasm.numThreads = 1;
  return createPaddleOcr(ort, { rec: readFileSync(join(dir, "rec.onnx")), det: readFileSync(join(dir, "det.onnx")), dict: readFileSync(join(dir, "dict.txt"), "utf8") });
}

const ocr = paddleDir ? await paddle(paddleDir) : null;
const done = new Set<string>();
if (existsSync(out)) {
  for (const l of readFileSync(out, "utf8").split("\n")) if (l) done.add((JSON.parse(l) as { id: string }).id);
} else writeFileSync(out, "");
const rows = readFileSync(manifest, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { id: string; strip: string; set?: string });
let n = 0;
for (const r of rows) {
  if (done.has(r.id)) continue;
  if (!existsSync(r.strip)) continue;
  const t0 = performance.now();
  const raw = jpeg.decode(readFileSync(r.strip), { useTArray: true, formatAsRGBA: true });
  const img = { width: raw.width, height: raw.height, data: new Uint8ClampedArray(raw.data.buffer, raw.data.byteOffset, raw.data.byteLength) };
  const set = r.set?.toUpperCase();
  const glyph = readMarkGlyph(img, set ? { setLength: set.length } : {});
  const glyphAny = set ? readMarkGlyph(img) : glyph;
  const t1 = performance.now();
  const text: string[] = [];
  if (ocr) for await (const t of readCollectorLines(img, stripQuad(img.width, img.height), ocr, { skipRight: () => true, maxLeft: () => 2 })) text.push(t);
  const votes = set ? finishMarks(text, [set]) : null;
  appendFileSync(out, JSON.stringify({ id: r.id, w: img.width, h: img.height, glyph, glyphAny, text, votes, glyph_ms: Math.round(t1 - t0), ms: Math.round(performance.now() - t0) }) + "\n");
  n += 1;
  if (n % 50 === 0) console.log(`${n} read`);
}
console.log(`done: ${n} read`);
