// A small PDF writer for proxy sheets: pages of JPEG images, each clipped to its card and bleed,
// with lines and filled rectangles over them. JPEGs go in as they are (DCTDecode), so an MPC
// Autofill scan reaches the page without being decoded and squeezed again, and a card printed
// many times is stored once.
//
// The writer never holds the images itself: it returns the file as parts in order, text as bytes
// and each image as whatever the caller gave (a Blob in the browser), so a 100-card PDF is put
// together by `new Blob(parts)` without copying every scan into one buffer.

/** What a JPEG's header says (its start-of-frame and Adobe markers). */
export interface JpegInfo {
  width: number;
  height: number;
  components: 1 | 3 | 4;
  /** A CMYK JPEG written by Adobe software stores its values inverted. */
  adobeInverted: boolean;
}

/** The size and colour layout of a JPEG, or null when it isn't one a PDF can hold as it is. */
export function jpegInfo(bytes: Uint8Array): JpegInfo | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let at = 2;
  let adobe = false;
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) return null;
    let marker = bytes[at + 1]!;
    // Fill bytes before a marker.
    while (marker === 0xff && at + 2 < bytes.length) {
      at++;
      marker = bytes[at + 1]!;
    }
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      at += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return null; // image data before a frame header
    const len = (bytes[at + 2]! << 8) | bytes[at + 3]!;
    if (len < 2 || at + 2 + len > bytes.length) return null;
    if (marker === 0xee && len >= 12 && String.fromCharCode(...bytes.subarray(at + 4, at + 9)) === "Adobe") adobe = true;
    const sof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (sof) {
      // Lossless and arithmetic-coded frames aren't for PDF readers; baseline and progressive are.
      if (![0xc0, 0xc1, 0xc2].includes(marker)) return null;
      if (len < 8) return null;
      const precision = bytes[at + 4]!;
      const height = (bytes[at + 5]! << 8) | bytes[at + 6]!;
      const width = (bytes[at + 7]! << 8) | bytes[at + 8]!;
      const components = bytes[at + 9]!;
      if (precision !== 8 || !width || !height || (components !== 1 && components !== 3 && components !== 4)) return null;
      return { width, height, components, adobeInverted: components === 4 && adobe };
    }
    at += 2 + len;
  }
  return null;
}

/** An image the PDF holds: a JPEG's header facts, its byte length, and its bytes in whatever form the caller keeps them. */
export interface PdfImage<T> extends JpegInfo {
  length: number;
  data: T;
}

/** Drawing on a page, in points from the bottom left corner (PDF's own way round). */
export type PdfOp =
  /** `turn`: drawn half way round (a duplex back whose rows mirror). */
  | { op: "image"; image: string; x: number; y: number; w: number; h: number; clip?: { x: number; y: number; w: number; h: number }; turn?: boolean; unrotated?: boolean }
  | { op: "line"; x1: number; y1: number; x2: number; y2: number; width: number; color: [number, number, number]; dash?: number[]; unrotated?: boolean }
  | { op: "rect"; x: number; y: number; w: number; h: number; color: [number, number, number]; unrotated?: boolean }
  /** A filled shape through these points. */
  | { op: "poly"; points: [number, number][]; color: [number, number, number]; unrotated?: boolean }
  /**
   * `area` filled except inside each of `keep`, rectangles with corners rounded to `r` (they
   * mustn't overlap one another): the fronts' corners cleared around cutting marks.
   */
  | { op: "fillAround"; area: { x: number; y: number; w: number; h: number }; keep: { x: number; y: number; w: number; h: number; r: number }[]; color: [number, number, number]; unrotated?: boolean }
  /** A line of small text in Helvetica (a PDF reader's own font, nothing embedded), from its baseline's left end. */
  | {
      op: "text";
      x: number;
      y: number;
      size: number;
      text: string;
      color: [number, number, number];
      /** Reading upward, a quarter turn. */
      up?: boolean;
      /** Reading downward, a quarter turn the other way. */
      down?: boolean;
      /** Drawn in unrotated paper coordinates even when `page.rotate` turns the page's cards. */
      unrotated?: boolean;
    };

