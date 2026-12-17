// @vitest-environment jsdom
// Proxy scanning UX: one-tap entry from More -> Scan proxies, top-bar Proxies pill beside Set lock,
// and opening Scan settings from the pill (Bryan, 14 Dec 2026).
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
const { ScannerView } = await import("./ScannerView");

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  const track = { stop: () => undefined, getSettings: () => ({ deviceId: "x", width: 2160, height: 3840 }), getCapabilities: () => ({}), applyConstraints: async () => undefined, label: "fake" };
  const stream = { getTracks: () => [track], getVideoTracks: () => [track] } as unknown as MediaStream;
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: async () => stream, enumerateDevices: async () => [] } });
  localStorage.clear();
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

describe("ScannerView proxy controls", () => {
  it("offers More -> Scan proxies, shows the Proxies pill beside Set lock when active, and opens Scan settings from it", async () => {
    const onProxyFinish = vi.fn();
    act(() =>
      root.render(
        <ScanOverlay label="Scan cards" onClose={() => undefined}>
          <ScannerView onAccept={async () => true} finish="nonfoil" onProxyFinish={onProxyFinish} onClose={() => undefined} />
        </ScanOverlay>,
      ),
    );

    const moreBtn = await until(() => [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "More"), "More menu button");
    expect(host.querySelector(".scan-proxy-pill")).toBeNull();
    act(() => moreBtn.click());
    const scanProxiesBtn = await until(() => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Scan proxies"), "Scan proxies action");
    act(() => scanProxiesBtn.click());
    expect(onProxyFinish).toHaveBeenCalledTimes(1);

    // Re-render in proxy finish with Set lock active too: both pills share .scan-modes cleanly.
    localStorage.setItem(LOCK_KEY, JSON.stringify(["trk"]));
    act(() =>
      root.render(
        <ScanOverlay label="Scan cards" onClose={() => undefined}>
          <ScannerView key="with-lock" onAccept={async () => true} finish="proxy" onProxyFinish={onProxyFinish} onClose={() => undefined} />
        </ScanOverlay>,
      ),
    );

    const proxyPill = await until(() => host.querySelector<HTMLButtonElement>(".scan-proxy-pill"), "Proxies pill");
    const lockPill = await until(() => host.querySelector<HTMLButtonElement>(".scan-lock"), "Set lock pill");
    expect(proxyPill.textContent).toBe("Proxies");
    expect(proxyPill.closest(".scan-modes")).toBe(lockPill.closest(".scan-modes"));

    // Clicking the Proxies pill opens Scan settings.
    act(() => proxyPill.click());
    const settingsDialog = await until(() => document.querySelector<HTMLElement>("[role='dialog']"), "Scan settings dialog");
    expect(settingsDialog.textContent).toContain("Scan settings");
  });

  it("exposes Scan proxies and the Proxies pill in identityOnly mode (Check/Scan this deck)", async () => {
    const onProxyFinish = vi.fn();
    act(() =>
      root.render(
        <ScanOverlay label="Check deck" onClose={() => undefined}>
          <ScannerView identityOnly finish="proxy" onProxyFinish={onProxyFinish} onAccept={async () => true} onClose={() => undefined} />
        </ScanOverlay>,
      ),
    );
    const proxyPill = await until(() => host.querySelector<HTMLButtonElement>(".scan-proxy-pill"), "identityOnly Proxies pill");
    expect(proxyPill.textContent).toBe("Proxies");
  });
});
