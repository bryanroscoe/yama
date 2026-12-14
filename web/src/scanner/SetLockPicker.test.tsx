// @vitest-environment jsdom
// Closing the set-lock picker (Back / Escape, Close, scrim, or "Any set") leaves the scanner running
// and never bubbles out to ScanOverlay / native Back's exitApp (Bryan, 14 Dec 2026).
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BundleInfo } from "./artClient";
import { LOCK_KEY } from "./setlock";

const V = "gallery-20261106T183001884398Z";
const bundle = (): BundleInfo => ({
  version: V,
  ready: true,
  error: null,
  files: { detector: "d", embed: `/scan-bundle/${V}/embed.onnx`, search: "s", arts: "a" },
  bytes: { detector: 1, embed: 1, search: 1, arts: 1 },
  constants: { scene: 640 },
  models: {
    art: { default: "bundle", options: [{ id: "bundle", label: "ManaVault's art model", note: "", file: `/scan-bundle/${V}/embed.onnx`, bytes: 1 }] },
    look: { default: "off", options: [{ id: "off", label: "Off", note: "" }] },
    text: { default: "auto", options: [{ id: "auto", label: "Automatic", note: "" }] },
    lock: { default: "lead", options: [{ id: "lead", label: "Art that leads", note: "" }] },
  },
});

vi.mock("../api", async (original) => ({
  ...(await original<typeof import("../api")>()),
  api: (path: string) => {
    if (path.startsWith("/api/scan/bundle")) return Promise.resolve(bundle());
    if (path === "/api/scan/sets") return Promise.resolve([{ code: "trk", name: "Star Trek", released_at: "2026-10-01", cards: 250 }]);
    if (path.startsWith("/api/scan/set?code=trk")) return Promise.resolve({ code: "trk", name: "Star Trek", printings: [] });
    if (path.startsWith("/api/scan/diagnostics")) return Promise.resolve({ count: 0, bytes: 0, keep: 200 });
    return Promise.reject(new Error(`offline: ${path}`));
  },
}));

vi.mock("./artClient", async (original) => ({
  ...(await original<typeof import("./artClient")>()),
  loadArtRecognizer: async () => ({
    embed: `${V}/embed.onnx`,
    art: "bundle",
    useArt: async () => undefined,
    detector: "bundle-detector",
    useDetector: async () => undefined,
    look: "off",
    useLook: async () => undefined,
    lookAt: async () => ({ model: "none", frames: 0, queryMs: 0, scored: 0, cached: 0, fetchMs: 0, decodeMs: 0, embedMs: 0, ms: 0 }),
    identify: async () => ({ quad: null, upright: 1, matches: [], timings: { detectMs: 1, embedMs: 1, totalMs: 2 } }),
    locate: async () => ({ quad: null, sharp: 0, ms: 1 }),
    matchAt: async () => ({ quad: null, upright: 1, matches: [], timings: { detectMs: 1, embedMs: 1, totalMs: 2 } }),
    reset: () => undefined,
    setPool: async () => -1,
    dispose: () => undefined,
  }),
}));
vi.mock("./serverCatalog", () => ({ createServerCatalog: async () => ({ hasSet: () => false, lookup: async () => null, names: () => [] }) }));
vi.mock("./ocrEngine", async (original) => ({
  ...(await original<typeof import("./ocrEngine")>()),
  createScannerOcr: async () => ({ engine: "tesseract", read: async () => ({ text: "", confidence: 0 }), terminate: async () => undefined }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollIntoView ??= () => undefined;
vi.stubGlobal("Worker", class {});
HTMLCanvasElement.prototype.getContext = (() => ({
  drawImage: () => undefined,
  getImageData: (_x: number, _y: number, w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
  putImageData: () => undefined,
})) as unknown as typeof HTMLCanvasElement.prototype.getContext;
Object.defineProperty(HTMLVideoElement.prototype, "videoWidth", { configurable: true, get: () => 2160 });
Object.defineProperty(HTMLVideoElement.prototype, "videoHeight", { configurable: true, get: () => 3840 });
Object.defineProperty(HTMLVideoElement.prototype, "readyState", { configurable: true, get: () => 4 });
Object.defineProperty(HTMLVideoElement.prototype, "srcObject", { configurable: true, writable: true, value: null });
HTMLVideoElement.prototype.play = async () => undefined;
Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });

const { ScanOverlay } = await import("../components/ui");
const { escapeTopLayer, openLayers } = await import("../components/Dialog");
const { ScannerView } = await import("./ScannerView");

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  const track = { stop: () => undefined, getSettings: () => ({ deviceId: "x", width: 2160, height: 3840 }), getCapabilities: () => ({}), applyConstraints: async () => undefined, label: "fake" };
  const stream = { getTracks: () => [track], getVideoTracks: () => [track] } as unknown as MediaStream;
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: async () => stream, enumerateDevices: async () => [] } });
  localStorage.clear();
  localStorage.setItem(LOCK_KEY, JSON.stringify(["trk"]));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  localStorage.clear();
  Reflect.deleteProperty(navigator, "mediaDevices");
});

