// @vitest-environment jsdom
// The collector line is read where the card is in the picture being read (Bryan, 24 Dec 2026: "it
// looks for the printing in a wrong spot a lot instead of the bottom left of the card it is looking
// at the middle of the card"): the card finder places the card on one frame, its text is cut from
// a later one, so its corners are found again there (refind.ts); and a card whose title was read at
// its other end is read that way up. The camera and the recognizer are faked as in
// ScannerView.sharp.test.tsx.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Printing } from "../api";
import type { ArtRecognizer, BundleInfo } from "./artClient";
import { halfTurn } from "./image";
import type { Quad, RgbaImage, ScanCandidate } from "./types";

const V = "gallery-20261106T183001884398Z";
const printing = (id: string, set: string, number: string): Printing => ({
  scryfall_id: id, oracle_id: "o", name: "Arcane Signet", set_code: set, set_name: `Set ${set.toUpperCase()}`, collector_number: number, lang: "en",
  rarity: "common", finishes: ["nonfoil"], released_at: "2024-01-01", image_normal: `https://cards.scryfall.io/normal/front/${id}.jpg`, image_small: null, back_image_normal: null, artist: null,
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
    look: {
      default: "off",
      options: [
        { id: "off", label: "Off", note: "" },
        { id: "look-v1-sure", label: "Yama's look model v1, settles when sure", note: "", file: `/scan-bundle/${V}/look-1.onnx`, bytes: 9, settles: true },
      ],
    },
    text: { default: "auto", options: [{ id: "auto", label: "Automatic", note: "" }] },
    lock: { default: "lead", options: [{ id: "lead", label: "Art that leads", note: "" }] },
  },
});

/** What lies in view, and how far it moved (in the finder's copy of the cut) since the frame it was placed on. */
const cam = vi.hoisted(() => ({ card: "signet" as "signet" | "titled", ill: 0, moved: null as [number, number] | null, looked: [] as { side: number; was: Quad }[] }));
/** Where each collector line was read: the corners handed over, in their cut. */
const lines = vi.hoisted(() => ({ read: [] as { quad: Quad; side: number }[], upsideDown: false }));
vi.mock("./quality", async (original) => ({ ...(await original<typeof import("./quality")>()), worthReading: () => true }));
vi.mock("./pipeline", async (original) => {
  const real = await original<typeof import("./pipeline")>();
  return {
    ...real,
    readCollectorLines: (...a: Parameters<typeof real.readCollectorLines>) => {
      lines.read.push({ quad: a[1], side: Math.max(a[0].width, a[0].height) });
      return real.readCollectorLines(...a);
    },
    // The title of a card the finder took upside down is read at its other end (legalLine.test.ts).
    readTitles: async (_image: RgbaImage, _quad: Quad, _ocr: unknown, opts?: { flipped?: () => void }) => {
      if (lines.upsideDown) opts?.flipped?.();
      return ["Arcane Signet"];
    },
  };
});

