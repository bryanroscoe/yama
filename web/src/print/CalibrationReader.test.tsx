// @vitest-environment jsdom
import { calibrationScales, cleanSettings, DEFAULT_SETTINGS, grid, PAGE_SIZES, scmSettings, type CalibrationRecord, type PrintSettings } from "@yama/core/print";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CalibrationReader } from "./CalibrationReader";

const saveFile = vi.hoisted(() => vi.fn());
vi.mock("../download", async (original) => ({ ...(await original<typeof import("../download")>()), saveFile }));

const settings = (over: Partial<PrintSettings> = {}) => cleanSettings({ ...DEFAULT_SETTINGS, flip: "hand", ...over });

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
const box = (card: number, edge: string) => host.querySelector<HTMLInputElement>(`input[aria-label="Card ${card}, ${edge} scale, reading in mm"]`);
const type = async (card: number, edge: string, value: string) =>
  act(async () => {
    const input = box(card, edge)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
const press = async (words: string) =>
  act(async () => {
    [...host.querySelectorAll("button")].find((b) => b.textContent === words)!.click();
  });
const result = () => host.querySelector(".pp-gauge-result")?.textContent ?? "";

describe("reading the calibration sheet", () => {
  it("has the sheet's PDF and a box for each of every card's four scales", async () => {
    await show(<CalibrationReader onToggle={() => {}} settings={settings()} onApply={() => {}} />);
    expect([...host.querySelectorAll("button")].some((b) => b.textContent === "Calibration sheet (PDF)")).toBe(true);
    expect(host.querySelectorAll("fieldset")).toHaveLength(9);
    expect(host.querySelectorAll('input[type="text"]')).toHaveLength(36);
    expect(box(1, "top")).not.toBeNull();
    expect(box(9, "right side")).not.toBeNull();
  });

  it("has a cut file of its own for a cutting machine, with every card's place", async () => {
    await show(<CalibrationReader onToggle={() => {}} settings={settings()} onApply={() => {}} />);
    const cut = () => [...host.querySelectorAll("button")].find((b) => b.textContent!.startsWith("Its cut file"));
    expect(cut()).toBeUndefined();
    await show(<CalibrationReader onToggle={() => {}} settings={scmSettings(settings({ registration: "scm" }))} onApply={() => {}} />);
    expect(cut()!.textContent).toBe("Its cut file (.studio3)");
    expect(cut()!.disabled).toBe(false);
    await act(async () => cut()!.click());
    const [blob, name] = saveFile.mock.calls.at(-1)!;
    expect(name).toMatch(/^Calibration sheet cut.*\.studio3$/);
    expect(((await blob) as Blob).size).toBeGreaterThan(1000);
  });

  it("has a Studio file for A4 with the mat and Cut offset, and the DXF for paper it isn't made for", async () => {
    const a4 = scmSettings(settings({ page: "a4", pageW: PAGE_SIZES.a4.w, pageH: PAGE_SIZES.a4.h, registration: "scm", cutMat: "electrostatic", cutShiftX: -0.1, cutShiftY: -0.2 }));
    await show(<CalibrationReader onToggle={() => {}} settings={a4} onApply={() => {}} />);
    const cut = () => [...host.querySelectorAll("button")].find((b) => b.textContent!.startsWith("Its cut file"))!;
    expect(cut().textContent).toBe("Its cut file (.studio3)");
    expect(host.textContent).toContain("make the first sheet plain paper");
    await act(async () => cut().click());
    expect(saveFile.mock.calls.at(-1)![1]).toBe("Calibration sheet cut (electrostatic) landed R-0.10 D-0.20.studio3");
    await show(<CalibrationReader onToggle={() => {}} settings={scmSettings(settings({ page: "legal", pageW: PAGE_SIZES.legal.w, pageH: PAGE_SIZES.legal.h, registration: "scm" }))} onApply={() => {}} />);
    expect(cut().textContent).toBe("Its cut file (DXF)");
    expect(host.textContent).not.toContain("make the first sheet plain paper");
  });

  it("works out one move of the whole back page and changes nothing until asked", async () => {
    const s = settings({ backRotate: 0.2, backOffsetX: 0.4 });
    const onApply = vi.fn();
    await show(<CalibrationReader onToggle={() => {}} settings={s} onApply={onApply} />);
    // Every card's back 0.5 mm too far right and 0.3 mm too high: read L 0.5 on tops and bottoms, D 0.3 on sides.
    for (let card = 1; card <= 3; card++) {
      await type(card, "top", "L 0.5");
      await type(card, "bottom", "l0.5");
      await type(card, "left side", "D 0.3");
      await type(card, "right side", "0.3");
    }
    const said = result();
    expect(said).toContain("0.00°");
    expect(said).toContain("0.50 mm left");
    expect(said).toContain("0.30 mm down");
    expect(said).toContain("12 readings");
    expect(said).toContain("within 0.00 mm");
    expect(said).toContain("Turn the backs 0.2° → 0.2°, Backs right 0.4 → -0.1 mm, Backs down 0 → 0.3 mm");
    expect(onApply).not.toHaveBeenCalled();
    await press("Use these numbers");
    expect(onApply).toHaveBeenCalledWith({ backRotate: 0.2, backOffsetX: -0.1, backOffsetY: 0.3 });
    expect(box(1, "top")!.value).toBe("");
  });

  it("doesn't put a sheet's numbers on settings that changed while it was saving", async () => {
    let done = () => {};
    const onRecord = vi.fn(() => new Promise<void>((resolve) => (done = resolve)));
    const onApply = vi.fn();
    const log = { profile: "Epson", records: [] };
    await show(<CalibrationReader onToggle={() => {}} settings={settings()} onApply={onApply} log={log} onRecord={onRecord} />);
    for (let card = 1; card <= 3; card++) {
      await type(card, "top", "L 0.5");
      await type(card, "left side", "D 0.3");
    }
    await press("Use these numbers");
    expect(onRecord).toHaveBeenCalledTimes(1);
    await show(<CalibrationReader onToggle={() => {}} settings={settings({ backOffsetX: 2 })} onApply={onApply} log={log} onRecord={onRecord} />);
    await act(async () => done());
    expect(onApply).not.toHaveBeenCalled();
    expect(host.textContent).toContain("the back alignment was left as it is");
  });

  it("finds the turn from cards that disagree, and warns of a misread", async () => {
    const s = settings();
    const g = grid(s);
    await show(<CalibrationReader onToggle={() => {}} settings={s} onApply={() => {}} />);
    // Turned 0.3° anticlockwise to undo: each scale reads −a·ry or a·rx with a = −0.3°.
    const a = (-0.3 * Math.PI) / 180;
    const scales = calibrationScales(s);
    for (const k of scales.filter((x) => x.card <= 4)) {
      const v = k.reads === "x" ? -a * (k.zero.y - g.pageH / 2) : a * (k.zero.x - g.pageW / 2);
      await type(k.card, k.edge === "left" || k.edge === "right" ? `${k.edge} side` : k.edge, v.toFixed(3));
    }
    expect(result()).toContain("0.30° anticlockwise");
    expect(result()).toContain("Turn the backs 0° → -0.3°");
    // One box with R typed for L: the fit misses it, and says where.
    const top = scales.find((x) => x.card === 2 && x.edge === "top")!;
    const v = -a * (top.zero.y - g.pageH / 2);
    await type(2, "top", `${v > 0 ? "L" : "R"} ${(Math.abs(v) + 1.5).toFixed(2)}`);
    expect(result()).toContain("Check");
    expect(result()).toContain("card 2 top");
  });

  it("says when a box isn't a reading or has a letter for the other kind of scale", async () => {
    await show(<CalibrationReader onToggle={() => {}} settings={settings()} onApply={() => {}} />);
    await type(1, "top", "x");
    expect(host.textContent).toContain("Not a reading: card 1 top");
    await type(1, "top", "D 0.5");
    expect(host.textContent).toContain("check card 1 top");
    // Neither counts: nothing to work out yet.
    expect(result()).toBe("");
  });

  it("switches the sheet between corrected and raw, and says which it expects", async () => {
    const onToggle = vi.fn();
    await show(<CalibrationReader settings={settings({ backRotate: 0.35 })} onToggle={onToggle} onApply={() => {}} />);
    const check = [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find((c) => c.closest("label")?.textContent?.includes("Print the calibration sheet with these corrections"))!;
    expect(check.checked).toBe(true);
    expect(host.textContent).toContain("printed with the corrections on, at the numbers set now (Turn the backs 0.35°");
    await act(async () => check.click());
    expect(onToggle).toHaveBeenCalledWith(false);
    await show(<CalibrationReader settings={settings({ backRotate: 0.35, calibrationCorrected: false })} onToggle={onToggle} onApply={() => {}} />);
    expect(host.textContent).toContain("a raw sheet, printed with the corrections off: the readings are the whole fix, from 0");
  });

  it("on a raw sheet, gives the whole fix from 0, not from the settings", async () => {
    const onApply = vi.fn();
    await show(<CalibrationReader onToggle={() => {}} settings={settings({ backOffsetX: 2, backRotate: 1, calibrationCorrected: false })} onApply={onApply} />);
    for (let card = 1; card <= 3; card++) {
      await type(card, "top", "L 0.5");
      await type(card, "bottom", "L 0.5");
      await type(card, "left side", "D 0.3");
      await type(card, "right side", "D 0.3");
    }
    expect(result()).toContain("Turn the backs 1° → 0°, Backs right 2 → -0.5 mm, Backs down 0 → 0.3 mm");
    await press("Use these numbers");
    expect(onApply).toHaveBeenCalledWith({ backRotate: 0, backOffsetX: -0.5, backOffsetY: 0.3 });
  });

  it("says plainly when a corrected sheet reads 0, and not for a raw one", async () => {
    const zeros = async () => {
      for (let card = 1; card <= 3; card++) for (const edge of ["top", "bottom", "left side", "right side"]) await type(card, edge, edge === "top" && card === 2 ? "R 0.1" : "0");
    };
    await show(<CalibrationReader onToggle={() => {}} settings={settings({ backRotate: 0.35 })} onApply={() => {}} />);
    await zeros();
    expect(result()).toContain("the corrections work");
    expect(result()).toContain("so it is optional");
    expect(result()).not.toContain("print it again");
    expect(host.querySelector("[aria-live]")!.textContent).toContain("the corrections work");
    await show(<CalibrationReader onToggle={() => {}} settings={settings({ backRotate: 0.35, calibrationCorrected: false })} onApply={() => {}} />);
    await zeros();
    expect(result()).not.toContain("the corrections work");
    expect(result()).toContain("turn on Print the calibration sheet with these corrections and print it again");
  });

  it("clears the readings when the back settings change", async () => {
    await show(<CalibrationReader onToggle={() => {}} settings={settings()} onApply={() => {}} />);
    await type(1, "top", "R 0.5");
    await show(<CalibrationReader onToggle={() => {}} settings={settings({ backOffsetX: 0.5 })} onApply={() => {}} />);
    expect(box(1, "top")!.value).toBe("");
  });

  it("keeps a raw sheet's readings when only the corrections change, since it prints without them", async () => {
    await show(<CalibrationReader onToggle={() => {}} settings={settings({ calibrationCorrected: false })} onApply={() => {}} />);
    await type(1, "top", "R 0.5");
    await show(<CalibrationReader onToggle={() => {}} settings={settings({ calibrationCorrected: false, backOffsetX: 0.5 })} onApply={() => {}} />);
    expect(box(1, "top")!.value).toBe("R 0.5");
  });

  it("explains the switch as its hint", async () => {
    await show(<CalibrationReader onToggle={() => {}} settings={settings()} onApply={() => {}} />);
    const toggle = host.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    const hint = document.getElementById(toggle.getAttribute("aria-describedby") ?? "");
    expect(hint?.textContent).toContain("a working fix reads 0 on every scale");
  });

  it("adds each sheet read to the profile's log, with or without using its numbers", async () => {
    const s = settings({ backRotate: 0.2, backOffsetX: 0.4 });
    const onApply = vi.fn();
    const onRecord = vi.fn<(r: CalibrationRecord) => Promise<unknown>>(async () => ({}));
    const readAll = async () => {
      for (let card = 1; card <= 3; card++) {
        await type(card, "top", "L 0.5");
        await type(card, "left side", "D 0.3");
        await type(card, "right side", "D 0.3");
      }
    };
    await show(<CalibrationReader onToggle={() => {}} settings={s} onApply={onApply} log={{ profile: "Epson", records: [] }} onRecord={onRecord} newId={() => "sheet-1"} />);
    expect(host.textContent).not.toContain("Calibration log (");
    await readAll();
    expect(host.textContent).toContain('the calibration log of "Epson"');
    await press("Use these numbers");
    expect(onApply).toHaveBeenCalledWith({ backRotate: 0.2, backOffsetX: -0.1, backOffsetY: 0.3 });
    const r = onRecord.mock.calls[0]![0];
    expect(r).toMatchObject({ id: "sheet-1", printedWith: { backRotate: 0.2, backOffsetX: 0.4, backOffsetY: 0, corrected: true }, spread: expect.any(Number) });
    expect(r.says.backOffsetX).toBeCloseTo(-0.1, 6);
    expect(r.readings["1-top"]).toBe(-0.5);
    expect(r.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    // Only logged: the settings stay.
    await readAll();
    await press("Only add this sheet to the log");
    expect(onRecord).toHaveBeenCalledTimes(2);
    expect(onApply).toHaveBeenCalledTimes(1);
    expect(box(1, "top")!.value).toBe("");
  });

  it("shows the log, whether the sheets agree, and offers their average", async () => {
    const rec = (id: string, r: number, x: number, y: number): CalibrationRecord => ({
      id,
      date: "2026-12-14",
      printedWith: { backRotate: 0.35, backOffsetX: 0, backOffsetY: -0.9, corrected: true },
      readings: {},
      says: { backRotate: r, backOffsetX: x, backOffsetY: y },
      spread: 0.05,
    });
    const records = [rec("a", 0.36, -0.25, -0.33), rec("b", 0.34, 0.23, -1.36), rec("c", 0.22, 0.16, -1.44), rec("d", 0.4, -0.15, -0.65)];
    const onApply = vi.fn();
    const onSkip = vi.fn<(id: string, skip: boolean) => void>();
    const onRemove = vi.fn<(id: string) => void>();
    await show(<CalibrationReader onToggle={() => {}} settings={settings()} onApply={onApply} log={{ profile: "Epson", records }} onSkip={onSkip} onRemove={onRemove} />);
    expect(host.textContent).toContain("Calibration log (4)");
    expect(host.textContent).toContain("They don't agree");
    expect(host.textContent).toContain("4 sheets average +0.35°, right 0.00, down −0.90");
    await press("Use the average");
    expect(onApply).toHaveBeenLastCalledWith({ backRotate: 0.35, backOffsetX: 0, backOffsetY: -0.9 });
    await act(async () => host.querySelector<HTMLInputElement>('input[aria-label="Use sheet 1 in the average"]')!.click());
    expect(onSkip).toHaveBeenLastCalledWith("a", true);
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Remove sheet 2 from the log"]')!.click());
    expect(onRemove).toHaveBeenLastCalledWith("b");
    expect(host.textContent).not.toContain("Too far apart");
    // Sheets that sat in different places in the feeder: no average fits both.
    await show(<CalibrationReader onToggle={() => {}} settings={settings()} onApply={onApply} log={{ profile: "Epson", records: [rec("e", 0.45, 0.17, -1.93), rec("f", -0.1, 0.19, -0.18)] }} onSkip={onSkip} />);
    expect(host.textContent).toContain("Too far apart");
    expect(host.textContent).toContain("Untick the sheets that aren't how it feeds now");
    expect(host.textContent).not.toContain("They don't agree");
    expect([...host.querySelectorAll("button")].find((b) => b.textContent === "Use the average")!.disabled).toBe(true);
    // While a change to the log saves, the average waits for it.
    await show(<CalibrationReader onToggle={() => {}} settings={settings()} onApply={onApply} log={{ profile: "Epson", records }} logBusy />);
    expect([...host.querySelectorAll("button")].find((b) => b.textContent === "Use the average")!.disabled).toBe(true);
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Use sheet 1 in the average"]')!.disabled).toBe(true);
  });

  it("keeps the readings and the settings when the sheet can't be saved", async () => {
    const onApply = vi.fn();
    const onRecord = vi.fn(async () => {
      throw new Error("offline");
    });
    await show(<CalibrationReader onToggle={() => {}} settings={settings()} onApply={onApply} log={{ profile: "Epson", records: [] }} onRecord={onRecord} />);
    for (let card = 1; card <= 2; card++) {
      await type(card, "top", "R 0.5");
      await type(card, "left side", "D 0.3");
    }
    await press("Use these numbers");
    expect(onRecord).toHaveBeenCalledTimes(1);
    expect(onApply).not.toHaveBeenCalled();
    expect(box(1, "top")!.value).toBe("R 0.5");
    // Tried again, it is the same sheet, so a save the server took but whose answer was lost isn't logged twice.
    await press("Use these numbers");
    const ids = (onRecord.mock.calls as unknown as [CalibrationRecord][]).map(([r]) => r.id);
    expect(ids[1]).toBe(ids[0]);
  });

  it("uses a misread sheet's numbers but keeps it out of the log", async () => {
    const onApply = vi.fn();
    const onRecord = vi.fn(async () => ({}));
    await show(<CalibrationReader onToggle={() => {}} settings={settings()} onApply={onApply} log={{ profile: "Epson", records: [] }} onRecord={onRecord} />);
    for (let card = 1; card <= 2; card++) {
      await type(card, "top", "R 140");
      await type(card, "left side", "D 0.3");
    }
    await press("Use these numbers");
    expect(onRecord).not.toHaveBeenCalled();
    expect(onApply).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain("The last sheet wasn't added to the log");
  });

  it("sends one sheet once when its button is pressed twice", async () => {
    const onRecord = vi.fn<(r: CalibrationRecord) => Promise<unknown>>(() => new Promise(() => {}));
    await show(<CalibrationReader onToggle={() => {}} settings={settings()} onApply={() => {}} log={{ profile: "Epson", records: [] }} onRecord={onRecord} />);
    for (let card = 1; card <= 2; card++) {
      await type(card, "top", "R 0.5");
      await type(card, "left side", "D 0.3");
    }
    const button = [...host.querySelectorAll("button")].find((b) => b.textContent === "Only add this sheet to the log")!;
    await act(async () => {
      button.click();
      button.click();
    });
    const ids = onRecord.mock.calls.map(([r]) => r.id);
    expect(new Set(ids).size).toBe(1);
    // While it saves, its readings can't change under it.
    expect(box(1, "top")!.disabled).toBe(true);
  });

  it("waits for the profile's log before using a sheet", async () => {
    await show(<CalibrationReader onToggle={() => {}} settings={settings()} onApply={() => {}} logPending />);
    for (let card = 1; card <= 2; card++) {
      await type(card, "top", "R 0.5");
      await type(card, "left side", "D 0.3");
    }
    expect([...host.querySelectorAll("button")].find((b) => b.textContent === "Use these numbers")!.disabled).toBe(true);
  });

  it("says where a log would go when the project uses no profile", async () => {
    await show(<CalibrationReader onToggle={() => {}} settings={settings()} onApply={() => {}} log={null} />);
    for (let card = 1; card <= 2; card++) {
      await type(card, "top", "R 0.5");
      await type(card, "left side", "D 0.3");
    }
    expect(host.textContent).toContain("Save these settings as a profile to keep a calibration log.");
    expect([...host.querySelectorAll("button")].some((b) => b.textContent === "Only add this sheet to the log")).toBe(false);
  });

  it("warns when unskipped log sheets mix different paper stocks and records paper on save", async () => {
    const onRecord = vi.fn<(r: CalibrationRecord) => Promise<unknown>>(async () => ({}));
    const records: CalibrationRecord[] = [
      { id: "s1", date: "2026-12-14", paper: "Plain paper", printedWith: { backRotate: 0, backOffsetX: 0, backOffsetY: 0, corrected: false }, readings: {}, says: { backRotate: 0.25, backOffsetX: 0, backOffsetY: -1.1 }, spread: 0.08 },
      { id: "s2", date: "2026-12-15", paper: "Koala DS Matte 250g", printedWith: { backRotate: 0, backOffsetX: 0, backOffsetY: 0, corrected: false }, readings: {}, says: { backRotate: 0.25, backOffsetX: -0.8, backOffsetY: 0.3 }, spread: 0.05 },
    ];
    await show(<CalibrationReader onToggle={() => {}} settings={settings()} onApply={() => {}} log={{ profile: "Epson", paper: "Koala DS Matte 250g", records }} onRecord={onRecord} />);
    expect(host.textContent).toContain("Mixed paper");
    expect(host.textContent).toContain("Plain paper");
    expect(host.textContent).toContain("Koala DS Matte 250g");
    const avgBtn = [...host.querySelectorAll("button")].find((b) => b.textContent === "Use the average")!;
    expect(avgBtn.disabled).toBe(true);
    // Skipping the plain-paper sheet resolves the stock mismatch and re-enables "Use the average".
    await show(
      <CalibrationReader
        onToggle={() => {}}
        settings={settings()}
        onApply={() => {}}
        log={{ profile: "Epson", paper: "Koala DS Matte 250g", records: [{ ...records[0]!, skip: true }, records[1]!] }}
        onRecord={onRecord}
      />,
    );
    expect(host.textContent).not.toContain("Mixed paper");
    expect([...host.querySelectorAll("button")].find((b) => b.textContent === "Use the average")!.disabled).toBe(false);
    for (let card = 1; card <= 2; card++) {
      await type(card, "top", "R 0.5");
      await type(card, "left side", "D 0.3");
    }
    const saveBtn = [...host.querySelectorAll("button")].find((b) => b.textContent === "Only add this sheet to the log")!;
    await act(async () => saveBtn.click());
    expect(onRecord).toHaveBeenCalledTimes(1);
    expect(onRecord.mock.calls[0]![0]!.paper).toBe("Koala DS Matte 250g");
  });

  it("averages only the sheets fed as the settings feed, and says when none were", async () => {
    const sheet = (id: string, y: number, fed?: CalibrationRecord["fed"]): CalibrationRecord => ({
      id,
      date: "2026-12-22",
      ...(fed ? { fed } : {}),
      printedWith: { backRotate: 0, backOffsetX: 0, backOffsetY: 0, corrected: true },
      readings: {},
      says: { backRotate: 0, backOffsetX: 0, backOffsetY: y },
      spread: 0.05,
    });
    const records = [sheet("old", -1), sheet("same", 0.4, { flip: "hand-same", landscape: false }), sheet("wide", 3, { flip: "hand-same", landscape: true })];
    const uses = () => [...host.querySelectorAll<HTMLInputElement>('input[aria-label$="in the average"]')].map((b) => [b.checked, b.disabled]);
    const onApply = vi.fn();
    await show(<CalibrationReader onToggle={() => {}} settings={settings({ flip: "hand-same", backOffsetY: -0.9 })} onApply={onApply} log={{ profile: "Epson", records }} />);
    expect(uses()).toEqual([[false, true], [true, false], [false, true]]);
    expect(result()).toContain("One sheet says")
    expect(result()).toContain("down +0.40");
    expect(host.textContent).toContain("Not recorded");
    expect(host.textContent).not.toContain("Every logged sheet was fed another way");

    await show(<CalibrationReader onToggle={() => {}} settings={settings({ flip: "hand-same", backOffsetY: -0.9 })} onApply={onApply} log={{ profile: "Epson", records: [records[0]!] }} />);
    expect(host.textContent).toContain("Every logged sheet was fed another way");
    expect(host.textContent).toContain("No sheet fed this way yet.");
    await press("Set the corrections to 0");
    expect(onApply).toHaveBeenCalledWith({ backRotate: 0, backOffsetX: 0, backOffsetY: 0 });
  });

  it("clears the readings when the way the sheet is turned changes", async () => {
    await show(<CalibrationReader onToggle={() => {}} settings={settings()} onApply={() => {}} />);
    await type(1, "top", "R 0.5");
    await show(<CalibrationReader onToggle={() => {}} settings={settings({ flip: "hand-same" })} onApply={() => {}} />);
    expect(box(1, "top")!.value).toBe("");
  });
});