const wait = (ms: number) => act(() => new Promise((r) => setTimeout(r, ms)));
async function until<T>(get: () => T | null | undefined, what: string, tries = 100): Promise<T> {
  for (let i = 0; i < tries; i += 1) {
    const v = get();
    if (v) return v;
    await wait(20);
  }
  throw new Error(`never saw ${what}`);
}
const lockSheet = () => document.querySelector<HTMLElement>(".scan-lock-sheet");
const flush = () => act(async () => void (await Promise.resolve()));

describe("SetLockPicker modal layer inside ScanOverlay", () => {
  it("opens as a Dialog and closes on Back/Close/scrim/'Any set' without closing the scanner", async () => {
    const onClose = vi.fn();
    act(() =>
      root.render(
        <ScanOverlay label="Scan cards" onClose={onClose}>
          <ScannerView onAccept={async () => true} onClose={onClose} />
        </ScanOverlay>,
      ),
    );

    const pill = await until(() => document.querySelector<HTMLButtonElement>(".scan-lock"), "the set lock pill");
    expect(openLayers()).toBe(1);

    // 1. Open SetLockPicker and close via Android Back (escapeTopLayer).
    act(() => pill.click());
    const sheet = await until(() => lockSheet(), "the set-lock dialog");
    await flush();
    expect(sheet.getAttribute("role")).toBe("dialog");
    expect(sheet.textContent).toContain("Scan only these sets");
    expect(openLayers()).toBe(2);

    let handled = false;
    act(() => {
      handled = escapeTopLayer();
    });
    expect(handled).toBe(true);
    expect(lockSheet()).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(openLayers()).toBe(1);

    // 2. Reopen and close via the Dialog's Close button.
    act(() => document.querySelector<HTMLButtonElement>(".scan-lock")!.click());
    await until(() => lockSheet(), "the set-lock dialog again");
    await flush();
    const closeBtn = [...lockSheet()!.querySelectorAll("button")].find((b) => b.textContent === "Close")!;
    act(() => closeBtn.click());
    expect(lockSheet()).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // 3. Reopen and close via tapping the backdrop scrim.
    act(() => document.querySelector<HTMLButtonElement>(".scan-lock")!.click());
    await until(() => lockSheet(), "the set-lock dialog for scrim");
    await flush();
    act(() => document.querySelector<HTMLElement>(".scrim")!.click());
    expect(lockSheet()).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // 4. Reopen and click "Any set" — clears the lock AND closes the picker without closing the scanner.
    act(() => document.querySelector<HTMLButtonElement>(".scan-lock")!.click());
    await until(() => lockSheet(), "the set-lock dialog for Any set");
    await flush();
    const anySetBtn = [...lockSheet()!.querySelectorAll("button")].find((b) => b.textContent === "Any set")!;
    act(() => anySetBtn.click());
    expect(lockSheet()).toBeNull();
    expect(localStorage.getItem(LOCK_KEY)).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // 5. With only the scanner open, Android Back closes the scanner itself instead of escaping to exitApp.
    act(() => {
      handled = escapeTopLayer();
    });
    expect(handled).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
