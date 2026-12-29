import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  CARD_SIZES,
  CUT_MATS,
  cutTemplateStudio3,
  cutTrims,
  DEFAULT_SETTINGS,
  grid,
  PAGE_SIZES,
  roundedRectNodes,
  scmSettings,
  sheetTrims,
  STUDIO_SQUARE_CORNER,
  studio3CornerRadius,
  studio3MarkLength,
  studio3Problem,
  thumbnailPng,
  type PrintSettings,
  type Rect,
} from "./index";

const readSections = (bytes: Uint8Array): Uint8Array[] => {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0x400;
  const out: Uint8Array[] = [];
  for (let i = 0; i < 14; i++) {
    const size = dv.getUint32(0x10 + 8 * i, true);
    out.push(bytes.subarray(at, at + size));
    at += size;
  }
  expect(at).toBe(bytes.length);
  return out;
};

const xorDecode = (bytes: Uint8Array) => new TextDecoder("latin1").decode(bytes.map((b) => b ^ 0xa9));

const findAllAscii = (buf: Uint8Array, text: string): number[] => {
  const needle = new TextEncoder().encode(text);
  const hits: number[] = [];
  outer: for (let i = 0; i + needle.length <= buf.length; i++) {
    for (let j = 0; j < needle.length; j++) if (buf[i + j] !== needle[j]) continue outer;
    hits.push(i);
  }
  return hits;
};

const findAllBytes = (buf: Uint8Array, needle: Uint8Array): number[] => {
  const hits: number[] = [];
  outer: for (let i = 0; i + needle.length <= buf.length; i++) {
    for (let j = 0; j < needle.length; j++) if (buf[i + j] !== needle[j]) continue outer;
    hits.push(i);
  }
  return hits;
};

const hex = (s: string) => Uint8Array.from(s.match(/../g)!.map((v) => parseInt(v, 16)));

const STICKY_MAT_HDR = hex("0147000000050000003132783132");
const ES_MAT_HDR = hex("016300000013000000656c656374726f7374617469635f3132783132");

const scmLetter = (over: Partial<PrintSettings> = {}): PrintSettings =>
  scmSettings({ ...DEFAULT_SETTINGS, page: "letter", pageW: PAGE_SIZES.letter.w, pageH: PAGE_SIZES.letter.h, ...over });

