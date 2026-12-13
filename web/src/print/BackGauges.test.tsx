// @vitest-environment jsdom
import { backGauges, cleanSettings, DEFAULT_SETTINGS, grid, paginate, type PrintProject, type PrintSettings } from "@yama/core/print";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BackGauges, parseReading } from "./BackGauges";
import { SheetPreview } from "./SheetPreview";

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
const box = (letter: string) => host.querySelector<HTMLInputElement>(`input[aria-label^="${letter} "]`);
const type = async (letter: string, value: string) =>
  act(async () => {
    const input = box(letter)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
const press = async (words: string) =>
  act(async () => {
    [...host.querySelectorAll("button")].find((b) => b.textContent === words)!.click();
  });

describe("reading the back skew gauges", () => {
  it("asks for readings only once the gauges are on", async () => {
    const onToggle = vi.fn();
    await show(<BackGauges settings={settings()} onToggle={onToggle} onApply={() => {}} />);
    expect(box("A")).toBeNull();
    await act(async () => host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    expect(onToggle).toHaveBeenCalledWith(true);
  });

  it("works out the numbers from the readings and changes nothing until asked", async () => {
    const s = settings({ backGauges: true, backRotate: 0.2 });
    const onApply = vi.fn();
    await show(<BackGauges settings={s} onToggle={() => {}} onApply={onApply} />);
    // A and B are the top edge of the back's top left card, left end then right end.
    const [a, b] = backGauges(s);
    expect([a!.edge, b!.edge, b!.at.x > a!.at.x]).toEqual(["top", "top", true]);
    expect(host.textContent).toContain(`Slot ${a!.slot + 1}`);
    expect(host.textContent).toContain("top, left end");
    await type("A", "0.5");
    expect(host.querySelector(".pp-gauge-result")).toBeNull();
    expect(host.textContent).toContain("at least two");
    // Cut 0.5 mm further out at the right end: the back's top edge runs down to the right, turned clockwise.
    await type("B", "1");
    const status = host.querySelector(".pp-gauge-result")!.textContent ?? "";
    expect(status).toMatch(/turned 0\.65° clockwise/);
    expect(status).toContain("Turn the backs 0.2° → -0.45°");
    expect(status).toContain("Read more gauges to check for a misread.");
    expect(onApply).not.toHaveBeenCalled();
    await press("Use these numbers");
    expect(onApply).toHaveBeenCalledTimes(1);
    const next = onApply.mock.calls[0]![0] as Partial<PrintSettings>;
    expect(next.backRotate).toBeCloseTo(-0.45, 6);
    expect(next.backOffsetX).toBe(0);
    // Applied: the boxes are cleared for the next sheet.
    expect(box("A")!.value).toBe("");
  });

  it("takes a typed minus sign and says when a box isn't a number", async () => {
    expect([parseReading("−0.5"), parseReading(" -1,25 "), parseReading("0.5 mm"), parseReading(""), parseReading("x")]).toEqual([-0.5, -1.25, 0.5, null, null]);
    await show(<BackGauges settings={settings({ backGauges: true })} onToggle={() => {}} onApply={() => {}} />);
    await type("A", "−0.5");
    await type("B", "−0.5");
    expect(host.querySelector(".pp-gauge-result")!.textContent).toContain("turned 0.00°");
    await type("C", "one");
    expect(host.textContent).toContain("Not a number: C.");
  });

  it("names each gauge's end by where it sits, even when its partner is left off", async () => {
    // Silhouette marks on Letter: some side gauges near the marks are left off.
    const s = settings({ backGauges: true, flip: "long", registration: "silhouette" });
    const gauges = backGauges(s);
    const lone = gauges.find((x) => x.out.x && gauges.filter((o) => o.slot === x.slot && o.edge === x.edge).length === 1)!;
    expect(lone).toBeDefined();
    await show(<BackGauges settings={s} onToggle={() => {}} onApply={() => {}} />);
    const end = lone.at.y > lone.centre.y ? "lower end" : "upper end";
    expect(box(lone.letter)!.getAttribute("aria-label")).toContain(end);
  });

  it("forgets the readings when the back settings change by hand, and says which reading nothing checks", async () => {
    const s = settings({ backGauges: true });
    const gauges = backGauges(s);
    const [a, b] = gauges;
    const side = gauges.find((x) => x.slot === a!.slot && x.out.x)!;
    await show(<BackGauges settings={s} onToggle={() => {}} onApply={() => {}} />);
    await type(a!.letter, "0.5");
    await type(b!.letter, "1");
    await type(side.letter, "0.5");
    expect(host.querySelector(".pp-gauge-result")!.textContent).toContain(`Nothing checks ${side.letter}`);
    await show(<BackGauges settings={{ ...s, backRotate: -0.45 }} onToggle={() => {}} onApply={() => {}} />);
    expect(box(a!.letter)!.value).toBe("");
    expect(host.querySelector(".pp-gauge-result")).toBeNull();
    // Nor are readings carried to a layout the sheet wasn't printed with, letters alike.
    await show(<BackGauges settings={s} onToggle={() => {}} onApply={() => {}} />);
    await type(a!.letter, "0.5");
    await type(b!.letter, "1");
    expect(host.querySelector(".pp-gauge-result")).not.toBeNull();
    const narrower = cleanSettings({ ...s, card: "custom", cardW: 55 });
    expect(backGauges(narrower).map((x) => x.letter + x.slot + x.edge)).toEqual(gauges.map((x) => x.letter + x.slot + x.edge));
    await show(<BackGauges settings={narrower} onToggle={() => {}} onApply={() => {}} />);
    expect(box(a!.letter)!.value).toBe("");
  });

  it("warns when the fronts give the cut nothing to follow", async () => {
    await show(<BackGauges settings={settings({ backGauges: true, guides: "none", marginMarks: false })} onToggle={() => {}} onApply={() => {}} />);
    expect(host.textContent).toContain("The fronts have nothing to cut along");
  });

  it("draws the gauges on the back preview, as the PDF prints them", async () => {
    const s = settings({ backGauges: true });
    const p: PrintProject = { v: 1, name: "Gauges", cards: [{ id: "c", name: "Sol Ring", count: 9, front: null }], back: { src: "yama", id: "magic-back" }, settings: s };
    const placed = paginate(p.cards, s, grid(s))[0]!;
    await show(<SheetPreview project={p} placed={placed} side="back" label="Backs" made="2026-12-13" />);
    const letters = [...host.querySelectorAll(".pp-gauge text")].map((t) => t.textContent).filter((t) => /^[A-Z]+$/.test(t ?? ""));
    expect(letters).toEqual(backGauges(s).map((x) => x.letter));
    await show(<SheetPreview project={p} placed={placed} side="front" label="Fronts" made="2026-12-13" />);
    expect(host.querySelectorAll(".pp-gauge").length).toBe(0);
  });
});