export interface PdfPage {
  /** Points. */
  width: number;
  height: number;
  ops: PdfOp[];
  /** Everything on the page turned about its centre, degrees clockwise (a duplex back's correction). */
  rotate?: number;
  /**
   * Printed on a portrait page: everything drawn as above (`width` across, `height` down), then the
   * whole turned a quarter anticlockwise, so the page is `height` wide and `width` tall and the
   * drawing's left edge is its bottom. For a sheet the printer takes short edge first.
   */
  portrait?: boolean;
}

/** The page's size as printed, points: turned to portrait if it is. */
export const mediaSize = (page: PdfPage) => (page.portrait ? { width: page.height, height: page.width } : { width: page.width, height: page.height });

/** How far a fillAround's fill reaches past its clip, points: well past any smoothing at any zoom. */
export const FILL_PAST = 36;

/** A rectangle with rounded corners as a PDF path, drawn anticlockwise from its bottom left (a Bézier quarter circle at each corner). */
function roundRectPath(x: number, y: number, w: number, h: number, r: number): string {
  const q = Math.max(0, Math.min(r, w / 2, h / 2));
  if (!q) return `${num(x)} ${num(y)} ${num(w)} ${num(h)} re`;
  const k = q * 0.5523;
  const [x1, y1] = [x + w, y + h];
  return [
    `${num(x + q)} ${num(y)} m`,
    `${num(x1 - q)} ${num(y)} l`,
    `${num(x1 - q + k)} ${num(y)} ${num(x1)} ${num(y + q - k)} ${num(x1)} ${num(y + q)} c`,
    `${num(x1)} ${num(y1 - q)} l`,
    `${num(x1)} ${num(y1 - q + k)} ${num(x1 - q + k)} ${num(y1)} ${num(x1 - q)} ${num(y1)} c`,
    `${num(x + q)} ${num(y1)} l`,
    `${num(x + q - k)} ${num(y1)} ${num(x)} ${num(y1 - q + k)} ${num(x)} ${num(y1 - q)} c`,
    `${num(x)} ${num(y + q)} l`,
    `${num(x)} ${num(y + q - k)} ${num(x + q - k)} ${num(y)} ${num(x + q)} ${num(y)} c h`,
  ].join(" ");
}

const enc = new TextEncoder();
const num = (v: number) => {
  const r = Math.round(v * 1000) / 1000;
  return Object.is(r, -0) ? "0" : String(r);
};

/** Text as a PDF string: UTF-16 with its byte order mark, in hex, so any name is safe. */
function pdfText(s: string): string {
  let hex = "FEFF";
  for (let i = 0; i < s.length; i++) hex += s.charCodeAt(i).toString(16).padStart(4, "0").toUpperCase();
  return `<${hex}>`;
}

/** Text as a PDF string in Helvetica's own encoding: Latin-1 as octal escapes, anything else a question mark. */
export function pdfString(text: string): string {
  let out = "(";
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    if (ch === "(" || ch === ")" || ch === "\\") out += `\\${ch}`;
    else if (c >= 32 && c < 127) out += ch;
    else if (c >= 160 && c <= 255) out += `\\${c.toString(8).padStart(3, "0")}`;
    else out += "?";
  }
  return `${out})`;
}

