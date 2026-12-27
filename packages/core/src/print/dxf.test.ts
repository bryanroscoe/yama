import { describe, expect, it } from "vitest";
import { cutBorderProblem, cutPlacement, cutRadius, cutTemplateDxf, cutTrims, DEFAULT_SETTINGS, grid, layoutWarnings, PAGE_SIZES, scmSettings, sheetTrims } from "./index";

describe("DXF R12 cut template and cut placement", () => {
  it("writes an AC1009 millimetre DXF with CUT layer, inverted Y, and zero registration marks", () => {
    const s = scmSettings({ ...DEFAULT_SETTINGS, page: "a4", pageW: PAGE_SIZES.a4.w, pageH: PAGE_SIZES.a4.h });
    const { pageW, pageH, trims } = sheetTrims(s);
    const dxf = cutTemplateDxf(pageW, pageH, trims, cutRadius(s));
    expect(dxf).toContain("$ACADVER\n1\nAC1009");
    expect(dxf).toContain("$INSUNITS\n70\n4");
    expect(dxf).toContain("$MEASUREMENT\n70\n1");
    expect(dxf).toContain(`$EXTMAX\n10\n${pageW}\n20\n${pageH}`);
    expect(dxf).toContain("LAYER\n2\nCUT");
    // Exactly 8 closed polylines (one per card), never any registration mark shapes.
    expect(dxf.match(/\nPOLYLINE\n/g)).toHaveLength(8);
    expect(dxf.match(/\nSEQEND\n/g)).toHaveLength(8);
  });

  it("emits 4 vertices per square card and smooth corner arcs for rounded cards", () => {
    const trim = [{ x: 20, y: 30, w: 63, h: 88 }];
    const square = cutTemplateDxf(215.9, 279.4, trim, 0);
    expect(square.match(/\nVERTEX\n/g)).toHaveLength(4);
    // Top-left (20, 30) in page coords becomes (20, 279.4 - 30 = 249.4) in DXF Y-up coords.
    expect(square).toContain("10\n20\n20\n249.4\n30\n0");

    const rounded = cutTemplateDxf(215.9, 279.4, trim, 3);
    expect(rounded.match(/\nVERTEX\n/g)!.length).toBeGreaterThan(20);
  });

  it("computes cut placement centering and flags cuts crossing Studio's cut border", () => {
    const s = scmSettings({ ...DEFAULT_SETTINGS, page: "letter", pageW: PAGE_SIZES.letter.w, pageH: PAGE_SIZES.letter.h });
    const { pageW, pageH, trims } = sheetTrims(s);
    const centered = cutPlacement(pageW, pageH, trims)!;
    expect(centered.centered).toBe(true);
    expect(cutBorderProblem(pageW, pageH, trims, s)).toBeNull();

    // Shifting by 2.5 mm right moves left edge from 11.825 mm to 9.325 mm (< 10 mm cut border).
    const shifted = cutTrims(trims, { cutShiftX: 2.5, cutShiftY: 0 });
    expect(cutPlacement(pageW, pageH, shifted)!.centered).toBe(false);
    expect(cutBorderProblem(pageW, pageH, shifted, s)).toMatch(/cut border \(10 mm/);

    // Borderless SCM uses an enlarged Studio page, so no 10 mm border error.
    expect(cutBorderProblem(pageW, pageH, shifted, { ...s, scmBorderless: true })).toBeNull();
  });

  it("flags a cut offset that pushes a borderless sheet's cut past its 3.5 mm border (issue #325, item 2)", () => {
    const s = scmSettings({ ...DEFAULT_SETTINGS, page: "letter", pageW: PAGE_SIZES.letter.w, pageH: PAGE_SIZES.letter.h, scmBorderless: true });
    const { pageW, pageH, trims } = sheetTrims(s);
    expect(cutBorderProblem(pageW, pageH, trims, s)).toBeNull();
    const top = Math.min(...trims.map((t) => t.y));
    // A cut that landed 3 mm down moves the cut file's lines 3 mm up, past the border.
    const shifted = cutTrims(trims, { cutShiftX: 0, cutShiftY: 3 });
    expect(top - 3).toBeLessThan(3.5);
    expect(cutBorderProblem(pageW, pageH, shifted, s)).toMatch(/cut border \(3.5 mm/);
    // Cards moved past the border themselves: the layout's own warning names the same 3.5 mm.
    const moved = { ...s, offsetY: -3 };
    expect(layoutWarnings(grid(moved), moved).join(" ")).toMatch(/cut border \(3.5 mm/);
  });
});
