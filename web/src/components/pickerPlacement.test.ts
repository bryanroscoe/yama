// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { localBoundsIn, pickerPlacement } from "./pickerPlacement";

describe("picker placement", () => {
  const viewport = { width: 1024, height: 640 };
  it("opens a bottom-of-screen field above and keeps the complete scroll box visible", () => {
    const field = { left: 780, top: 558, bottom: 602, width: 220 };
    const p = pickerPlacement(field, viewport);
    expect(p.opensAbove).toBe(true);
    expect(field.top - 4 - p.maxHeight).toBeGreaterThanOrEqual(16);
    expect(field.left + p.left + p.width).toBeLessThanOrEqual(1008);
  });
  it("opens below when there is room, with a readable width even in a narrow seat", () => {
    const field = { left: 16, top: 70, bottom: 114, width: 210 };
    const p = pickerPlacement(field, viewport);
    expect(p.opensAbove).toBe(false);
    expect(p.width).toBeGreaterThan(field.width);
    expect(field.bottom + 4 + p.maxHeight).toBeLessThanOrEqual(624);
  });
  it("fits inside a scrolling sheet as well as the viewport", () => {
    const field = { left: 300, top: 470, bottom: 514, width: 424 };
    const p = pickerPlacement(field, viewport, { top: 300, bottom: 530 });
    expect(p.opensAbove).toBe(true);
    expect(field.top - 4 - p.maxHeight).toBeGreaterThanOrEqual(300);
    expect(p.maxHeight).toBeGreaterThan(100);
  });
  it("caps either direction to the available space in a very short region", () => {
    const field = { left: 40, top: 100, bottom: 144, width: 240 };
    const p = pickerPlacement(field, { width: 320, height: 240 }, { top: 70, bottom: 190 });
    expect(p.maxHeight).toBeLessThanOrEqual(42);
    expect(p.width).toBeLessThanOrEqual(288);
    expect(p.maxHeight).toBeGreaterThanOrEqual(0);
  });

  it("measures an input's local bounds inside a scrolled rotated sheet so placement opens above when space below is tight", () => {
    const sheet = document.createElement("div");
    const wrap = document.createElement("div");
    const input = document.createElement("input");
    sheet.append(wrap);
    wrap.append(input);
    document.body.append(sheet);

    Object.defineProperty(sheet, "scrollTop", { value: 60, configurable: true });
    Object.defineProperty(sheet, "scrollLeft", { value: 0, configurable: true });
    Object.defineProperty(wrap, "offsetParent", { value: sheet, configurable: true });
    Object.defineProperty(wrap, "offsetLeft", { value: 16, configurable: true });
    Object.defineProperty(wrap, "offsetTop", { value: 350, configurable: true });
    Object.defineProperty(wrap, "clientLeft", { value: 1, configurable: true });
    Object.defineProperty(wrap, "clientTop", { value: 1, configurable: true });
    Object.defineProperty(input, "offsetParent", { value: wrap, configurable: true });
    Object.defineProperty(input, "offsetLeft", { value: 0, configurable: true });
    Object.defineProperty(input, "offsetTop", { value: 0, configurable: true });
    Object.defineProperty(input, "offsetWidth", { value: 416, configurable: true });
    Object.defineProperty(input, "offsetHeight", { value: 44, configurable: true });

    const local = localBoundsIn(input, sheet);
    expect(local).toEqual({ left: 17, top: 291, bottom: 335, width: 416 });
    const p = pickerPlacement(local!, { width: 478, height: 364 }, { top: 0, bottom: 364 });
    expect(p.opensAbove).toBe(true);
    expect(p.maxHeight).toBeGreaterThan(150);
    expect(local!.top - 4 - p.maxHeight).toBeGreaterThanOrEqual(16);

    sheet.remove();
  });
});