describe("Silhouette Studio .studio3 export", () => {
  it("reports when a layout can or cannot produce a .studio3 file", () => {
    expect(studio3Problem(DEFAULT_SETTINGS)).toMatch(/Turn on Silhouette/);
    expect(studio3Problem(scmLetter())).toBeNull();
    expect(studio3Problem(scmLetter({ scmMarks: 4 }))).toMatch(/3-corner/);
    expect(studio3Problem(scmLetter({ scmBorderless: true }))).toMatch(/borderless/i);
    expect(studio3Problem(scmLetter({ page: "a3", pageW: PAGE_SIZES.a3.w, pageH: PAGE_SIZES.a3.h }))).toMatch(/US Letter and A4/);
    expect(studio3Problem({ ...DEFAULT_SETTINGS, registration: "silhouette", registrationInset: 10 })).toBeNull();
    expect(studio3Problem({ ...DEFAULT_SETTINGS, registration: "silhouette", registrationInset: 15 })).toMatch(/10 mm/);
  });

  it("uses 0.2 mm corners for square cards and exact card radius for rounded cards", () => {
    expect(studio3CornerRadius(scmLetter())).toBe(3);
    expect(studio3CornerRadius(scmLetter({ card: "japanese" }))).toBe(1);
    expect(studio3CornerRadius({ ...DEFAULT_SETTINGS, registration: "silhouette", roundCorners: false })).toBe(STUDIO_SQUARE_CORNER);
    expect(studio3CornerRadius({ ...DEFAULT_SETTINGS, registration: "silhouette", roundCorners: true })).toBe(3.2);
  });

  it("writes a valid 8-card SCM landscape Letter sticky-mat .studio3 with exact GPGL and PNG thumbnail", () => {
    const s = scmLetter();
    const { pageW, pageH, trims } = sheetTrims(s);
    expect(trims).toHaveLength(8);
    const bytes = cutTemplateStudio3(pageW, pageH, trims, studio3CornerRadius(s), studio3MarkLength(s), "sticky");
    const secs = readSections(bytes);
    const doc = secs[0]!;
    const dv = new DataView(doc.buffer, doc.byteOffset, doc.byteLength);

    // Header magic and valid PNG thumbnail.
    expect(new TextDecoder("latin1").decode(bytes.subarray(0, 12))).toBe("silhouette05");
    expect(Array.from(secs[2]!.subarray(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);

    // 3 sticky mat descriptors, 0 electrostatic descriptors.
    const matPos = findAllBytes(doc, STICKY_MAT_HDR);
    expect(matPos).toHaveLength(3);
    expect(findAllBytes(doc, ES_MAT_HDR)).toHaveLength(0);

    // Copy #0 & #1: landscape Letter (279.4 × 215.9), sticky mat offset (12.70, 44.45), mark len 8.0518 mm (0.317 in).
    const mediaPosS = findAllBytes(doc, hex("050000006d65646961"));
    expect(mediaPosS).toHaveLength(3);
    for (const [idx, m] of matPos.slice(0, 2).entries()) {
      const ps = m - 0x56;
      expect(dv.getFloat32(ps + 0x2e, true)).toBeCloseTo(279.4, 3);
      expect(dv.getFloat32(ps + 0x32, true)).toBeCloseTo(215.9, 3);
      expect(dv.getFloat32(ps + 0x4a, true)).toBeCloseTo(12.7, 3);
      expect(dv.getFloat32(ps + 0x4e, true)).toBeCloseTo(44.45, 3);
      expect(dv.getFloat32(ps + 0x22, true)).toBeCloseTo(8.0518, 3);
      if (idx === 0) expect(doc[mediaPosS[0]! + 0xe2]).toBe(0); // Copy #0 portraitFlag = 0 (landscape)
    }

    // Tree count = layer + 8 shapes.
    expect(dv.getUint32(0x3ca, true)).toBe(9);

    // GPGL: sticky mat uses TG1, 161-step marks, 3918 x 5188 mark box (matches letter-standard-v6.studio3).
    const send = xorDecode(secs[6]!);
    const cut = xorDecode(secs[5]!);
    expect(send.startsWith("TG1\x03FN0\x03")).toBe(true);
    expect(send).toContain("TB51,161\x03");
    expect(send).toContain("TB123,3918,5188,118,118\x03");
    expect(cut.match(/BZ0,/g)).toHaveLength(8);

    // jobInfo ints[96] = 2 for sticky mat.
    const jv = new DataView(secs[4]!.buffer, secs[4]!.byteOffset, secs[4]!.byteLength);
    expect(jv.getUint32(0, true)).toBe(secs[5]!.length);
    expect(jv.getUint32(96 * 4, true)).toBe(2);
  });

  it("writes a valid Electrostatic 12x12 Mat .studio3 for portrait and landscape Letter matching Studio 5 byte layout", () => {
    // Portrait Letter (matching bryan fixed rounded.studio3 ground truth: 215.9 x 279.4, 5 mm marks).
    const portraitTrims: Rect[] = [
      { x: 19.05, y: 12.7, w: 177.8, h: 127 },
      { x: 19.05, y: 139.7, w: 177.8, h: 127 },
    ];
    const esPort = cutTemplateStudio3(215.9, 279.4, portraitTrims, 4, 5, "electrostatic");
    const secsP = readSections(esPort);
    const docP = secsP[0]!;
    const dvP = new DataView(docP.buffer, docP.byteOffset, docP.byteLength);

    // All 3 PageSetup copies must carry electrostatic_12x12 twice (6 string occurrences total), 0 sticky headers.
    const matPosP = findAllBytes(docP, ES_MAT_HDR);
    expect(matPosP).toHaveLength(3);
    expect(findAllBytes(docP, STICKY_MAT_HDR)).toHaveLength(0);
    expect(findAllAscii(docP, "electrostatic_12x12")).toHaveLength(6);

    // Copy #0 & #1: ps_len grew +28 (523 -> 551), page=(215.9, 279.4), ES mat_pos=(44.45, 8.80).
    for (const [idx, m] of matPosP.slice(0, 2).entries()) {
      const ps = m - 0x56;
      expect(docP[ps]).toBe(1);
      expect(dvP.getUint32(ps + 1, true)).toBe(551);
      expect(dvP.getFloat32(ps + 0x2e, true)).toBeCloseTo(215.9, 3);
      expect(dvP.getFloat32(ps + 0x32, true)).toBeCloseTo(279.4, 3);
      expect(dvP.getFloat32(ps + 0x4a, true)).toBeCloseTo(44.45, 3);
      expect(dvP.getFloat32(ps + 0x4e, true)).toBeCloseTo(8.8, 3);
      expect(dvP.getFloat32(ps + 0x22, true)).toBeCloseTo(5.0038, 3);
      if (idx === 1) expect(dvP.getUint32(ps - 4, true)).toBe(902); // outer1: 874 + 28
    }

    // Copy #2 (auto:auto): ps_len 517 -> 545, outer2 693 -> 721, page=(297.0, 304.8), mat_pos=(-300.9, -3.9), insets[2..3]=(91.1076, 35.4076).
    const ps2 = matPosP[2]! - 0x56;
    expect(dvP.getUint32(ps2 + 1, true)).toBe(545);
    expect(dvP.getUint32(ps2 - 8, true)).toBe(721);
    expect(dvP.getFloat32(ps2 + 0x12, true)).toBeCloseTo(91.1076, 3);
    expect(dvP.getFloat32(ps2 + 0x16, true)).toBeCloseTo(35.4076, 3);
    expect(dvP.getFloat32(ps2 + 0x2e, true)).toBeCloseTo(297.0, 3);
    expect(dvP.getFloat32(ps2 + 0x32, true)).toBeCloseTo(304.8, 3);
    expect(dvP.getFloat32(ps2 + 0x4a, true)).toBeCloseTo(-300.9, 3);
    expect(dvP.getFloat32(ps2 + 0x4e, true)).toBeCloseTo(-3.9, 3);

    // DOC_LEN grew by +28 (for Copy #0); TREE_LEN moved to 0x3c6 + 28 with count = 3.
    expect(dvP.getUint32(0x0e, true)).toBe(9862 + 28);
    expect(dvP.getUint32(0x3ca + 28, true)).toBe(3);

    // GPGL sendJob starts with TG12 (Electrostatic mat), TB51,100, TB123,5188,3918,118,118; jobInfo ints[96] = 0.
    const sendP = xorDecode(secsP[6]!);
    expect(sendP.startsWith("TG12\x03FN0\x03")).toBe(true);
    expect(sendP).toContain("TB51,100\x03");
    expect(sendP).toContain("TB123,5188,3918,118,118\x03");
    const jvP = new DataView(secsP[4]!.buffer, secsP[4]!.byteOffset, secsP[4]!.byteLength);
    expect(jvP.getUint32(96 * 4, true)).toBe(0);

    // Landscape Letter (8-card SCM sheet on Electrostatic 12x12 mat):
    // Studio 5 forces width <= height on electrostatic_12x12, so landscape Letter writes a square
    // `custom` 279.4 x 279.4 mm page with bottom inset 73.5076 mm in both PageSetup and Scene_regmarks.
    const s = scmLetter({ cutMat: "electrostatic" });
    const { pageW, pageH, trims } = sheetTrims(s);
    const esLand = cutTemplateStudio3(pageW, pageH, trims, studio3CornerRadius(s), studio3MarkLength(s), "electrostatic");
    const secsL = readSections(esLand);
    const docL = secsL[0]!;
    const dvL = new DataView(docL.buffer, docL.byteOffset, docL.byteLength);
    const matPosL = findAllBytes(docL, ES_MAT_HDR);
    expect(matPosL).toHaveLength(3);
    expect(findAllAscii(docL, "constant:letter")).toHaveLength(0);
    expect(findAllAscii(docL, "custom")).toHaveLength(2);
    const mediaTag = hex("050000006d65646961");
    const mediaPosL = findAllBytes(docL, mediaTag);
    expect(mediaPosL).toHaveLength(3);
    for (const [idx, m] of matPosL.slice(0, 2).entries()) {
      const ps = m - 0x56;
      const media = mediaPosL[idx]!;
      expect(dvL.getUint32(ps + 1, true)).toBe(542); // 523 + 28 (ES mat) - 9 (custom vs constant:letter)
      if (idx === 1) expect(dvL.getUint32(ps - 4, true)).toBe(893); // 874 + 28 - 9
      expect(dvL.getFloat32(ps + 0x12, true)).toBeCloseTo(10.0076, 3);
      expect(dvL.getFloat32(ps + 0x16, true)).toBeCloseTo(73.5076, 3);
      expect(dvL.getFloat32(ps + 0x2e, true)).toBeCloseTo(279.4, 3);
      expect(dvL.getFloat32(ps + 0x32, true)).toBeCloseTo(279.4, 3);
      expect(dvL.getFloat32(ps + 0x4a, true)).toBeCloseTo(12.7, 3);
      expect(dvL.getFloat32(ps + 0x4e, true)).toBeCloseTo(8.8, 3);
      // Scene_regmarks defn_absolute (media + 0x0e), defn_media (media + 0x38), defn_xywh (media + 0x4d), and cutBorder (media - 0x08).
      expect(dvL.getFloat32(media - 0x08, true)).toBeCloseTo(269.4, 3);
      expect(dvL.getFloat32(media - 0x04, true)).toBeCloseTo(205.9, 3);
      expect(dvL.getFloat32(media + 0x0e, true)).toBeCloseTo(10.0076, 3);
      expect(dvL.getFloat32(media + 0x12, true)).toBeCloseTo(10.0076, 3);
      expect(dvL.getFloat32(media + 0x16, true)).toBeCloseTo(269.3924, 3);
      expect(dvL.getFloat32(media + 0x1a, true)).toBeCloseTo(205.8924, 3);
      expect(dvL.getFloat32(media + 0x38, true)).toBeCloseTo(10.0076, 3);
      expect(dvL.getFloat32(media + 0x3c, true)).toBeCloseTo(10.0076, 3);
      expect(dvL.getFloat32(media + 0x40, true)).toBeCloseTo(10.0076, 3);
      expect(dvL.getFloat32(media + 0x44, true)).toBeCloseTo(73.5076, 3);
      expect(dvL.getFloat32(media + 0x4d, true)).toBeCloseTo(10.0076, 3);
      expect(dvL.getFloat32(media + 0x51, true)).toBeCloseTo(10.0076, 3);
      expect(dvL.getFloat32(media + 0x55, true)).toBeCloseTo(259.3848, 3);
      expect(dvL.getFloat32(media + 0x59, true)).toBeCloseTo(195.8848, 3);
      expect(docL[media + 0xe2]).toBe(1);
    }
    // Copy #2 (auto:auto) stays 545 / outer2 721 with ES landscape insets [27.6076, 98.9076].
    const ps2L = matPosL[2]! - 0x56;
    expect(dvL.getUint32(ps2L + 1, true)).toBe(545);
    expect(dvL.getUint32(ps2L - 8, true)).toBe(721);
    expect(dvL.getFloat32(ps2L + 0x12, true)).toBeCloseTo(27.6076, 3);
    expect(dvL.getFloat32(ps2L + 0x16, true)).toBeCloseTo(98.9076, 3);
    // DOC_LEN and TREE_LEN reflect +19 head shift (+28 ES mat - 9 custom paper) and +6 shapes.
    expect(dvL.getUint32(0x0e, true)).toBe(9862 + 6 * 0x4d1 + 28 - 9);
    expect(dvL.getUint32(0x3c6 + 19, true)).toBe(3814 + 6 * 0x4d1);
    // Polygon inch->mm transform uses virtualH (279.4) and inchNodes round-trip cleanly to mmNodes / trims[0].y.
    const firstPolyL = 0x66c + 19;
    expect(dvL.getFloat32(firstPolyL + 0x325 + 5 * 4, true)).toBeCloseTo(279.4, 3);
    const firstNodeInY = dvL.getFloat32(firstPolyL + 0x1cd + 9, true);
    const firstNodeMmY = dvL.getFloat32(firstPolyL + 0x37c, true);
    expect(firstNodeInY * 25.4 + 279.4).toBeCloseTo(firstNodeMmY, 3);
    expect(firstNodeMmY).toBeCloseTo(trims[0]!.y, 3);
    const sendL = xorDecode(secsL[6]!);
    expect(sendL.startsWith("TG12\x03FN0\x03")).toBe(true);
    expect(sendL).toContain("TB123,3918,5188,118,118\x03");
    expect(new DataView(secsL[4]!.buffer, secsL[4]!.byteOffset, secsL[4]!.byteLength).getUint32(96 * 4, true)).toBe(0);
    // Total doc size grows by 3*28 (mats) - 2*9 (custom paper in Copy #0/#1) + 6*0x4d1 (6 extra cards).
    expect(docL.length).toBe(12373 + 3 * 28 - 2 * 9 + 6 * 0x4d1);

    // Square page on Electrostatic mat is treated as portrait (width <= height): stays constant:letter with 10.0076 mm insets.
    const esSquare = cutTemplateStudio3(250, 250, [{ x: 20, y: 20, w: 63, h: 88 }], 3, 5, "electrostatic");
    const docSq = readSections(esSquare)[0]!;
    const dvSq = new DataView(docSq.buffer, docSq.byteOffset, docSq.byteLength);
    expect(findAllAscii(docSq, "constant:letter")).toHaveLength(2);
    const ps0Sq = findAllBytes(docSq, ES_MAT_HDR)[0]! - 0x56;
    expect(dvSq.getFloat32(ps0Sq + 0x16, true)).toBeCloseTo(10.0076, 3);
    expect(docSq[findAllBytes(docSq, mediaTag)[0]! + 0xe2]).toBe(1);
  });

  it("keeps US Letter files byte for byte what they were before A4", () => {
    // SHA-256 of the files at f1fc0346, the last main without A4, three Cut offsets hashed in turn.
    const before: Record<string, string> = {
      "3 of 8 cards, landscape, electrostatic": "4a7e50eafcb996c9d87ea04ab12fa096a71041743ee579cc9f6a3141a0dacb89",
      "3 of 8 cards, landscape, sticky": "815e19c7b228b2e08886937eb83e5cd6f2d60e40afbb7b735432131bed7b61c1",
      "6 cards, custom landscape, square corners, electrostatic": "e5872348060e478af4a954b3b884f1f24e324fad5f68053d4ef27be5e5911d1f",
      "6 cards, custom landscape, square corners, sticky": "5565af4d3dfd9ff7a029b493d856b603eddb734a1c7552481cf5992d9e30ab8b",
      "6 cards, custom portrait, electrostatic": "8e9961aab8b2f1d10e8cde10aecf12e35921e7856f8d2612035818ee0975ed1f",
      "6 cards, custom portrait, sticky": "af4636266d7df22d250748ae1fa8ec009eacdc8209aa01ca66c97fdc0c833c3b",
      "8 Japanese cards, landscape, electrostatic": "ce4202e04898c9a01b06eedab760d01c4a3c04132932e55063528bc9bb767509",
      "8 Japanese cards, landscape, sticky": "f71a2f197f467b8c13b6f134b08a20c69f63db21471215179263940deb854c81",
      "8 cards, landscape, electrostatic": "0f626b0f1abf0bd85ca7fa4d7e45b15fa97f97efb6c5098a55ae3f49f4f7596d",
      "8 cards, landscape, sticky": "1030074537f30a9286e274cf1977bab4bdac3ab8b6a36c50a1894c235f91ac5a",
    };
    const letter = { ...DEFAULT_SETTINGS, page: "letter" as const, pageW: PAGE_SIZES.letter.w, pageH: PAGE_SIZES.letter.h };
    const custom = { ...letter, registration: "silhouette" as const, registrationInset: 10, columns: 3, rows: 2 };
    const layouts: Record<string, PrintSettings> = {
      "8 cards, landscape": scmLetter(),
      "3 of 8 cards, landscape": scmLetter(),
      "8 Japanese cards, landscape": scmLetter({ card: "japanese", cardW: CARD_SIZES.japanese.w, cardH: CARD_SIZES.japanese.h }),
      "6 cards, custom portrait": custom,
      "6 cards, custom landscape, square corners": { ...custom, landscape: true, roundCorners: false },
    };
    const now: Record<string, string> = {};
    for (const [name, s] of Object.entries(layouts)) {
      expect(studio3Problem(s)).toBeNull();
      for (const mat of CUT_MATS) {
        const hash = createHash("sha256");
        for (const [cutShiftX, cutShiftY] of [[0, 0], [-0.1, -0.2], [0.5, 0.35]]) {
          const x = { ...s, cutShiftX: cutShiftX!, cutShiftY: cutShiftY! };
          const { pageW, pageH, trims } = sheetTrims(x, name.startsWith("3 of") ? [1, 4, 6] : undefined);
          hash.update(cutTemplateStudio3(pageW, pageH, cutTrims(trims, x), studio3CornerRadius(x), studio3MarkLength(x), mat));
        }
        now[`${name}, ${mat}`] = hash.digest("hex");
      }
    }
    expect(now).toEqual(before);
  });

  it("shifts GPGL paths when cutShiftX / cutShiftY are applied", () => {
    const s = scmLetter({ cutShiftX: 0.5, cutShiftY: -0.25 });
    const { pageW, pageH, trims } = sheetTrims(s);
    const base = cutTemplateStudio3(pageW, pageH, trims, 3, 8.04, "electrostatic");
    const shifted = cutTemplateStudio3(pageW, pageH, cutTrims(trims, s), 3, 8.04, "electrostatic");
    const firstBz = (b: Uint8Array) => /BZ0,(-?\d+),(-?\d+),/.exec(xorDecode(readSections(b)[5]!))!.slice(1).map(Number);
    const [y0, x0] = firstBz(base);
    const [y1, x1] = firstBz(shifted);
    // Machine coords are [y, x] in 20 steps/mm; shifting trims by (-0.5, +0.25) moves x by -10 steps and y by +5 steps.
    expect(x1! - x0!).toBe(-10);
    expect(y1! - y0!).toBe(5);
  });

  it("writes 32-char lowercase hex polygon IDs at exact offset 0x499 without overwriting trailing bytes", () => {
    for (const mat of ["sticky", "electrostatic"] as const) {
      const s = scmLetter({ cutMat: mat });
      const { pageW, pageH, trims } = sheetTrims(s);
      const doc = readSections(cutTemplateStudio3(pageW, pageH, trims, 3, studio3MarkLength(s), mat))[0]!;
      const dv = new DataView(doc.buffer, doc.byteOffset, doc.byteLength);
      const shift = mat === "electrostatic" ? 28 - 9 : 0; // ES landscape swaps constant:letter -> custom (-9)
      const treeCount = dv.getUint32(0x3ca + shift, true);
      expect(treeCount).toBe(1 + trims.length);
      // Shape records start at POLY_AT (0x66c) + shift.
      const firstRec = 0x66c + shift;
      const seen = new Set<string>();
      for (let i = 0; i < trims.length; i++) {
        const rec = firstRec + i * 0x4d1;
        // Length prefix at 0x495 is 32, 32-char hex ID at 0x499..0x4b9, followed by intact zero byte at 0x4b9.
        expect(dv.getUint32(rec + 0x495, true)).toBe(32);
        const id = new TextDecoder("latin1").decode(doc.subarray(rec + 0x499, rec + 0x4b9));
        expect(id).toMatch(/^[0-9a-f]{32}$/);
        expect(doc[rec + 0x4b9]).toBe(0);
        // Trailing bytes after the ID must stay identical across every record (template fields untouched).
        if (i > 0) {
          expect(Array.from(doc.subarray(rec + 0x4b9, rec + 0x4d1))).toEqual(Array.from(doc.subarray(firstRec + 0x4b9, firstRec + 0x4d1)));
        }
        seen.add(id);
      }
      expect(seen.size).toBe(trims.length);
      // IDs must not all inherit the template's leading '9' at 0x499.
      expect([...seen].some((id) => !id.startsWith("9"))).toBe(true);
    }
  });

  it("renders a valid 512x512 1-bit PNG thumbnail", () => {
    const png = thumbnailPng(215.9, 279.4, [roundedRectNodes({ x: 20, y: 20, w: 63, h: 88 }, 3)]);
    const dv = new DataView(png.buffer, png.byteOffset, png.byteLength);
    expect(dv.getUint32(16, false)).toBe(512);
    expect(dv.getUint32(20, false)).toBe(512);
    expect(new TextDecoder("latin1").decode(png.subarray(png.length - 8, png.length - 4))).toBe("IEND");
  });
});
