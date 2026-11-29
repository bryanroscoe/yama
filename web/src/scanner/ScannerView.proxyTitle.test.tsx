// @vitest-environment jsdom
// A proxy's old card named by its art and a fairly clear title together (docs/scanner.md, "Proxies:
// what the card shows", 28 Nov 2026): Bryan's proxy Savannah led its retro-framed lookalike by 0.03
// and its title read "Sava)ah"; it waited 16 s for a typed name. The camera, the recognizer and the
// text reader are faked as in ScannerView.shape.test.tsx.
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Printing } from "../api";
import type { ArtRecognizer, BundleInfo } from "./artClient";
import type { Quad, ScanCandidate } from "./types";

const V = "gallery-20261106T183001884398Z";
const printing = (id: string, set: string, number: string): Printing => ({
  scryfall_id: id, oracle_id: "o", name: "Savannah", set_code: set, set_name: `Set ${set.toUpperCase()}`, collector_number: number, lang: "en",
  rarity: "common", finishes: ["nonfoil"], released_at: "2024-01-01", image_normal: null, image_small: null, back_image_normal: null, artist: null,
  price_date: "2026-11-20", usd: 1, usd_foil: null, usd_etched: null, eur: null, eur_foil: null,
});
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

/** The title the text reader reads, how many title reads so far, and a new artwork each test. */
const cam = vi.hoisted(() => ({ printings: 1, ill: 0, title: "", reads: 0 }));

vi.mock("../api", async (original) => ({
  ...(await original<typeof import("../api")>()),
  api: (path: string) => {
    if (path.startsWith("/api/scan/bundle")) return Promise.resolve(bundle());
    if (path.startsWith("/api/scan/printings")) return Promise.resolve({ same_art: true, printings: [printing("p1", "eoc", "101"), printing("p2", "woc", "145"), printing("p3", "c19", "236")].slice(0, cam.printings) });
    if (path.startsWith("/api/scan/diagnostics")) return Promise.resolve({ count: 0, bytes: 0, keep: 200 });
    return Promise.reject(new Error(`offline: ${path}`));
  },
}));

// A card near enough for its collector line to be read (closer.ts: over 1,563 px tall in a 4K
// picture), not so near it's cut off: 2,180 px of 3,840, given in the recognizer's 640 × 1138 frame.
const QUAD: Quad = [[89, 267], [551, 267], [551, 913], [89, 913]];
vi.mock("./artClient", async (original) => ({
  ...(await original<typeof import("./artClient")>()),
  loadArtRecognizer: async () => {
    // Its artwork is new in each test: printings.ts keeps an artwork's printings for the session.
    const savannah = () => ({ index: 4, id: "p1", name: "Savannah", set: "eoc", number: "101", illustrationId: `ill-savannah-${cam.ill}`, layout: "normal", printings: 1 });
    const graveyard = { index: 9, id: "q1", name: "Elephant Graveyard", set: "arn", number: "74", illustrationId: "ill-graveyard", layout: "normal", printings: 1 };
    const r: ArtRecognizer = {
      embed: `${V}/embed.onnx`,
      art: "bundle",
      useArt: async () => undefined,
      detector: "bundle-detector",
      useDetector: async () => undefined,
      look: "off",
      useLook: async () => undefined,
      lookAt: async () => ({ model: "none", frames: 0, queryMs: 0, scored: 0, cached: 0, fetchMs: 0, decodeMs: 0, embedMs: 0, ms: 0 }),
      identify: async (_image, onSeen) => {
        onSeen?.(QUAD);
        return { quad: QUAD, upright: 1, matches: [{ ...savannah(), score: 0.7 }, { ...graveyard, score: 0.67 }], timings: { detectMs: 1, embedMs: 1, totalMs: 2 } };
      },
      locate: async () => {
        throw new Error("no gate here");
      },
      matchAt: async () => {
        throw new Error("no app finder here");
      },
      reset: () => undefined,
      setPool: async () => -1,
      dispose: () => undefined,
    };
    return r;
  },
}));
vi.mock("./serverCatalog", () => ({ createServerCatalog: async () => ({ hasSet: () => false, lookup: async () => null, names: () => ["Savannah", "Elephant Graveyard", "Arcane Signet", "Stridehangar Automaton"] }) }));
vi.mock("./ocrEngine", async (original) => ({
  ...(await original<typeof import("./ocrEngine")>()),
  // A title read gives `cam.title` (the card's name, read off it); nothing else reads.
  createScannerOcr: async () => ({ engine: "tesseract", read: async (_img: unknown, o: { mode: string }) => {
    if (o.mode === "line") cam.reads += 1;
    return o.mode === "line" && cam.title ? { text: cam.title, confidence: 95 } : { text: "", confidence: 0 };
  }, terminate: async () => undefined }),
}));
vi.mock("./sounds", async (original) => ({ ...(await original<typeof import("./sounds")>()), playScanSound: () => undefined, playPriceSound: () => undefined }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollIntoView ??= () => undefined;
vi.stubGlobal("Worker", class {});
vi.stubGlobal(
  "ImageData",
  class {
    constructor(
      readonly data: Uint8ClampedArray,
      readonly width: number,
      readonly height: number,
    ) {}
  },
);
HTMLCanvasElement.prototype.getContext = function () {
  return {
    drawImage: () => undefined,
    getImageData: (_x: number, _y: number, w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
    putImageData: () => undefined,
  } as unknown as CanvasRenderingContext2D;
} as unknown as typeof HTMLCanvasElement.prototype.getContext;
// A camera always delivering an upright 2160 × 3840 picture, as a phone's does.
Object.defineProperty(HTMLVideoElement.prototype, "videoWidth", { configurable: true, get: () => 2160 });
Object.defineProperty(HTMLVideoElement.prototype, "videoHeight", { configurable: true, get: () => 3840 });
Object.defineProperty(HTMLVideoElement.prototype, "readyState", { configurable: true, get: () => 4 });
Object.defineProperty(HTMLVideoElement.prototype, "srcObject", { configurable: true, writable: true, value: null });
HTMLVideoElement.prototype.play = async () => undefined;
Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });

const { ScannerView } = await import("./ScannerView");

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  const track = { stop: () => undefined, getSettings: () => ({ deviceId: "x", width: 2160, height: 3840 }), getCapabilities: () => ({}), applyConstraints: async () => undefined, label: "fake" };
  const stream = { getTracks: () => [track], getVideoTracks: () => [track] } as unknown as MediaStream;
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: async () => stream, enumerateDevices: async () => [] } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  Object.assign(cam, { printings: 1, ill: cam.ill + 1, title: "", reads: 0 });
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  localStorage.clear();
  Reflect.deleteProperty(navigator, "mediaDevices");
});