vi.mock("../api", async (original) => ({
  ...(await original<typeof import("../api")>()),
  api: (path: string) => {
    if (path.startsWith("/api/scan/bundle")) return Promise.resolve(bundle());
    if (path.startsWith("/api/scan/printings")) return Promise.resolve({ same_art: true, printings: [printing("p1", "eoc", "101"), printing("p2", "woc", "145"), printing("p3", "c19", "236")] });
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
    const signet = () => ({ index: 4, id: "p1", name: "Arcane Signet", set: "eoc", number: "101", illustrationId: `ill-signet-${cam.ill}`, layout: "normal", printings: 3 });
    const other = { index: 9, id: "q1", name: "Stridehangar Automaton", set: "drc", number: "19", illustrationId: "ill-other", layout: "normal", printings: 2 };
    const r: ArtRecognizer = {
      embed: `${V}/embed.onnx`,
      art: "bundle",
      useArt: async () => undefined,
      detector: "bundle-detector",
      useDetector: async () => undefined,
      look: "off",
      useLook: async () => undefined,
      keepLook: async () => [],
      lookAt: async (_index, candidates) => ({ model: "off", frames: 0, queryMs: 0, scored: candidates.length, cached: 0, fetchMs: 0, decodeMs: 0, embedMs: 0, ms: 0 }),
      refind: async (image, was) => {
        cam.looked.push({ side: Math.max(image.width, image.height), was });
        return cam.moved && (was.map(([x, y]) => [x + cam.moved![0], y + cam.moved![1]]) as Quad);
      },
      identify: async (_image, onSeen) => {
        const quad = QUAD;
        onSeen?.(quad);
        const matches = cam.card === "signet" ? [{ ...signet(), score: 0.93 }] : [{ ...other, score: 0.7 }, { ...signet(), score: 0.66 }];
        return { quad, upright: 1, matches, timings: { detectMs: 1, embedMs: 1, totalMs: 2 } };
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
vi.mock("./serverCatalog", () => ({ createServerCatalog: async () => ({ hasSet: () => false, lookup: async () => null, names: () => ["Arcane Signet", "Stridehangar Automaton"] }) }));
vi.mock("./ocrEngine", async (original) => ({
  ...(await original<typeof import("./ocrEngine")>()),
  // The collector line's crops (block reads); nothing else reads.
  createScannerOcr: async () => ({
    engine: "tesseract",
    read: async (_img: unknown, o: { mode: string }) => (o.mode === "block" ? { text: "C 0145\nWOC • EN", confidence: 95 } : { text: "", confidence: 0 }),
    terminate: async () => undefined,
  }),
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
  Object.assign(cam, { card: "signet", ill: cam.ill + 1, moved: null, looked: [] });
  Object.assign(lines, { read: [], upsideDown: false });
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  localStorage.clear();
  Reflect.deleteProperty(navigator, "mediaDevices");
});

const wait = (ms: number) => act(() => new Promise((r) => setTimeout(r, ms)));
async function until<T>(get: () => T | null | undefined, what: string, tries = 150): Promise<T> {
  const seen = new Set<string>();
  for (let i = 0; i < tries; i += 1) {
    const v = get();
    if (v) return v;
    seen.add(chip());
    await wait(20);
  }
  console.log("chips seen", [...seen], document.querySelector(".scan-panel")?.textContent);
  throw new Error(`never saw ${what} (the chip said "${chip()}")`);
}
const chip = () => document.querySelector(".scan-chip")?.textContent ?? "";

/** Scan the card in view until it's filed: where its collector line was first read. */
async function scan() {
  const accepted: ScanCandidate[] = [];
  act(() =>
    root.render(
      <ScannerView
        autoAdd
        onAccept={async (c) => {
          accepted.push(c);
          return true;
        }}
      />,
    ),
  );
  await until(() => (accepted.length ? accepted : null), "the card filed by itself");
  expect(accepted[0]).toMatchObject({ scryfall_id: "p2" });
  return lines.read[0]!;
}

describe("where the collector line is read", { timeout: 20_000 }, () => {
  it("is where the card is in the cut, though it moved after the frame it was placed on", async () => {
    cam.moved = [25, 60];
    const { quad, side } = await scan();
    const asked = cam.looked[0]!;
    expect(asked.side).toBe(640);
    // The finder looks at a copy of the cut, longest side 640: what it says, at the cut's own size.
    const k = side / asked.side;
    asked.was.forEach(([x, y], i) => {
      expect(quad[i]![0]).toBeCloseTo((x + 25) * k, 1);
      expect(quad[i]![1]).toBeCloseTo((y + 60) * k, 1);
    });
  });

  it("is where the card was placed when the finder sees none in the cut", async () => {
    const { quad, side } = await scan();
    const asked = cam.looked[0]!;
    asked.was.forEach(([x, y], i) => {
      expect(quad[i]![0]).toBeCloseTo((x * side) / asked.side, 1);
      expect(quad[i]![1]).toBeCloseTo((y * side) / asked.side, 1);
    });
  });

  it("is the other end of a card whose title was read upside down", async () => {
    cam.card = "titled";
    lines.upsideDown = true;
    const { quad, side } = await scan();
    const asked = cam.looked[0]!;
    halfTurn(asked.was).forEach(([x, y], i) => {
      expect(quad[i]![0]).toBeCloseTo((x * side) / asked.side, 1);
      expect(quad[i]![1]).toBeCloseTo((y * side) / asked.side, 1);
    });
  });
});
