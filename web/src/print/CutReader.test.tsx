// @vitest-environment jsdom
import { backEdgeScales, calibrationFrontGauges, cutTestGauges, cutTestScales, DEFAULT_SETTINGS, grid, scmSettings, type CutRecord, type PrintSettings } from "@yama/core/print";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CutReader } from "./CutReader";

// SCM Letter landscape 4 × 2, cut on the Electrostatic mat with −0.6 down already in its cut file.
const s: PrintSettings = scmSettings({ ...DEFAULT_SETTINGS, registration: "scm", landscape: true, flip: "hand", cutMat: "electrostatic", cutShiftY: -0.6 });
const slots = Array.from({ length: grid(s).perPage }, (_, i) => i);

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const show = async (node: React.ReactNode) => act(async () => root.render(node));
const set = async (input: HTMLInputElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
const scaleBox = (card: number, edge: string) => host.querySelector<HTMLInputElement>(`input[aria-label="Card ${card}, ${edge} scale, where the cut crosses it in mm"]`)!;
const gaugeBox = (letter: string) => host.querySelector<HTMLInputElement>(`input[aria-label="Gauge ${letter}, gap from the paper's edge in mm"]`)!;
const press = async (words: string) =>
  act(async () => {
    [...host.querySelectorAll("button")].find((b) => b.textContent === words)!.click();
  });
const text = () => host.textContent ?? "";

/** Every card read as a cut that landed 0.3 mm right and 0.2 mm up of the print. */
const readShift = async (cards: number[]) => {
  for (const card of cards) {
    await set(scaleBox(card, "left side"), "R 0.3");
    await set(scaleBox(card, "right side"), "r0.3");
    await set(scaleBox(card, "top"), "U 0.2");
    await set(scaleBox(card, "bottom"), "-0.2");
  }
};

describe("reading the cut test sheet", () => {
  it("has a box for every card's four scales and each lettered gauge", async () => {
    await show(<CutReader settings={s} slots={slots} onApply={() => {}} />);
    expect(host.querySelectorAll("input[aria-label^='Card ']")).toHaveLength(cutTestScales(s, slots).length);
    for (const x of cutTestGauges(s)) expect(gaugeBox(x.label)).not.toBeNull();
  });

  it("works out the Cut offset from a shift and changes nothing until asked", async () => {
    const onApply = vi.fn();
    await show(<CutReader settings={s} slots={slots} onApply={onApply} />);
    await readShift([1, 4, 5, 8]);
    expect(text()).toContain("0.30 mm right");
    expect(text()).toContain("0.20 mm up");
    expect(text()).toContain("no turn or stretch worth fixing");
    expect(text()).toContain("Landed right 0 → 0.3 mm, Landed down -0.6 → -0.8 mm");
    expect(onApply).not.toHaveBeenCalled();
    await press("Use these numbers");
    expect(onApply).toHaveBeenCalledWith({ cutShiftX: 0.3, cutShiftY: -0.8 });
    expect(scaleBox(1, "top").value).toBe("");
  });

  it("says when the cut is turned, which no offset cancels", async () => {
    await show(<CutReader settings={s} slots={slots} onApply={() => {}} />);
    const g = grid(s);
    const a = (0.4 * Math.PI) / 180;
    for (const k of cutTestScales(s, slots)) {
      const [rx, ry] = [k.at.x - g.pageW / 2, k.at.y - g.pageH / 2];
      const v = k.reads === "x" ? -a * ry : a * rx;
      const edge = k.edge === "left" ? "left side" : k.edge === "right" ? "right side" : k.edge;
      await set(scaleBox(k.card, edge), v.toFixed(2));
    }
    expect(text()).toContain("Not only a shift");
    expect(text()).toContain("turned 0.40° clockwise");
    expect(text()).toContain("sitting crooked on the mat");
  });

  it("takes the calibration front's numbered gauges when that's the sheet, and keeps the scales already read", async () => {
    await show(<CutReader settings={s} slots={slots} onApply={() => {}} />);
    const numbered = calibrationFrontGauges(s);
    expect(numbered.length).toBeGreaterThan(0);
    await set(scaleBox(1, "top"), "D 0.5");
    expect(gaugeBox("1")).toBeNull();
    const select = [...host.querySelectorAll("select")].find((x) => [...x.options].some((o) => o.value === "calibration"))!;
    await act(async () => {
      select.value = "calibration";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    for (const x of numbered) expect(gaugeBox(x.label)).not.toBeNull();
    for (const x of cutTestGauges(s)) expect(gaugeBox(x.label)).toBeNull();
    expect(scaleBox(1, "top").value).toBe("D 0.5");
  });

  it("reads the gauges as where the printer put the page, and warns of a scaled print", async () => {
    await show(<CutReader settings={s} slots={slots} onApply={() => {}} />);
    const gauges = cutTestGauges(s);
    const left = gauges.find((x) => x.edge === "left");
    const right = gauges.find((x) => x.edge === "right");
    if (!left || !right) throw new Error("this layout should have side gauges");
    // 0.5 mm right on the paper, at 100%.
    await set(gaugeBox(left.label), "4.5");
    await set(gaugeBox(right.label), "3.5");
    expect(text()).toContain("The print sits 0.50 mm right on the paper");
    expect(text()).not.toContain("Scaled");
    // Both gaps 2 mm wider than they should be: printed about 1.5% small.
    await set(gaugeBox(left.label), "6");
    await set(gaugeBox(right.label), "6");
    expect(text()).toContain("Scaled");
  });

  it("logs each sheet on the profile and averages the sheets cut on this mat", async () => {
    const onRecord = vi.fn(async (_: CutRecord) => {});
    const onApply = vi.fn();
    const old = (id: string, mat: CutRecord["mat"], y: number): CutRecord => ({
      id,
      date: "2026-12-20",
      mat,
      cutWith: { cutShiftX: 0, cutShiftY: 0 },
      readings: {},
      says: { cutShiftX: 0.1, cutShiftY: y },
      turn: 0,
      stretchX: 0,
      stretchY: 0,
      spread: 0.05,
    });
    const log = { profile: "Thin glossy", records: [old("a", "electrostatic", -0.6), old("b", "electrostatic", -0.8), old("c", "sticky", 1)] };
    await show(<CutReader settings={s} slots={slots} onApply={onApply} log={log} onRecord={onRecord} newId={() => "sheet1"} />);
    expect(text()).toContain("2 sheets average");
    expect(text()).toContain("(1 on the other mat)");
    await press("Use the average");
    expect(onApply).toHaveBeenCalledWith({ cutShiftX: 0.1, cutShiftY: -0.7 });

    await readShift([1, 8]);
    await press("Only add this sheet to the log");
    expect(onRecord).toHaveBeenCalledTimes(1);
    const record = onRecord.mock.calls[0]![0];
    expect(record.mat).toBe("electrostatic");
    expect(record.cutWith).toEqual({ cutShiftX: 0, cutShiftY: -0.6 });
    expect(record.says.cutShiftX).toBeCloseTo(0.3, 9);
    expect(record.says.cutShiftY).toBeCloseTo(-0.8, 9);
    expect(record.readings["1-left"]).toBeCloseTo(0.3, 9);
    expect(record.readings["8-top"]).toBeCloseTo(-0.2, 9);
    expect(onApply).toHaveBeenCalledTimes(1);
  });

  it("sets the back alignment too from a cut calibration sheet's back edges, less the cut's own error", async () => {
    const onApply = vi.fn();
    const onApplyBacks = vi.fn();
    const hand: PrintSettings = { ...s, flip: "hand-same", backOffsetX: 0.1, backOffsetY: 0, backRotate: 0 };
    const backBox = (card: number, edge: string) => host.querySelector<HTMLInputElement>(`input[aria-label="Back of card ${card}, ${edge} scale, where the cut crosses it in mm"]`)!;
    await show(<CutReader settings={hand} slots={slots} onApply={onApply} />);
    expect(host.querySelector("input[aria-label^='Back of card']")).toBeNull();
    await show(<CutReader settings={hand} slots={slots} onApply={onApply} onApplyBacks={onApplyBacks} />);
    // The cut landed 0.3 mm right and 0.2 mm up of the front, so from the back 0.3 mm left; the backs need 0.5 mm right.
    const backs = backEdgeScales(hand);
    const { mirrorColumns } = grid(hand);
    for (const k of backs.filter((x) => [1, 4, 5, 8].includes(x.card))) {
      const v = k.reads === "x" ? 0.5 + (mirrorColumns ? -0.3 : 0.3) : mirrorColumns ? -0.2 : 0.2;
      await set(backBox(k.card, k.edge === "left" ? "left side" : k.edge === "right" ? "right side" : k.edge), v.toFixed(2));
    }
    expect(text()).toContain("Read the fronts' scales above too");
    await readShift([1, 4, 5, 8]);
    expect(text()).toContain("Backs right 0.1 → 0.6 mm, Backs down 0 → 0 mm");
    await press("Use these numbers");
    expect(onApply).toHaveBeenCalledWith({ cutShiftX: 0.3, cutShiftY: -0.8 });
    expect(onApplyBacks).toHaveBeenCalledWith({ backRotate: 0, backOffsetX: 0.6, backOffsetY: 0 });
  });

  it("doesn't put a sheet's offset on settings that changed while it was saving", async () => {
    let done = () => {};
    const onRecord = vi.fn(() => new Promise<void>((resolve) => (done = resolve)));
    const onApply = vi.fn();
    const log = { profile: "Thin glossy", records: [] };
    await show(<CutReader settings={s} slots={slots} onApply={onApply} log={log} onRecord={onRecord} />);
    await readShift([1, 8]);
    await press("Use these numbers");
    expect(onRecord).toHaveBeenCalledTimes(1);
    await show(<CutReader settings={{ ...s, cutMat: "sticky" }} slots={slots} onApply={onApply} log={log} onRecord={onRecord} />);
    await act(async () => done());
    expect(onApply).not.toHaveBeenCalled();
    expect(text()).toContain("Cut offset was left as it is");
  });
});
