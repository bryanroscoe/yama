import { describe, expect, it } from "vitest";
import {
  analyzeFrontScan,
  backSettingsForFrontDelta,
  DEFAULT_SETTINGS,
  expectedFrontMarks,
  fitFrontPose,
  frontCell,
  frontDeltaFromBaseline,
  grid,
  readImageDpi,
  registrationMarks,
  resolveScanDpi,
  scmSettings,
  throughSheet,
  trimOf,
  type GrayScan,
  type PrintSettings,
} from "./index";

/** Builds a minimal PNG header with a `pHYs` chunk at `dpiX × dpiY`. */
function makePngWithDpi(dpiX: number, dpiY: number, unit = 1): Uint8Array {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  const ppuX = Math.round(dpiX / 0.0254);
  const ppuY = Math.round(dpiY / 0.0254);
  const phys = [
    0, 0, 0, 9, // length = 9
    0x70, 0x48, 0x59, 0x73, // "pHYs"
    (ppuX >>> 24) & 0xff, (ppuX >>> 16) & 0xff, (ppuX >>> 8) & 0xff, ppuX & 0xff,
    (ppuY >>> 24) & 0xff, (ppuY >>> 16) & 0xff, (ppuY >>> 8) & 0xff, ppuY & 0xff,
    unit,
    0, 0, 0, 0, // dummy CRC
  ];
  return new Uint8Array([...sig, ...phys]);
}

/** Builds a minimal JPEG with JFIF APP0 and optional EXIF APP1 DPI tags. */
function makeJpegWithDpi(opts: { jfifDpi?: number; jfifUnits?: 1 | 2; exifDpi?: number; exifUnit?: 2 | 3; bigEndian?: boolean }): Uint8Array {
  const out: number[] = [0xff, 0xd8];
  if (opts.jfifDpi !== undefined) {
    const d = Math.round(opts.jfifDpi);
    out.push(
      0xff, 0xe0, 0x00, 0x10,
      0x4a, 0x46, 0x49, 0x46, 0x00,
      1, 1,
      opts.jfifUnits ?? 1,
      (d >> 8) & 0xff, d & 0xff,
      (d >> 8) & 0xff, d & 0xff,
      0, 0,
    );
  }
  if (opts.exifDpi !== undefined) {
    const be = opts.bigEndian === true;
    const w16 = (v: number) => (be ? [(v >> 8) & 0xff, v & 0xff] : [v & 0xff, (v >> 8) & 0xff]);
    const w32 = (v: number) => (be ? [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff] : [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff]);
    const xVal = Math.round(opts.exifDpi * 100);
    // TIFF header (8 bytes) + IFD0 (2 + 3*12 + 4 = 42 bytes) = offset 50 for XRes rational, 58 for YRes rational.
    const tiff: number[] = [
      ...(be ? [0x4d, 0x4d] : [0x49, 0x49]),
      ...w16(42),
      ...w32(8),
      ...w16(3), // 3 entries
      // 0x011A XResolution (RATIONAL, offset 50)
      ...w16(0x011a), ...w16(5), ...w32(1), ...w32(50),
      // 0x011B YResolution (RATIONAL, offset 58)
      ...w16(0x011b), ...w16(5), ...w32(1), ...w32(58),
      // 0x0128 ResolutionUnit (SHORT, inline)
      ...w16(0x0128), ...w16(3), ...w32(1), ...w16(opts.exifUnit ?? 2), 0, 0,
      ...w32(0), // next IFD
      ...w32(xVal), ...w32(100),
      ...w32(xVal), ...w32(100),
    ];
    const body = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00, ...tiff];
    const len = body.length + 2;
    out.push(0xff, 0xe1, (len >> 8) & 0xff, len & 0xff, ...body);
  }
  out.push(0xff, 0xd9);
  return new Uint8Array(out);
}

