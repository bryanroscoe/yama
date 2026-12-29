// Shared with Card Maker, which copies this folder as it is: see README.md here before changing it.
import { STUDIO3_TEMPLATE, STUDIO3_TEMPLATE_SECTIONS } from "./studio3Template";

/** The cutting mat Silhouette Studio is set to: standard sticky 12 × 12 in or the Cameo 5 Electrostatic Mat (12 × 12 in). */
export const CUT_MATS = ["sticky", "electrostatic"] as const;
export type CutMat = (typeof CUT_MATS)[number];

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Writes a Silhouette Studio 5 document (.studio3) holding the card cut lines with the page, mat,
 * and registration marks already set up: US Letter or A4 (portrait or landscape), CAMEO 5, Standard
 * 12 × 12 in sticky mat (`12x12`) or Cameo 5 Electrostatic Mat 12 × 12 in (`electrostatic_12x12`),
 * and 3 registration marks at 10 mm inset. Opens in Silhouette Studio Free (Basic) Edition with no
 * manual Page Setup or Print & Cut configuration.
 *
 * The format is Studio's own and undocumented. This fills in a real Studio-made document
 * (studio3Template.ts, MIT-licensed from Silhouette Card Maker's letter-jumbo-v2.studio3) rather
 * than writing one from scratch. Verified against real Studio 5 exports for both sticky 12×12
 * (letter-standard-v6.studio3) and Electrostatic 12×12 (Cameo 5 ES mat):
 *
 * - The file is a 1024-byte header listing 14 section sizes (u64 LE), then the sections in order.
 * - Section 0 is the document, containing THREE PageSetup copies (copy 0 in head, copies 1 & 2 in
 *   tail). Each copy holds the mat descriptor struct (with the mat id string TWICE — 6 total
 *   occurrences!), page dimensions, mat position, paper spec string (`constant:letter` or `custom`
 *   in copies 0 & 1; `auto:auto` in copy 2), `Scene_regmarks` (`defn_absolute`, `defn_media` insets,
 *   `defn_xywh`), mark length (twice per copy), cut border, and portrait orientation flag. Switching
 *   from `12x12` (72 B) to `electrostatic_12x12` (100 B) grows each PageSetup by 28 bytes and shifts
 *   the active mat height from 304.8 mm to 297.0 mm.
 * - Studio 5 hardcodes `force_portrait = true` on `electrostatic_12x12` (`metrics.compute_values`
 *   enforces `width <= height`, snapping any `279.4 × 215.9` page back to Portrait and ignoring the
 *   Landscape button). For landscape Letter on the Electrostatic Mat, we therefore write a square
 *   `custom` `279.4 × 279.4 mm` (`11 × 11 in`) virtual page (`width <= height`, fitting inside
 *   `304.8 × 297.0 mm` at `matPos = (12.70, 8.80)`) with `bottom inset = 73.5076 mm` (`2.894 in`) in
 *   both legacy `PageSetup` (`ps + 0x16`) and `Scene_regmarks.defn_media` (`media + 0x44`), plus
 *   `virtualH = 279.4` in each Polygon's inch coordinates and transform. That places all 3 marks,
 *   the red cut border (`259.4 × 195.9 mm`), all 8 cards, and the GPGL `TB123` job at the exact
 *   coordinates of a landscape Letter sheet aligned to the top-left of the virtual page.
 * - A4 is `constant:a4` with a page of exactly 210 × 297 mm, a cut border of 200 × 287 mm and, on the
 *   sticky mat, `matPos = (47.4, 3.9)`: read from the A4 documents inside Silhouette Studio 5 itself
 *   (its A4 font template). Turned landscape it is written as landscape Letter is; Silhouette Card
 *   Maker's a4-standard-v5.studio3, made in Studio, has the same fields and cutter job, on a page
 *   typed as 11.69 × 8.27 in with no paper named. Landscape A4 on the Electrostatic Mat takes the
 *   square page as Letter does: `297 × 297 mm` at `matPos = (3.90, 0.00)` with `bottom inset =
 *   97.0076 mm`. That is the mat's whole active height, as tall as the page in Studio's own
 *   Electrostatic Mat document (295 × 297 mm); the sheet fills only its top 210 mm, so no cut comes
 *   near the edge. Nothing A4 on the Electrostatic Mat has been checked against a file Studio saved,
 *   and no A4 file written here had been opened in Studio or cut (29 December 2026).
 * - Each cut shape is a fixed-size "Polygon" record (0x4d1 bytes) holding 12 rounded-rectangle
 *   Bézier nodes twice: in inches (with an inch->mm transform) and in mm from the page top-left.
 * - A group record after the shapes holds the bounding box around all cut shapes.
 * - Sections 4–6 cache the cutter job (GPGL, XOR 0xA9) in 1/20 mm from the cut border's corner:
 *   section 6 (`sendJob`) begins with `TG12` for Electrostatic Mat vs `TG1` for sticky mat, and
 *   section 4 (`jobInfo`) sets ints[96] = 0 for Electrostatic vs 2 for sticky.
 * - Section 2 is a 512×512 1-bit PNG thumbnail and section 3 a raster preview; Studio redraws both.
 */

/** Studio keeps the 10 mm inset as typed in inches, 0.394 in. The printed marks sit at 10 mm. */
const STUDIO_INSET = 0.394 * 25.4;

// Offsets inside the original sticky template's Section 0 (before any mat-struct splice).
const DOC_LEN = 0x0e; // u32: bytes of the document record (encloses Copy #0 and shape tree)
const TREE_LEN = 0x3c6; // u32: bytes of the shape tree, counted from this field
const TREE_COUNT = 0x3ca; // u32: the layer record plus one per shape
const POLY_AT = 0x66c;
const POLY_SIZE = 0x4d1;
const TEMPLATE_POLYS = 2;
const TAIL_AT = POLY_AT + POLY_SIZE * TEMPLATE_POLYS;
// Offsets inside the original tail (after the shapes, before Copy #1 & Copy #2): group box & serial.
const GROUP_XFORM = 0x1341;
const GROUP_BOX = 0x1365;
const GROUP_SERIAL = 0x138c;
// Offsets inside a Polygon shape record.
const REC_INCH_NODES = 0x1cd;
const REC_XFORM = 0x325;
const REC_BOX = 0x349;
const REC_MM_NODES = 0x378;
const REC_SERIAL = 0x471;
// 0x495..0x499 is the u32 string length (32); the 32-char ASCII hex id starts at 0x499.
const REC_ID = 0x499;

const hex = (s: string) => Uint8Array.from(s.match(/../g)!.map((v) => parseInt(v, 16)));

/** 72-byte mat descriptor for `12x12` (324.8 × 344.8 mm, margins 10.0 / 20.0 -> active 304.8 × 304.8 mm). */
const STICKY_MAT = hex(
  "0147000000050000003132783132" +
    "6666a2436666ac43000020410000a041" +
    "000000000100002041e3e2623fe3e2623fe3e2623f0000803f" +
    "0000000000000000050000003132783132",
);

/** 100-byte mat descriptor for `electrostatic_12x12` (324.8 × 335.4 mm, margins 10.0 / 19.2 -> active 304.8 × 297.0 mm). */
const ELECTROSTATIC_MAT = hex(
  "016300000013000000656c656374726f7374617469635f3132783132" +
    "6666a24333b3a743000020419a999941" +
    "000000000100002041a09f1f3fa2a1213fa4a3233f0000803f" +
    "000000000000000013000000656c656374726f7374617469635f3132783132",
);

const MEDIA_TAG = hex("050000006d65646961"); // u32(5) + "media"
const LETTER_PAPER = hex("0f000000636f6e7374616e743a6c6574746572"); // u32(15) + "constant:letter"
const A4_PAPER = hex("0b000000636f6e7374616e743a6134"); // u32(11) + "constant:a4"
const CUSTOM_PAPER = hex("06000000637573746f6d"); // u32(6) + "custom"
const ES_MAT_DELTA = ELECTROSTATIC_MAT.length - STICKY_MAT.length; // +28 bytes per PageSetup copy

/** The papers a .studio3 file can be set up for, portrait, mm. */
export const STUDIO_PAPERS = { letter: { w: 215.9, h: 279.4 }, a4: { w: 210, h: 297 } } as const;
export type StudioPaper = keyof typeof STUDIO_PAPERS;

/**
 * Which of them a page is, either way up, or null for any other size. A page a hair longer than A4
 * isn't: A4 is already as tall as the Electrostatic Mat's active height.
 */
export function studioPaper(pageW: number, pageH: number): StudioPaper | null {
  if (Math.max(pageW, pageH) > STUDIO_PAPERS.a4.h) return null;
  const near = (a: number, b: number) => Math.abs(a - b) < 0.05;
  const is = ({ w, h }: { w: number; h: number }) => (near(pageW, w) && near(pageH, h)) || (near(pageW, h) && near(pageH, w));
  return (Object.keys(STUDIO_PAPERS) as StudioPaper[]).find((k) => is(STUDIO_PAPERS[k])) ?? null;
}

/**
 * Corner radius used for square cards in .studio3. Every shape is written from Studio's own
 * 12-node rounded-rectangle record, so a square card gets a 0.2 mm corner (four GPGL steps, well
 * under blade offset and invisible on card) instead of degenerate zero-length Bézier handles.
 */
export const STUDIO_SQUARE_CORNER = 0.2;

interface Node {
  x: number;
  y: number;
  in?: [number, number];
  out?: [number, number];
  mid?: boolean;
}

/** A rounded rectangle as Studio draws one: three nodes per corner, starting at the top edge's right end, clockwise. */
export function roundedRectNodes(t: Rect, r: number): Node[] {
  const k = r * (4 / 3) * Math.tan(Math.PI / 16); // handle length of a 45° arc
  const d = k / Math.SQRT2;
  const c = r / Math.SQRT2;
  const { x, y, w, h } = t;
  const R = x + w;
  const B = y + h;
  return [
    { x: R - r, y, out: [k, 0] },
    { x: R - r + c, y: y + r - c, in: [-d, -d], out: [d, d], mid: true },
    { x: R, y: y + r, in: [0, -k] },
    { x: R, y: B - r, out: [0, k] },
    { x: R - r + c, y: B - r + c, in: [d, -d], out: [-d, d], mid: true },
    { x: R - r, y: B, in: [k, 0] },
    { x: x + r, y: B, out: [-k, 0] },
    { x: x + r - c, y: B - r + c, in: [d, d], out: [-d, -d], mid: true },
    { x, y: B - r, in: [0, k] },
    { x, y: y + r, out: [0, -k] },
    { x: x + r - c, y: y + r - c, in: [-d, d], out: [d, -d], mid: true },
    { x: x + r, y, in: [-k, 0] },
  ];
}

class Bytes {
  private parts: number[] = [];
  u8(v: number) {
    this.parts.push(v & 0xff);
  }
  u32(v: number) {
    for (let i = 0; i < 4; i++) this.parts.push((v >>> (8 * i)) & 0xff);
  }
  f32(v: number) {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setFloat32(0, v, true);
    this.parts.push(...b);
  }
  get bytes() {
    return Uint8Array.from(this.parts);
  }
}

function handle(out: Bytes, h: [number, number] | undefined, scale: number) {
  out.u8(h ? 1 : 0);
  if (h) {
    out.f32(h[0] / scale);
    out.f32(h[1] / scale);
  }
}

/** The outline in inches, each node wrapped as `01 <length> ...` with a smooth flag. */
function inchNodes(nodes: Node[], pageH: number): Uint8Array {
  const out = new Bytes();
  for (const n of nodes) {
    const body = new Bytes();
    body.f32(n.x / 25.4);
    body.f32((n.y - pageH) / 25.4);
    handle(body, n.in, 25.4);
    handle(body, n.out, 25.4);
    body.u8(0);
    body.u8(n.mid ? 1 : 0);
    body.u8(0);
    const b = body.bytes;
    out.u8(1);
    out.u32(b.length + 4);
    for (const v of b) out.u8(v);
  }
  return out.bytes;
}

/** The outline in mm from the page's top left. */
function mmNodes(nodes: Node[]): Uint8Array {
  const out = new Bytes();
  for (const n of nodes) {
    out.f32(n.x);
    out.f32(n.y);
    handle(out, n.in, 1);
    handle(out, n.out, 1);
  }
  return out.bytes;
}

const floats = (vals: number[]) => {
  const b = new Bytes();
  vals.forEach((v) => b.f32(v));
  return b.bytes;
};

/** Stable 32-hex-char id for a shape record. */
function recordId(seed: string): string {
  let out = "";
  for (let round = 0; round < 4; round++) {
    let h = 0x811c9dc5 ^ round;
    for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 0x01000193);
    out += (h >>> 0).toString(16).padStart(8, "0");
  }
  return out;
}

