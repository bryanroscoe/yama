// @vitest-environment jsdom
import { DEFAULT_SETTINGS, scmSettings, type FrontScanResult } from "@yama/core/print";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FrontScanPanel } from "./FrontScanPanel";
import { runFrontScanAnalysis, saveFrontBaseline } from "./frontScanBrowser";

vi.mock("./frontScanBrowser", async (real) => ({
  ...(await real<typeof import("./frontScanBrowser")>()),
  loadFrontScanFile: vi.fn(async () => ({ fileName: "front.png", previewCanvas: document.createElement("canvas") })),
  runFrontScanAnalysis: vi.fn(),
  drawScanOverlay: vi.fn(),
}));

const s = scmSettings({ ...DEFAULT_SETTINGS, flip: "hand" });
const next = { backRotate: 0.5, backOffsetX: 1, backOffsetY: -1 };
const zero = { turn: 0, x: 0, y: 0 };
const store = new Map<string, string>();
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  store.clear();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  });
  // A scan a millimetre longer than the paper: it reads for sure only from a known corner.
  vi.mocked(runFrontScanAnalysis).mockImplementation(
    (_, __, opts): FrontScanResult => ({
      rot90: 90,
      dpi: 200,
      dpiSource: "manual",
      paperRectPx: { x: 0, y: 0, w: 1, h: 1 },
      oversizedScan: false,
      looseOrigin: true,
      originUncertain: !opts?.corner,
      marks: [],
      frontPose: zero,
      delta: zero,
      usedBaseline: !!opts?.baseline,
      spread: 0,
      scale: 1,
      backDelta: next,
      next,
      clamped: false,
    }),
  );
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const drop = () =>
  act(async () => {
    const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, "files", { configurable: true, value: [new File(["x"], "front.png")] });
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
const choose = (corner: string) =>
  act(async () => {
    const select = host.querySelector("select")!;
    select.value = corner;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });

describe("a front scan that isn't quite the paper's size", () => {
  it("changes nothing until its corner is chosen, then remembers it", async () => {
    const onChange = vi.fn();
    await act(async () => root.render(<FrontScanPanel settings={s} profileId={null} override={null} onChange={onChange} selectedSheets={1} />));
    await drop();
    expect(onChange.mock.lastCall).toEqual([null]);
    expect(host.textContent).toContain("Choose the corner the sheet was pushed into");
    await choose("tl");
    expect(onChange.mock.lastCall).toEqual([next]);
    expect(store.get("yama:print:scan-corner:v1")).toBe("tl");
  });

  it("isn't compared with a baseline measured from another corner", async () => {
    saveFrontBaseline(s, null, { ...zero, date: "2026-12-20", dpi: 200 });
    store.set("yama:print:scan-corner:v1", "tl");
    const onChange = vi.fn();
    await act(async () => root.render(<FrontScanPanel settings={s} profileId={null} override={null} onChange={onChange} selectedSheets={1} />));
    await drop();
    expect(onChange.mock.lastCall).toEqual([null]);
    expect(host.textContent).toContain("saved with no corner chosen");
  });

  it("is read again when the profile's baseline arrives after it", async () => {
    saveFrontBaseline(s, "late", { ...zero, date: "2026-12-20", dpi: 200 });
    store.set("yama:print:scan-corner:v1", "tl");
    const onChange = vi.fn();
    const show = (profileId: string | null) => act(async () => root.render(<FrontScanPanel settings={s} profileId={profileId} override={null} onChange={onChange} selectedSheets={1} />));
    await show(null);
    await drop();
    expect(onChange.mock.lastCall).toEqual([next]);
    await show("late");
    expect(onChange.mock.lastCall).toEqual([null]);
  });
});