function encodeOps(ops: PdfOp[], names: Map<string, string>): string[] {
  const out: string[] = [];
  for (const o of ops) {
    if (o.op === "image") {
      const name = names.get(o.image);
      if (!name) continue;
      const clip = o.clip ? `${num(o.clip.x)} ${num(o.clip.y)} ${num(o.clip.w)} ${num(o.clip.h)} re W n ` : "";
      const place = o.turn ? `${num(-o.w)} 0 0 ${num(-o.h)} ${num(o.x + o.w)} ${num(o.y + o.h)} cm` : `${num(o.w)} 0 0 ${num(o.h)} ${num(o.x)} ${num(o.y)} cm`;
      out.push(`q ${clip}${place} /${name} Do Q`);
    } else if (o.op === "line") {
      const [r, g, b] = o.color;
      const dash = o.dash?.length ? `[${o.dash.map(num).join(" ")}] 0 d ` : "";
      out.push(`q ${num(r)} ${num(g)} ${num(b)} RG ${num(o.width)} w ${dash}${num(o.x1)} ${num(o.y1)} m ${num(o.x2)} ${num(o.y2)} l S Q`);
    } else if (o.op === "text") {
      const [r, g, b] = o.color;
      const at = o.up ? `0 1 -1 0 ${num(o.x)} ${num(o.y)} Tm` : o.down ? `0 -1 1 0 ${num(o.x)} ${num(o.y)} Tm` : `${num(o.x)} ${num(o.y)} Td`;
      out.push(`q ${num(r)} ${num(g)} ${num(b)} rg BT /F1 ${num(o.size)} Tf ${at} ${pdfString(o.text)} Tj ET Q`);
    } else if (o.op === "poly") {
      const [r, g, b] = o.color;
      if (o.points.length < 3) continue;
      const path = o.points.map(([x, y], i) => `${num(x)} ${num(y)} ${i ? "l" : "m"}`).join(" ");
      out.push(`q ${num(r)} ${num(g)} ${num(b)} rg ${path} h f Q`);
    } else if (o.op === "fillAround") {
      const [r, g, b] = o.color;
      const a = o.area;
      // Clipped to the area, filled even-odd: inside a keep shape the fill is cancelled. The fill's
      // outer rectangle reaches FILL_PAST beyond the clip: one that ended on the clip's own edge
      // left a white hairline along it across the cards (Bryan, 9 Dec 2026), where a viewer's or
      // printer's smoothing of the two coincident edges let the fill through inside a keep shape.
      const keep = o.keep.map((k) => roundRectPath(k.x, k.y, k.w, k.h, k.r)).join(" ");
      const f = { x: a.x - FILL_PAST, y: a.y - FILL_PAST, w: a.w + 2 * FILL_PAST, h: a.h + 2 * FILL_PAST };
      out.push(`q ${num(a.x)} ${num(a.y)} ${num(a.w)} ${num(a.h)} re W n ${num(r)} ${num(g)} ${num(b)} rg ${num(f.x)} ${num(f.y)} ${num(f.w)} ${num(f.h)} re ${keep} f* Q`);
    } else {
      const [r, g, b] = o.color;
      out.push(`q ${num(r)} ${num(g)} ${num(b)} rg ${num(o.x)} ${num(o.y)} ${num(o.w)} ${num(o.h)} re f Q`);
    }
  }
  return out;
}

function contentOf(page: PdfPage, names: Map<string, string>): string {
  // Turned to portrait: a quarter anticlockwise, the drawing's bottom left going to the page's bottom right.
  const wrap = (body: string) => (page.portrait ? `q 0 1 -1 0 ${num(page.height)} 0 cm\n${body}\nQ` : body);
  const turn = page.rotate ? (-page.rotate * Math.PI) / 180 : 0;
  if (!turn) return wrap(encodeOps(page.ops, names).join("\n"));
  const rotated = encodeOps(page.ops.filter((o) => !o.unrotated), names);
  const fixed = encodeOps(page.ops.filter((o) => o.unrotated), names);
  // About the page's centre: move it to the origin, turn, move back.
  const [cx, cy] = [page.width / 2, page.height / 2];
  const [c, s] = [Math.cos(turn), Math.sin(turn)];
  // Six places: three would turn a degree by 2.6 percent too little.
  const fine = (v: number) => String(Math.round(v * 1e6) / 1e6);
  const turnedBlock = `q ${fine(c)} ${fine(s)} ${fine(-s)} ${fine(c)} ${num(cx - c * cx + s * cy)} ${num(cy - s * cx - c * cy)} cm\n${rotated.join("\n")}\nQ`;
  return wrap(fixed.length ? `${turnedBlock}\n${fixed.join("\n")}` : turnedBlock);
}

/**
 * The PDF, as parts to join in order: `Uint8Array` text and each image's own `data`. Images that
 * no page draws are left out. Throws when a page draws an image it wasn't given.
 */