const wait = (ms: number) => act(() => new Promise((r) => setTimeout(r, ms)));
async function until<T>(get: () => T | null | undefined, what: string, tries = 150): Promise<T> {
  for (let i = 0; i < tries; i += 1) {
    const v = get();
    if (v) return v;
    await wait(20);
  }
  throw new Error(`never saw ${what} (the chip said "${chip()}")`);
}
const chip = () => document.querySelector(".scan-chip")?.textContent ?? "";

function Host({ accepted, finish }: { accepted: ScanCandidate[]; finish: "nonfoil" | "proxy" }) {
  const [cards, setCards] = useState<ScanCandidate[]>([]);
  return (
    <ScannerView
      autoAdd
      finish={finish}
      closeups={false}
      onUndo={async () => undefined}
      onAccept={async (c) => {
        accepted.push(c);
        setCards((a) => [c, ...a]);
        return true;
      }}
      recentCards={cards.map((c, i) => ({ key: `k${cards.length - i}`, name: c.name, set: c.set, number: c.number, finish: "nonfoil", copies: 1, prices: c.prices, image: null, oracleId: c.oracle_id }))}
    />
  );
}

describe("a proxy's old card, by its art and a fairly clear title", { timeout: 20_000 }, () => {
  it("is named on the first title read that agrees with the art, as a proxy", async () => {
    cam.title = "Sava)ah";
    const accepted: ScanCandidate[] = [];
    act(() => root.render(<Host accepted={accepted} finish="proxy" />));
    await until(() => (accepted.length === 1 ? true : null), "the proxy named");
    expect(accepted[0]!.name).toBe("Savannah");
    // One frame's title reads (two cuts of the title).
    expect(cam.reads).toBeLessThanOrEqual(2);
  });

  // Gemini review, 29 Nov 2026: Fast printing trades the printing's exactness, never the card's.
  it("isn't, as a real card with Fast printing either", async () => {
    localStorage.setItem("yama.scan.fastPrinting", "1");
    cam.title = "Sava)ah";
    const accepted: ScanCandidate[] = [];
    act(() => root.render(<Host accepted={accepted} finish="nonfoil" />));
    await until(() => (cam.reads >= 4 ? true : null), "a second frame's title reads");
    expect(accepted).toHaveLength(0);
  });

  it("isn't, as a real card: in the collection a fair title alone never names it", async () => {
    cam.title = "Sava)ah";
    const accepted: ScanCandidate[] = [];
    act(() => root.render(<Host accepted={accepted} finish="nonfoil" />));
    await until(() => (cam.reads >= 4 ? true : null), "a second frame's title reads");
    expect(accepted).toHaveLength(0);
  });
});