function shapeRecord(template: Uint8Array, nodes: Node[], box: Rect, pageH: number, serial: number, id: string): Uint8Array {
  const rec = template.slice();
  const put = (at: number, b: Uint8Array) => rec.set(b, at);
  const inch = inchNodes(nodes, pageH);
  const mm = mmNodes(nodes);
  if (REC_INCH_NODES + inch.length !== REC_XFORM || REC_MM_NODES + mm.length !== REC_SERIAL - 1) {
    throw new Error("Studio shape record doesn't fit its template");
  }
  put(REC_INCH_NODES, inch);
  put(REC_XFORM, floats([25.4, 0, 0, 0, 25.4, pageH, 0, 0, 1]));
  put(REC_BOX, floats([box.x + box.w / 2, box.y + box.h / 2, box.w / 2, 0, 0, box.h / 2]));
  put(REC_MM_NODES, mm);
  new DataView(rec.buffer).setUint32(REC_SERIAL, serial, true);
  put(REC_ID, new TextEncoder().encode(id));
  return rec;
}

const machine = (x: number, y: number): [number, number] => [
  Math.round((y - STUDIO_INSET) * 20),
  Math.round((x - STUDIO_INSET) * 20),
];

/** The cutter path of one shape as Studio caches it: from the top-left corner's middle, clockwise. */
function gpglShape(nodes: Node[]): string[] {
  const order = [10, 11, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const out: string[] = [];
  for (let i = 0; i < order.length - 1; i++) {
    const a = nodes[order[i]!]!;
    const b = nodes[order[i + 1]!]!;
    if (a.out && b.in) {
      const pts = [
        machine(a.x, a.y),
        machine(a.x + a.out[0], a.y + a.out[1]),
        machine(b.x + b.in[0], b.y + b.in[1]),
        machine(b.x, b.y),
      ];
      out.push(`BZ${i === 0 ? 0 : 1},${pts.map((p) => p.join(",")).join(",")},0`);
    } else {
      const p = machine(a.x, a.y);
      const q = machine(b.x, b.y);
      out.push(`E${q[0] - p[0]},${q[1] - p[1]}`);
    }
  }
  return out;
}

const xor = (text: string) => Uint8Array.from(new TextEncoder().encode(text), (v) => v ^ 0xa9);

function crcTable(): Uint32Array {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
}
const CRC = crcTable();
const crc32 = (b: Uint8Array) => {
  let c = 0xffffffff;
  for (const v of b) c = CRC[(c ^ v) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

/** A 512 × 512 two-colour PNG of the page and its cut lines, stored without compression. */
export function thumbnailPng(pageW: number, pageH: number, outlines: Node[][]): Uint8Array {
  const size = 512;
  const rowBytes = size / 8;
  const px = new Uint8Array(size * rowBytes);
  const scale = (size - 16) / Math.max(pageW, pageH);
  const ox = (size - pageW * scale) / 2;
  const oy = (size - pageH * scale) / 2;
  const dot = (x: number, y: number) => {
    const i = Math.round(ox + x * scale);
    const j = Math.round(oy + y * scale);
    if (i >= 0 && j >= 0 && i < size && j < size) px[j * rowBytes + (i >> 3)]! |= 0x80 >> (i & 7);
  };
  const line = (x0: number, y0: number, x1: number, y1: number) => {
    const steps = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) * scale * 2));
    for (let s = 0; s <= steps; s++) dot(x0 + ((x1 - x0) * s) / steps, y0 + ((y1 - y0) * s) / steps);
  };
  line(0, 0, pageW, 0);
  line(pageW, 0, pageW, pageH);
  line(pageW, pageH, 0, pageH);
  line(0, pageH, 0, 0);
  for (const nodes of outlines) {
    nodes.forEach((n, i) => {
      const m = nodes[(i + 1) % nodes.length]!;
      line(n.x, n.y, m.x, m.y);
    });
  }
  const raw = new Uint8Array(size * (rowBytes + 1));
  for (let j = 0; j < size; j++) raw.set(px.subarray(j * rowBytes, (j + 1) * rowBytes), j * (rowBytes + 1) + 1);

  const zlib = new Bytes();
  zlib.u8(0x78);
  zlib.u8(0x01);
  for (let at = 0; at < raw.length; at += 0xffff) {
    const n = Math.min(0xffff, raw.length - at);
    zlib.u8(at + n >= raw.length ? 1 : 0);
    zlib.u8(n & 0xff);
    zlib.u8(n >> 8);
    zlib.u8(~n & 0xff);
    zlib.u8((~n >> 8) & 0xff);
    for (let i = 0; i < n; i++) zlib.u8(raw[at + i]!);
  }
  let a = 1;
  let b = 0;
  for (const v of raw) {
    a = (a + v) % 65521;
    b = (b + a) % 65521;
  }
  const adler = ((b << 16) | a) >>> 0;
  for (let i = 3; i >= 0; i--) zlib.u8((adler >>> (8 * i)) & 0xff);

  const chunk = (type: string, data: Uint8Array) => {
    const out = new Bytes();
    for (let i = 3; i >= 0; i--) out.u8((data.length >>> (8 * i)) & 0xff);
    const td = new Uint8Array(4 + data.length);
    td.set(new TextEncoder().encode(type));
    td.set(data, 4);
    for (const v of td) out.u8(v);
    const c = crc32(td);
    for (let i = 3; i >= 0; i--) out.u8((c >>> (8 * i)) & 0xff);
    return out.bytes;
  };
  const ihdr = new Uint8Array([0, 0, 2, 0, 0, 0, 2, 0, 1, 3, 0, 0, 0]);
  return concat([
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("PLTE", new Uint8Array([255, 255, 255, 40, 40, 40])),
    chunk("IDAT", zlib.bytes),
    chunk("IEND", new Uint8Array()),
  ]);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function findBytes(buf: Uint8Array, needle: Uint8Array, from = 0): number {
  outer: for (let i = from; i + needle.length <= buf.length; i++) {
    for (let j = 0; j < needle.length; j++) if (buf[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

function findAllBytes(buf: Uint8Array, needle: Uint8Array): number[] {
  const hits: number[] = [];
  let at = 0;
  while (true) {
    const hit = findBytes(buf, needle, at);
    if (hit < 0) return hits;
    hits.push(hit);
    at = hit + needle.length;
  }
}

interface PageSetupPatch {
  page: [number, number];
  matPos: [number, number];
  cutBorder: [number, number];
  markLen: number;
  insets23?: [number, number];
  paperSpec?: Uint8Array;
  regMarks?: {
    insets: [number, number, number, number]; // Scene_regmarks defn_media [left, top, right, bottom] at media + 0x38
    rect: [number, number, number, number]; // [x0, y0, x1, y1] -> defn_absolute (media + 0x0e) and defn_xywh (media + 0x4d)
  };
  portraitFlag?: 0 | 1;
  outerDeltaAt?: number; // signed offset relative to ps start (e.g. -4 for Copy #1, -8 for Copy #2)
}

/**
 * Patches every PageSetup copy inside `part` (Copy #0 in `head`, Copies #1 and #2 in `tail`),
 * optionally replacing the 72-byte `12x12` mat descriptor with the 100-byte `electrostatic_12x12`
 * descriptor and/or replacing `constant:letter` with another paper, updating all enclosing length fields.
 */
function patchPageSetups(part: Uint8Array, mat: CutMat, specs: PageSetupPatch[]): Uint8Array {
  const positions = findAllBytes(part, STICKY_MAT);
  if (positions.length !== specs.length) {
    throw new Error(`Studio template: expected ${specs.length} PageSetup mat descriptors, found ${positions.length}`);
  }
  const matDelta = mat === "electrostatic" ? ES_MAT_DELTA : 0;
  const matBytes = mat === "electrostatic" ? ELECTROSTATIC_MAT : STICKY_MAT;
  const pieces: Uint8Array[] = [];
  let cursor = 0;
  // Work copy so pre-mat and post-mat fields are patched in place cleanly before splicing.
  const work = part.slice();
  const view = new DataView(work.buffer, work.byteOffset, work.byteLength);

  for (let i = 0; i < positions.length; i++) {
    const matPos = positions[i]!;
    const spec = specs[i]!;
    const ps = matPos - 0x56;
    if (ps < 0 || work[ps] !== 0x01) {
      throw new Error(`Studio template: unexpected PageSetup header at copy ${i}`);
    }
    const media = findBytes(work, MEDIA_TAG, matPos + STICKY_MAT.length);
    if (media < 0) throw new Error(`Studio template: missing media tag at copy ${i}`);

    let paperPos = -1;
    let paperDelta = 0;
    if (spec.paperSpec) {
      paperPos = findBytes(work, LETTER_PAPER, matPos + STICKY_MAT.length);
      if (paperPos < 0 || paperPos >= media) {
        throw new Error(`Studio template: missing constant:letter paper spec at copy ${i}`);
      }
      paperDelta = spec.paperSpec.length - LETTER_PAPER.length;
    }

    // Update enclosing container lengths for any mat or paper-spec length change.
    const copyDelta = matDelta + paperDelta;
    if (copyDelta) {
      view.setUint32(ps + 1, view.getUint32(ps + 1, true) + copyDelta, true);
      if (spec.outerDeltaAt !== undefined) {
        const at = ps + spec.outerDeltaAt;
        view.setUint32(at, view.getUint32(at, true) + copyDelta, true);
      }
    }

    // Fields before mat struct (relative to ps).
    if (spec.insets23) work.set(floats(spec.insets23), ps + 0x12);
    work.set(floats([spec.markLen]), ps + 0x22);
    work.set(floats(spec.page), ps + 0x2e);
    work.set(floats(spec.matPos), ps + 0x4a);

    // Fields after mat struct (relative to media tag, on un-spliced `work`).
    work.set(floats([spec.markLen]), media - 0x20);
    work.set(floats(spec.cutBorder), media - 0x08);
    if (spec.regMarks) {
      const [x0, y0, x1, y1] = spec.regMarks.rect;
      work.set(floats([x0, y0, x1, y1]), media + 0x0e);
      work.set(floats(spec.regMarks.insets), media + 0x38);
      work.set(floats([x0, y0, x1 - x0, y1 - y0]), media + 0x4d);
    }
    if (spec.portraitFlag !== undefined) work[media + 0xe2] = spec.portraitFlag;

    pieces.push(work.subarray(cursor, matPos));
    pieces.push(matBytes);
    cursor = matPos + STICKY_MAT.length;

    if (spec.paperSpec) {
      pieces.push(work.subarray(cursor, paperPos));
      pieces.push(spec.paperSpec);
      cursor = paperPos + LETTER_PAPER.length;
    }
  }
  pieces.push(work.subarray(cursor));
  return concat(pieces);
}

let templateBytes: Uint8Array | null = null;
function template(): Uint8Array {
  templateBytes ??= Uint8Array.from(atob(STUDIO3_TEMPLATE), (c) => c.charCodeAt(0));
  return templateBytes;
}

/** Splits the stored template into its sections (null for the ones written fresh). */
function templateSections(): (Uint8Array | null)[] {
  const t = template();
  let at = 0x400;
  return STUDIO3_TEMPLATE_SECTIONS.map((size) => {
    if (size === null) return null;
    const s = t.slice(at, at + size);
    at += size;
    return s;
  });
}

/**
 * The .studio3 file for one sheet's cuts. `trims` are the cards' trim boxes in mm from the page's
 * top left (already shifted by cutShiftX/cutShiftY if any); the cut follows each box with `radius`
 * mm corners, configured for either the standard sticky `12x12` mat or the Cameo 5 Electrostatic
 * 12 × 12 in mat (`electrostatic_12x12`). The page is US Letter or A4 (`studioPaper`); the caller
 * refuses any other.
 */
export function cutTemplateStudio3(
  pageW: number,
  pageH: number,
  trims: Rect[],
  radius: number,
  registrationLength: number,
  mat: CutMat = "sticky",
): Uint8Array {
  if (!trims.length) throw new Error("Nothing to cut");
  const portrait = pageH >= pageW;
  const es = mat === "electrostatic";
  // Studio 5 hardcodes `force_portrait = true` on `electrostatic_12x12` (enforcing width <= height),
  // so a landscape sheet uses a square `custom` virtual page as wide as it (279.4 mm for Letter, 297 mm
  // for A4) with a larger bottom mark inset (73.51 or 97.01 mm) that puts all 3 marks and all cut
  // paths at exact landscape coords.
  const esLandscape = es && !portrait;
  const virtualH = esLandscape ? pageW : pageH;
  const bottomInset = esLandscape ? virtualH - pageH + STUDIO_INSET : STUDIO_INSET;
  // The paper to name instead of the template's Letter.
  const paperSpec = esLandscape ? CUSTOM_PAPER : studioPaper(pageW, pageH) === "a4" ? A4_PAPER : undefined;
  const sections = templateSections();
  const doc = sections[0]!;

  // Slice head, shape record template, and tail at original sticky offsets before any splice.
  const rawHead = doc.slice(0, POLY_AT);
  const polyTemplate = doc.slice(POLY_AT, POLY_AT + POLY_SIZE);
  const rawTail = doc.slice(TAIL_AT);

  const lengthMm = Math.round((registrationLength / 25.4) * 1000) * 0.0254; // as Studio stores a typed inch value
  const activeW = 304.8;
  const activeH = es ? 297.0 : 304.8;
  const matPos: [number, number] = [(activeW - pageW) / 2, (activeH - virtualH) / 2];
  const cutBorder: [number, number] = [pageW - 10, pageH - 10];

  // Shapes (inch coordinates and transform use virtualH so mm coordinates stay anchored at page top-left).
  const outlines = trims.map((t) => roundedRectNodes(t, Math.min(radius, t.w / 2, t.h / 2)));
  const records = outlines.map((nodes, i) =>
    shapeRecord(polyTemplate, nodes, trims[i]!, virtualH, 0x076000 + 0x13 * i, recordId(`${i}:${JSON.stringify(trims[i])}:${radius}`)),
  );

  // Patch group bounding box and tree/doc lengths at original offsets BEFORE splicing mat/paper structs.
  const x0 = Math.min(...trims.map((t) => t.x));
  const y0 = Math.min(...trims.map((t) => t.y));
  const x1 = Math.max(...trims.map((t) => t.x + t.w));
  const y1 = Math.max(...trims.map((t) => t.y + t.h));
  rawTail.set(floats([x1 - x0, 0, x0, 0, y1 - y0, y0, 0, 0, 1]), GROUP_XFORM);
  rawTail.set(floats([(x0 + x1) / 2, (y0 + y1) / 2, (x1 - x0) / 2, 0, 0, (y1 - y0) / 2]), GROUP_BOX);
  new DataView(rawTail.buffer).setUint32(GROUP_SERIAL, 0x076000 + 0x13 * trims.length, true);

  const grow = (trims.length - TEMPLATE_POLYS) * POLY_SIZE;
  const copy0Delta = (es ? ES_MAT_DELTA : 0) + (paperSpec ? paperSpec.length - LETTER_PAPER.length : 0);
  const hv = new DataView(rawHead.buffer);
  hv.setUint32(TREE_LEN, hv.getUint32(TREE_LEN, true) + grow, true);
  hv.setUint32(TREE_COUNT, trims.length + 1, true);
  // DOC_LEN encloses Copy #0 and the shape tree (not Copy #1 or Copy #2).
  hv.setUint32(DOC_LEN, hv.getUint32(DOC_LEN, true) + grow + copy0Delta, true);

  // Patch all 3 PageSetup copies (Copy #0 in head; Copy #1 & Copy #2 in tail).
  const esLandRegMarks = esLandscape
    ? {
        insets: [STUDIO_INSET, STUDIO_INSET, STUDIO_INSET, bottomInset] as [number, number, number, number],
        rect: [STUDIO_INSET, STUDIO_INSET, pageW - STUDIO_INSET, pageH - STUDIO_INSET] as [number, number, number, number],
      }
    : undefined;
  const head = patchPageSetups(rawHead, mat, [
    {
      page: [pageW, virtualH],
      matPos,
      cutBorder,
      markLen: lengthMm,
      insets23: esLandscape ? [STUDIO_INSET, bottomInset] : undefined,
      paperSpec,
      regMarks: esLandRegMarks,
      portraitFlag: portrait || esLandscape ? 1 : 0,
    },
  ]);
  const copy2Page: [number, number] = es ? [297.0, 304.8] : [304.8, 304.8];
  const copy2MatPos: [number, number] = es ? [-300.9, -3.9] : [0, 0];
  const tail = patchPageSetups(rawTail, mat, [
    {
      page: [pageW, virtualH],
      matPos,
      cutBorder,
      markLen: lengthMm,
      insets23: esLandscape ? [STUDIO_INSET, bottomInset] : undefined,
      paperSpec,
      regMarks: esLandRegMarks,
      portraitFlag: esLandscape ? 1 : undefined,
      outerDeltaAt: -4,
    },
    {
      page: copy2Page,
      matPos: copy2MatPos,
      cutBorder,
      markLen: lengthMm,
      insets23: [copy2Page[0] - pageW + STUDIO_INSET, copy2Page[1] - pageH + STUDIO_INSET],
      outerDeltaAt: -8,
    },
  ]);

  const document = concat([head, ...records, tail]);

  // Cached GPGL cutter job (20 steps/mm from the cut border's corner).
  const a = Math.round((pageH - 2 * STUDIO_INSET) * 20);
  const b = Math.round((pageW - 2 * STUDIO_INSET) * 20);
  const len = Math.round(lengthMm * 20);
  const setup = ["TB50,0", "TB99", "TB52,2", `TB51,${len}`, "TB53,20", "TB55,1", `TB123,${a},${b},118,118`, "TB99", "\\0,0", `Z${a},${b}`];
  const paths = outlines.flatMap(gpglShape);
  const job = (cmds: string[]) => xor(cmds.map((c) => c + "\x03").join(""));
  const cutJob = job(["FN0", ...setup, "FC0", "FC0", "FE0,0", "FF0,0,0", "FF0,0,0", ...paths, "TB0", "L0", "\\0,0", "M0,0", "FN0", "TB50,0"]);
  const sendJob = job([es ? "TG12" : "TG1", "FN0", ...setup, "J1", ...paths, "TB0", "\\0,0", "M0,0", "J0", "FN0", "TB50,0"]);

  const jobInfo = sections[4]!.slice();
  const jv = new DataView(jobInfo.buffer);
  const wIn = Math.floor((pageW - STUDIO_INSET) * 20);
  const hIn = Math.floor((pageH - STUDIO_INSET) * 20);
  jv.setUint32(0, cutJob.length, true);
  [
    [3, wIn],
    [4, hIn],
    [5, hIn],
    [6, wIn],
    [8, hIn],
    [33, len],
    [37, a],
    [38, b],
    [96, es ? 0 : 2],
  ].forEach(([i, v]) => jv.setUint32(i! * 4, v!, true));

  const thumb = thumbnailPng(pageW, pageH, outlines);
  const preview = new Uint8Array(42656).fill(0xff);
  const all = [document, sections[1]!, thumb, preview, jobInfo, cutJob, sendJob, ...sections.slice(7).map((s) => s!)];

  const header = template().slice(0, 0x400);
  const hdv = new DataView(header.buffer);
  all.forEach((s, i) => {
    hdv.setUint32(0x10 + 8 * i, s.length, true);
    hdv.setUint32(0x14 + 8 * i, 0, true);
  });
  return concat([header, ...all]);
}