/**
 * Renders a synthetic flatbed scan of a printed front sheet: dark card bodies (with rounded corner
 * clearing if enabled), exact registration marks, an arbitrary rigid crookedness `(turnDeg, dx, dy)`
 * and print `scale`, optional extra flatbed glass margin, quarter-turn scan orientation, and optional noise.
 */
function renderSyntheticFrontScan(
  s: PrintSettings,
  opts: {
    dpi: number;
    turnDeg?: number;
    dxMm?: number;
    dyMm?: number;
    scale?: number;
    /** Quarter-turn CW that must be applied to the scan to restore upright layout (matches `rot90`). */
    rot90?: 0 | 90 | 180 | 270;
    /** Extra white scanner glass (mm) added to scan right/bottom, or top/left if `flushFar` is true. */
    extraW?: number;
    extraH?: number;
    flushFar?: boolean;
    noise?: boolean;
    drawCards?: boolean;
  },
): GrayScan {
  const g = grid(s);
  const { marks } = registrationMarks(g, s);
  const dpi = opts.dpi;
  const pxPerMm = dpi / 25.4;
  const rot90 = opts.rot90 ?? 0;
  const paperWScan = rot90 === 0 || rot90 === 180 ? g.pageW : g.pageH;
  const paperHScan = rot90 === 0 || rot90 === 180 ? g.pageH : g.pageW;
  const extraW = opts.extraW ?? 0;
  const extraH = opts.extraH ?? 0;
  const scanW = paperWScan + extraW;
  const scanH = paperHScan + extraH;
  const ox = opts.flushFar ? extraW : 0;
  const oy = opts.flushFar ? extraH : 0;

  const width = Math.round(scanW * pxPerMm);
  const height = Math.round(scanH * pxPerMm);
  const gray = new Uint8Array(width * height);
  gray.fill(244); // paper white

  // Inverse mapping: for a scan pixel (px+0.5, py+0.5), map to layout mm, then invert rigid crookedness -> nominal layout mm.
  const rad = ((opts.turnDeg ?? 0) * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const dxMm = opts.dxMm ?? 0;
  const dyMm = opts.dyMm ?? 0;
  const scale = opts.scale ?? 1;
  const cx = g.pageW / 2;
  const cy = g.pageH / 2;

  const cards = opts.drawCards === false ? [] : Array.from({ length: g.perPage }, (_, i) => trimOf(frontCell(g, s, i), s));

  const mapToNominal = (px: number, py: number) => {
    const sx = (px + 0.5) / pxPerMm - ox;
    const sy = (py + 0.5) / pxPerMm - oy;
    let lx: number;
    let ly: number;
    if (rot90 === 0) {
      lx = sx;
      ly = sy;
    } else if (rot90 === 90) {
      lx = g.pageW - sy;
      ly = sx;
    } else if (rot90 === 180) {
      lx = g.pageW - sx;
      ly = g.pageH - sy;
    } else {
      lx = sy;
      ly = g.pageH - sx;
    }
    const rx = (lx - cx - dxMm) / scale;
    const ry = (ly - cy - dyMm) / scale;
    return {
      x: cx + rx * cos + ry * sin,
      y: cy - rx * sin + ry * cos,
    };
  };

  // Paint cards (dark ink) and registration marks (jet black) into the scan.
  // Bounding-box optimization: only evaluate pixels near cards or marks.
  const paintRect = (r: { x: number; y: number; w: number; h: number }, ink: number) => {
    // Forward-transform the 4 corners (with 2 mm pad) to find scan pixel bounding box.
    const corners = [
      [r.x - 1, r.y - 1],
      [r.x + r.w + 1, r.y - 1],
      [r.x - 1, r.y + r.h + 1],
      [r.x + r.w + 1, r.y + r.h + 1],
    ].map(([nx, ny]) => {
      const tx = (nx! - cx) * scale;
      const ty = (ny! - cy) * scale;
      const lx = cx + tx * cos - ty * sin + dxMm;
      const ly = cy + tx * sin + ty * cos + dyMm;
      let sx: number;
      let sy: number;
      if (rot90 === 0) {
        sx = lx;
        sy = ly;
      } else if (rot90 === 90) {
        sx = ly;
        sy = g.pageW - lx;
      } else if (rot90 === 180) {
        sx = g.pageW - lx;
        sy = g.pageH - ly;
      } else {
        sx = g.pageH - ly;
        sy = lx;
      }
      return [(sx + ox) * pxPerMm, (sy + oy) * pxPerMm] as const;
    });
    const x0 = Math.max(0, Math.floor(Math.min(...corners.map((c) => c[0]))));
    const x1 = Math.min(width - 1, Math.ceil(Math.max(...corners.map((c) => c[0]))));
    const y0 = Math.max(0, Math.floor(Math.min(...corners.map((c) => c[1]))));
    const y1 = Math.min(height - 1, Math.ceil(Math.max(...corners.map((c) => c[1]))));
    for (let py = y0; py <= y1; py++) {
      const rowOff = py * width;
      for (let px = x0; px <= x1; px++) {
        // 2×2 sub-pixel supersampling (simulating flatbed optical PSF).
        let hits = 0;
        for (const oySub of [-0.25, 0.25]) {
          for (const oxSub of [-0.25, 0.25]) {
            const nom = mapToNominal(px + oxSub, py + oySub);
            if (nom.x >= r.x && nom.x <= r.x + r.w && nom.y >= r.y && nom.y <= r.y + r.h) hits++;
          }
        }
        if (hits > 0) {
          const blended = Math.round(244 - ((244 - ink) * hits) / 4);
          gray[rowOff + px] = Math.min(gray[rowOff + px]!, blended);
        }
      }
    }
  };

  for (const c of cards) paintRect(c, 32);
  for (const m of marks) paintRect(m, 18);

  if (opts.noise) {
    // Deterministic pseudo-noise simulating flatbed paper texture and scanner grain.
    let seed = 1234567;
    for (let i = 0; i < gray.length; i++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      const delta = ((seed >>> 24) % 15) - 7;
      gray[i] = Math.max(0, Math.min(255, gray[i]! + delta));
    }
  }
  return { width, height, gray };
}

describe("image DPI header parsing", () => {
  it("reads PNG pHYs resolution", () => {
    const dpi = readImageDpi(makePngWithDpi(200, 200));
    expect(dpi).not.toBeNull();
    expect(dpi!.source).toBe("png-phys");
    expect(dpi!.dpiX).toBeCloseTo(200, 1);
    expect(dpi!.dpiY).toBeCloseTo(200, 1);
    expect(readImageDpi(makePngWithDpi(200, 200, 0))).toBeNull();
  });

  it("reads JPEG JFIF and prefers EXIF over JFIF (Epson Scan 2 / Image Capture)", () => {
    const jfifOnly = readImageDpi(makeJpegWithDpi({ jfifDpi: 300, jfifUnits: 1 }));
    expect(jfifOnly?.source).toBe("jpeg-jfif");
    expect(jfifOnly?.dpiX).toBeCloseTo(300, 1);

    const jfifCm = readImageDpi(makeJpegWithDpi({ jfifDpi: 118, jfifUnits: 2 }));
    expect(jfifCm?.dpiX).toBeCloseTo(118 * 2.54, 1);

    const bothLe = readImageDpi(makeJpegWithDpi({ jfifDpi: 72, exifDpi: 200, exifUnit: 2, bigEndian: false }));
    expect(bothLe?.source).toBe("jpeg-exif");
    expect(bothLe?.dpiX).toBeCloseTo(200, 1);

    const bothBe = readImageDpi(makeJpegWithDpi({ jfifDpi: 72, exifDpi: 300, exifUnit: 2, bigEndian: true }));
    expect(bothBe?.source).toBe("jpeg-exif");
    expect(bothBe?.dpiX).toBeCloseTo(300, 1);
  });

  it("falls back to paper-size aspect and A4 flatbed width snapping when headers lack DPI", () => {
    const s = scmSettings({ ...DEFAULT_SETTINGS, page: "letter", card: "standard" });
    // Exact 200 dpi Letter portrait scan (1700 × 2200 px) with no DPI header.
    const exact = resolveScanDpi(1700, 2200, s, null, null);
    expect(exact?.source).toBe("paper-size");
    expect(exact?.dpi).toBeCloseTo(200, 1);

    // Letter scanned on full A4 flatbed at 200 dpi (1700 × 2339 px) with no DPI header.
    const a4Bed = resolveScanDpi(1700, 2339, s, null, null);
    expect(a4Bed?.source).toBe("flatbed-width");
    expect(a4Bed?.dpi).toBe(200);

    // Manual override always wins.
    const manual = resolveScanDpi(1700, 2339, s, { dpiX: 300, dpiY: 300, source: "png-phys" }, 240);
    expect(manual).toEqual({ dpi: 240, source: "manual" });

    // Bogus stale 72 dpi JFIF tag (after EXIF stripping) on a 200 dpi Letter scan is ignored in favor of exact paper-size.
    const bogusJfif = resolveScanDpi(1700, 2200, s, { dpiX: 72, dpiY: 72, source: "jpeg-jfif" }, null);
    expect(bogusJfif?.source).toBe("paper-size");
    expect(bogusJfif?.dpi).toBeCloseTo(200, 1);
  });
});

describe("front-to-back rigid transform math", () => {
  /**
   * The most a back lands off its crooked front on the paper, mm. `s` is calibrated: its settings
   * undo the printer, which therefore turns a drawn point p into R(-θ0)p - o0. The front's extra
   * error is measured on the paper, so it is where the back must land, not where it is drawn.
   */
  const missOnPaper = (s: PrintSettings, next: Pick<PrintSettings, "backRotate" | "backOffsetX" | "backOffsetY">, front: { turn: number; x: number; y: number }) => {
    const g = grid(s);
    const c = { x: g.pageW / 2, y: g.pageH / 2 };
    const rot = (p: { x: number; y: number }, deg: number) => {
      const t = (deg * Math.PI) / 180;
      return { x: c.x + (p.x - c.x) * Math.cos(t) - (p.y - c.y) * Math.sin(t), y: c.y + (p.x - c.x) * Math.sin(t) + (p.y - c.y) * Math.cos(t) };
    };
    const printed = (q: { x: number; y: number }, b: typeof next) => {
      const drawn = rot({ x: q.x + b.backOffsetX, y: q.y + b.backOffsetY }, b.backRotate);
      const p = rot(drawn, -s.backRotate);
      return { x: p.x - s.backOffsetX, y: p.y - s.backOffsetY };
    };
    const corners = [15, g.pageW - 15].flatMap((x) => [15, g.pageH - 15].map((y) => ({ x, y })));
    return Math.max(
      ...[...corners, c].map((f) => {
        const turned = rot(f, front.turn);
        const target = throughSheet(g, { x: turned.x + front.x, y: turned.y + front.y });
        const q = throughSheet(g, f);
        // Calibrated, the saved settings land a back exactly behind a straight front.
        const straight = printed(q, s);
        expect(Math.hypot(straight.x - q.x, straight.y - q.y)).toBeLessThan(1e-9);
        const back = printed(q, next);
        return Math.hypot(back.x - target.x, back.y - target.y);
      }),
    );
  };

  it("mirrors front error through the sheet and composes cleanly with existing back calibration", () => {
    const scm = scmSettings({
      ...DEFAULT_SETTINGS,
      page: "letter",
      card: "standard",
      flip: "hand",
      backRotate: 0.35,
      backOffsetX: 0.4,
      backOffsetY: -0.9,
    });
    const g = grid(scm);
    expect(g.mirrorColumns).toBe(true);

    // Suppose the crooked front landed +0.75° CW, +1.6 mm right, -0.8 mm down relative to a normal front.
    const delta = { turn: 0.75, x: 1.6, y: -0.8 };
    const { next } = backSettingsForFrontDelta(scm, g, delta);

    // Printed through the same printer, every back lands on the crooked front it belongs to.
    expect(missOnPaper(scm, next, delta)).toBeLessThan(0.12);
  });

  it("adds the front's shift on the paper, after the printer's own error (issue #325, item 3)", () => {
    // 2° saved plus 0.5° more lands exactly on a turn step, so only the offsets' 0.1 mm rounding is left.
    const scm = scmSettings({ ...DEFAULT_SETTINGS, page: "letter", card: "standard", flip: "hand", backRotate: 2, backOffsetX: 5, backOffsetY: -4.5 });
    const delta = { turn: -0.5, x: 1.5, y: 2 };
    const { next } = backSettingsForFrontDelta(scm, grid(scm), delta);
    expect(next.backRotate).toBe(2.5);
    expect(next.backOffsetX).toBeCloseTo(3.5, 9);
    expect(next.backOffsetY).toBeCloseTo(-2.5, 9);
    // o0 + R(-θ_new)·dt, which takes the shift as made before the printer, misses by 0.145 mm.
    expect(missOnPaper(scm, next, delta)).toBeLessThan(0.08);
    // A straight front changes nothing.
    expect(backSettingsForFrontDelta(scm, grid(scm), { turn: 0, x: 0, y: 0 }).next).toEqual({ backRotate: 2, backOffsetX: 5, backOffsetY: -4.5 });
  });

  it("handles mirrorColumns = false (portrait hand-flip) with Y mirrored and turn reversed", () => {
    const port: PrintSettings = {
      ...DEFAULT_SETTINGS,
      page: "letter",
      landscape: false,
      flip: "hand",
      registration: "silhouette",
      backRotate: -0.2,
      backOffsetX: 0.5,
      backOffsetY: 0.3,
    };
    const g = grid(port);
    expect(g.mirrorColumns).toBe(false);

    const { backDelta, next } = backSettingsForFrontDelta(port, g, { turn: 0.5, x: 1.2, y: 2.0 });
    expect(backDelta.backRotate).toBeCloseTo(-0.5, 5);
    expect(backDelta.backOffsetX).toBeCloseTo(1.2, 5);
    expect(backDelta.backOffsetY).toBeCloseTo(-2.0, 5);
    expect(next.backRotate).toBe(-0.7);
    expect(next.backOffsetX).toBeCloseTo(1.7, 1);
    expect(next.backOffsetY).toBeCloseTo(-1.7, 1);
  });

  it("subtracts a saved baseline cleanly", () => {
    const base = { turn: 0.2, x: 1.1, y: -0.6 };
    const meas = { turn: 0.85, x: 2.4, y: 0.3 };
    const d = frontDeltaFromBaseline(meas, base);
    expect(d.turn).toBeCloseTo(0.65, 5);
    expect(d.x).toBeCloseTo(1.3, 1);
    expect(d.y).toBeCloseTo(0.9, 1);
    // Identical scan to baseline yields zero delta.
    const zero = frontDeltaFromBaseline(base, base);
    expect(zero.turn).toBeCloseTo(0, 6);
    expect(zero.x).toBeCloseTo(0, 6);
    expect(zero.y).toBeCloseTo(0, 6);
  });
});

describe("synthetic flatbed scan mark detection", () => {
  const scmLetter = scmSettings({
    ...DEFAULT_SETTINGS,
    page: "letter",
    card: "standard",
    flip: "hand",
    backRotate: 0.35,
    backOffsetX: 0.2,
    backOffsetY: -0.8,
  });

  it.each([0, 90, 180, 270] as const)("detects 3 SCM marks with dark cards & noise in %i° scan orientation at 200 dpi", (rot90) => {
    const scan = renderSyntheticFrontScan(scmLetter, {
      dpi: 200,
      turnDeg: 0.85,
      dxMm: 1.8,
      dyMm: -1.3,
      rot90,
      noise: true,
      drawCards: true,
    });
    const res = analyzeFrontScan(scan, scmLetter, { fileDpi: { dpiX: 200, dpiY: 200, source: "png-phys" } });
    expect(typeof res).toBe("object");
    if (typeof res === "string") throw new Error(res);

    expect(res.rot90).toBe(rot90);
    expect(res.marks).toHaveLength(3);
    expect(res.spread).toBeLessThan(0.1);
    expect(res.scale).toBeCloseTo(1.0, 2);
    expect(res.frontPose.turn).toBeCloseTo(0.85, 1);
    expect(res.frontPose.x).toBeCloseTo(1.8, 1);
    expect(res.frontPose.y).toBeCloseTo(-1.3, 1);
    // Mirrored into back (mirrorColumns = true): turn 0.35 - 0.85 = -0.50, X 0.2 - 1.8 = -1.6, Y -0.8 + (-1.3) = -2.1.
    expect(res.next.backRotate).toBe(-0.5);
    expect(res.next.backOffsetX).toBeCloseTo(-1.6, 0);
    expect(res.next.backOffsetY).toBeCloseTo(-2.1, 0);
  });

  it("cancels both scanner glass offset and normal printer front drift when a baseline scan is used", () => {
    // Straight sheet on a scanner whose glass sits (+1.5, +0.9) mm off and printer normally prints 0.15° CW.
    const straightScan = renderSyntheticFrontScan(scmLetter, {
      dpi: 200,
      turnDeg: 0.15,
      dxMm: 1.5,
      dyMm: 0.9,
      rot90: 90,
      noise: true,
    });
    const baseRes = analyzeFrontScan(straightScan, scmLetter, { manualDpi: 200 });
    if (typeof baseRes === "string") throw new Error(baseRes);

    // Crooked sheet on the SAME scanner glass (+1.5, +0.9) with extra crookedness (-0.7°, -2.0 mm, +1.1 mm).
    const crookedScan = renderSyntheticFrontScan(scmLetter, {
      dpi: 200,
      turnDeg: 0.15 - 0.7,
      dxMm: 1.5 - 2.0,
      dyMm: 0.9 + 1.1,
      rot90: 90,
      noise: true,
    });
    const res = analyzeFrontScan(crookedScan, scmLetter, { manualDpi: 200, baseline: baseRes.frontPose });
    if (typeof res === "string") throw new Error(res);

    expect(res.usedBaseline).toBe(true);
    expect(res.delta.turn).toBeCloseTo(-0.7, 1);
    expect(res.delta.x).toBeCloseTo(-2.0, 1);
    expect(res.delta.y).toBeCloseTo(1.1, 1);
    // Back delta for mirrorColumns=true: turn +0.7, X +2.0, Y +1.1.
    expect(res.next.backRotate).toBe(1.05);
    expect(res.next.backOffsetX).toBeCloseTo(2.2, 0);
    expect(res.next.backOffsetY).toBeCloseTo(0.3, 0);
  });

  it("anchors oversized A4 flatbed scans of a Letter sheet to the flush edge", () => {
    // Letter (215.9 × 279.4 mm) pushed into top-left of A4 flatbed (215.9 × 297 mm => +17.6 mm at bottom).
    const scan = renderSyntheticFrontScan(scmLetter, {
      dpi: 200,
      turnDeg: -0.6,
      dxMm: -1.1,
      dyMm: 0.7,
      rot90: 90,
      extraH: 17.6,
      flushFar: false,
      noise: true,
    });
    const res = analyzeFrontScan(scan, scmLetter, { fileDpi: { dpiX: 200, dpiY: 200, source: "jpeg-exif" } });
    if (typeof res === "string") throw new Error(res);

    expect(res.oversizedScan).toBe(true);
    expect(res.frontPose.turn).toBeCloseTo(-0.6, 1);
    expect(res.frontPose.x).toBeCloseTo(-1.1, 1);
    expect(res.frontPose.y).toBeCloseTo(0.7, 1);
  });

  it("doesn't take a strip of blank scan for a shifted front", () => {
    const strip = { dpi: 200, rot90: 90 as const, extraH: 1.27 };
    const scan = renderSyntheticFrontScan(scmLetter, strip);
    const read = (from: GrayScan, corner?: "tl" | "br") => {
      const res = analyzeFrontScan(from, scmLetter, { manualDpi: 200, corner });
      if (typeof res === "string") throw new Error(res);
      return res;
    };
    // Ten blank rows below a perfect sheet: which side they're on can't be told, so the reading is flagged.
    const unsure = read(scan);
    expect([unsure.looseOrigin, unsure.originUncertain]).toEqual([true, true]);
    const known = read(scan, "tl");
    expect(known.originUncertain).toBe(false);
    expect(Math.hypot(known.frontPose.x, known.frontPose.y)).toBeLessThan(0.05);
    const far = read(renderSyntheticFrontScan(scmLetter, { ...strip, flushFar: true }), "br");
    expect(Math.hypot(far.frontPose.x, far.frontPose.y)).toBeLessThan(0.05);
    // A scan of the paper's own size needs no corner, and a much bigger one shows its edge by its marks whatever corner is remembered.
    expect(read(renderSyntheticFrontScan(scmLetter, { dpi: 200, rot90: 90 })).originUncertain).toBe(false);
    const bed = read(renderSyntheticFrontScan(scmLetter, { dpi: 200, rot90: 90, extraH: 17.6 }), "br");
    expect(bed.originUncertain).toBe(false);
    expect(Math.hypot(bed.frontPose.x, bed.frontPose.y)).toBeLessThan(0.05);
  });

  it("infers 300 dpi flatbed-width DPI against original dimensions when a high-DPI full-bed scan was downscaled", () => {
    // Simulate a 300 dpi Letter-on-A4 scan (2550 × 3508 px) downscaled to ~291 dpi (2471 × 3400 px) with no DPI metadata.
    const origW = 2550;
    const origH = 3508;
    const scale = 3400 / origH;
    const effDpi = 300 * scale;
    const scan = renderSyntheticFrontScan(scmLetter, {
      dpi: effDpi,
      turnDeg: 0.5,
      dxMm: 1.0,
      dyMm: -0.7,
      rot90: 90,
      extraH: 17.6,
      flushFar: false,
    });
    const res = analyzeFrontScan(scan, scmLetter, { origWidth: origW, origHeight: origH });
    if (typeof res === "string") throw new Error(res);

    expect(res.dpi).toBe(300);
    expect(res.dpiSource).toBe("flatbed-width");
    expect(res.frontPose.turn).toBeCloseTo(0.5, 1);
    expect(res.frontPose.x).toBeCloseTo(1.0, 1);
    expect(res.frontPose.y).toBeCloseTo(-0.7, 1);
  });

  it("detects borderless SCM marks (3.5 mm inset) even when shifted toward the paper edge", () => {
    const borderless = scmSettings({ ...DEFAULT_SETTINGS, page: "letter", card: "standard", scmBorderless: true, flip: "hand" });
    const scan = renderSyntheticFrontScan(borderless, {
      dpi: 200,
      turnDeg: 0.5,
      dxMm: -0.9,
      dyMm: -0.8,
      rot90: 0,
      noise: true,
    });
    const res = analyzeFrontScan(scan, borderless, { manualDpi: 200 });
    if (typeof res === "string") throw new Error(res);

    expect(res.marks).toHaveLength(3);
    expect(res.frontPose.turn).toBeCloseTo(0.5, 1);
    expect(res.frontPose.x).toBeCloseTo(-0.9, 1);
    expect(res.frontPose.y).toBeCloseTo(-0.8, 1);
  });

  it("supports custom Silhouette 3-mark layouts and 4-mark Cameo 5 Alpha layouts", () => {
    const customSil: PrintSettings = {
      ...DEFAULT_SETTINGS,
      page: "letter",
      landscape: false,
      columns: 2,
      rows: 2,
      registration: "silhouette",
      registrationInset: 10,
      registrationLength: 8.89,
      flip: "hand",
    };
    const scan3 = renderSyntheticFrontScan(customSil, { dpi: 150, turnDeg: -1.1, dxMm: 1.4, dyMm: 0.9, rot90: 0, noise: true });
    const res3 = analyzeFrontScan(scan3, customSil, { manualDpi: 150 });
    if (typeof res3 === "string") throw new Error(res3);
    expect(res3.marks).toHaveLength(3);
    expect(res3.frontPose.turn).toBeCloseTo(-1.1, 1);
    expect(res3.frontPose.x).toBeCloseTo(1.4, 1);
    expect(res3.frontPose.y).toBeCloseTo(0.9, 1);

    const alpha4 = scmSettings({ ...DEFAULT_SETTINGS, page: "letter", card: "standard", scmMarks: 4, flip: "hand" });
    const scan4 = renderSyntheticFrontScan(alpha4, { dpi: 200, turnDeg: 0.5, dxMm: -0.9, dyMm: 1.2, rot90: 0, noise: true });
    const res4 = analyzeFrontScan(scan4, alpha4, { manualDpi: 200 });
    if (typeof res4 === "string") throw new Error(res4);
    expect(res4.marks).toHaveLength(4);
    expect(res4.frontPose.turn).toBeCloseTo(0.5, 1);
    expect(res4.frontPose.x).toBeCloseTo(-0.9, 1);
    expect(res4.frontPose.y).toBeCloseTo(1.2, 1);
  });

  it("flags scaled prints (e.g. accidental Fit to Page at 96%)", () => {
    const scan = renderSyntheticFrontScan(scmLetter, { dpi: 200, scale: 0.96, rot90: 90 });
    const res = analyzeFrontScan(scan, scmLetter, { manualDpi: 200 });
    if (typeof res === "string") throw new Error(res);
    expect(res.scale).toBeCloseTo(0.96, 2);
  });

  it("returns clear errors when marks are off or missing from a blank scan", () => {
    const noMarks: PrintSettings = { ...DEFAULT_SETTINGS, registration: "none" };
    expect(expectedFrontMarks(noMarks)).toBeNull();
    const blank: GrayScan = { width: 1700, height: 2200, gray: new Uint8Array(1700 * 2200).fill(250) };
    expect(typeof analyzeFrontScan(blank, noMarks, { manualDpi: 200 })).toBe("string");
    const err = analyzeFrontScan(blank, scmLetter, { manualDpi: 200 });
    expect(typeof err).toBe("string");
    expect(err).toContain("Couldn't find");
  });

  it("fits rigid 2D poses accurately in isolation", () => {
    const nom = [
      { x: 12.5, y: 12.5 },
      { x: 269.4, y: 10 },
      { x: 10, y: 205.9 },
    ];
    const fit = fitFrontPose(nom, nom, 279.4, 215.9);
    expect(fit.pose.turn).toBeCloseTo(0, 6);
    expect(fit.pose.x).toBeCloseTo(0, 6);
    expect(fit.pose.y).toBeCloseTo(0, 6);
    expect(fit.spread).toBeCloseTo(0, 6);
    expect(fit.scale).toBeCloseTo(1, 6);
  });
});