export function writePdf<T>(
  pages: PdfPage[],
  images: Map<string, PdfImage<T>>,
  meta: { title?: string; producer?: string; /** Which edge a duplex printer should turn on, told to the print dialog. */ duplex?: "long" | "short" } = {},
): (Uint8Array | T)[] {
  const parts: (Uint8Array | T)[] = [];
  const offsets: number[] = [];
  let size = 0;
  const put = (s: string) => {
    const b = enc.encode(s);
    parts.push(b);
    size += b.length;
  };
  const used = [...new Set(pages.flatMap((p) => p.ops.flatMap((o) => (o.op === "image" ? [o.image] : []))))];
  for (const key of used) if (!images.has(key)) throw new Error(`No image ${key} for the PDF.`);
  // Object numbers: 1 catalog, 2 page tree, 3 info, 4 the font, then each image, then each page and its content.
  const imageObj = new Map(used.map((k, i) => [k, 5 + i]));
  const firstPage = 5 + used.length;
  const pageObj = (i: number) => firstPage + 2 * i;
  const total = firstPage + 2 * pages.length - 1;
  const start = (n: number) => {
    offsets[n] = size;
    put(`${n} 0 obj\n`);
  };
  // The second line's bytes above 127 tell a reader the file is binary.
  put("%PDF-1.7\n%âãÏÓ\n");
  start(1);
  // The print dialog's defaults: actual size, never fit to the page (a sheet scaled to fit cuts
  // cards a few percent small), and the duplex edge when it has backs.
  const duplex = meta.duplex ? ` /Duplex /${meta.duplex === "long" ? "DuplexFlipLongEdge" : "DuplexFlipShortEdge"}` : "";
  put(`<< /Type /Catalog /Pages 2 0 R /ViewerPreferences << /PrintScaling /None${duplex} >> >>\nendobj\n`);
  start(2);
  put(`<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${pageObj(i)} 0 R`).join(" ")}] >>\nendobj\n`);
  start(3);
  put(`<< /Producer ${pdfText(meta.producer ?? "Yama")}${meta.title ? ` /Title ${pdfText(meta.title)}` : ""} >>\nendobj\n`);
  start(4);
  put(`<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\nendobj\n`);
  for (const key of used) {
    const img = images.get(key)!;
    start(imageObj.get(key)!);
    const space = img.components === 1 ? "/DeviceGray" : img.components === 4 ? "/DeviceCMYK" : "/DeviceRGB";
    const decode = img.adobeInverted ? " /Decode [1 0 1 0 1 0 1 0]" : "";
    put(`<< /Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} /ColorSpace ${space} /BitsPerComponent 8${decode} /Filter /DCTDecode /Length ${img.length} >>\nstream\n`);
    parts.push(img.data);
    size += img.length;
    put(`\nendstream\nendobj\n`);
  }
  pages.forEach((page, i) => {
    const names = new Map<string, string>();
    for (const o of page.ops) if (o.op === "image" && !names.has(o.image)) names.set(o.image, `Im${imageObj.get(o.image)}`);
    const xobjects = [...names.entries()].map(([k, n]) => `/${n} ${imageObj.get(k)} 0 R`).join(" ");
    start(pageObj(i));
    put(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${num(mediaSize(page).width)} ${num(mediaSize(page).height)}] /Resources << /Font << /F1 4 0 R >> /XObject << ${xobjects} >> >> /Contents ${pageObj(i) + 1} 0 R >>\nendobj\n`,
    );
    const content = enc.encode(contentOf(page, names));
    start(pageObj(i) + 1);
    put(`<< /Length ${content.length} >>\nstream\n`);
    parts.push(content);
    size += content.length;
    put(`\nendstream\nendobj\n`);
  });
  const xref = size;
  let table = `xref\n0 ${total + 1}\n0000000000 65535 f \n`;
  for (let n = 1; n <= total; n++) table += `${String(offsets[n]).padStart(10, "0")} 00000 n \n`;
  put(table);
  put(`trailer\n<< /Size ${total + 1} /Root 1 0 R /Info 3 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return parts;
}

/** Millimetres to points. */
export const pt = (mm: number) => (mm * 72) / 25.4;

/** #rrggbb as PDF's 0 to 1 colour values. */
export function rgb(hex: string): [number, number, number] {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m) return [0, 0, 0];
  return [parseInt(m[1]!, 16) / 255, parseInt(m[2]!, 16) / 255, parseInt(m[3]!, 16) / 255];
}
