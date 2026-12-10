// @vitest-environment jsdom
// The Dec 2026 glare quick wins on the live camera: a lead with one frame missed between (fuse.ts
// LeadRun, two of three) and several failed views read as one (views.ts). The camera and the
// recognizer are faked as in ScannerView.status.test.tsx; the text reader reads nothing, so only the
// art can name the card.
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Printing } from "../api";
import type { ArtRecognizer, BundleInfo } from "./artClient";
import type { Quad, ScanCandidate } from "./types";

const V = "gallery-20261106T183001884398Z";
const printing = (id: string, set: string, number: string): Printing => ({
  scryfall_id: id, oracle_id: "o", name: "Arcane Signet", set_code: set, set_name: `Set ${set.toUpperCase()}`, collector_number: number, lang: "en",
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

/**
 * What the recognizer says, frame by frame: `frames` its art matches in turn (the last repeated),
 * and `views` the mean of the views from the frame with that number on (null: none offered).
 */
type M = { name: "signet" | "stone"; score: number };
const cam = vi.hoisted(() => ({ card: "signet" as "signet" | "other" | "none", printings: 3, ill: 0, frames: [] as { name: "signet" | "stone"; score: number }[][], views: null as { from: number; to?: number; matches: { name: "signet" | "stone"; score: number }[] } | null, n: 0 }));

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
    const card = (m: M) =>
      m.name === "signet"
        ? { index: 4, id: "p1", name: "Arcane Signet", set: "eoc", number: "101", illustrationId: `ill-signet-${cam.ill}`, layout: "normal", printings: 3, score: m.score }
        : { index: 9, id: "q1", name: "Mind Stone", set: "drc", number: "19", illustrationId: `ill-stone-${cam.ill}`, layout: "normal", printings: 2, score: m.score };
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
        const i = cam.n++;
        const matches = (cam.frames[Math.min(i, cam.frames.length - 1)] ?? []).map(card);
        const views = cam.views && i >= cam.views.from && i <= (cam.views.to ?? Infinity) ? { matches: cam.views.matches.map(card), n: Math.min(5, i + 1) } : undefined;
        return { quad: QUAD, upright: 1, matches, ...(views ? { views } : {}), timings: { detectMs: 1, embedMs: 1, totalMs: 2 } };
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
vi.mock("./serverCatalog", () => ({ createServerCatalog: async () => ({ hasSet: () => false, lookup: async () => null, names: () => [] }) }));
vi.mock("./ocrEngine", async (original) => ({
  ...(await original<typeof import("./ocrEngine")>()),
  createScannerOcr: async () => ({ engine: "tesseract", read: async () => ({ text: "", confidence: 0 }), terminate: async () => undefined }),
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
  Object.assign(cam, { card: "signet", printings: 3, ill: cam.ill + 1, frames: [], views: null, n: 0 });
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
const click = (el: Element) => act(async () => void (el as HTMLElement).click());

const named = () => chip() === "Arcane Signet: hold still for the printing";
const sig = (score: number): M => ({ name: "signet", score });
const stone = (score: number): M => ({ name: "stone", score });

describe("glare quick wins on the live camera", { timeout: 20_000 }, () => {
  it("names a card that led two of three frames, with a glary frame between (it waited for ever before)", async () => {
    // Leads (0.72, 0.17 ahead), then a wobble frame where nothing leads, then leads again, and so on.
    cam.frames = [[sig(0.72), stone(0.55)], [sig(0.6), stone(0.57)], [sig(0.72), stone(0.55)], [sig(0.6), stone(0.57)], [sig(0.72), stone(0.55)]];
    act(() => root.render(<ScannerView onAccept={async () => true} />));
    await until(() => (named() ? true : null), "the card named on its second lead");
    expect(cam.n).toBeLessThanOrEqual(5);
  });

  it("never names a card when another card leads between its leads", async () => {
    // Signet and Mind Stone take turns leading: neither has two of the latest three.
    cam.frames = Array.from({ length: 40 }, (_, i) => (i % 2 ? [stone(0.72), sig(0.55)] : [sig(0.72), stone(0.55)]));
    act(() => root.render(<ScannerView onAccept={async () => true} />));
    await until(() => (cam.n > 6 ? true : null), "several frames read", 600);
    expect(chip()).not.toContain("Arcane Signet");
    expect(chip()).not.toContain("Mind Stone");
  });

  it("names the card from several failed views read as one when their mean leads", async () => {
    // Every frame alone fails (0.6, 0.03 ahead); the mean of three views leads (0.74, 0.2 ahead).
    cam.frames = [[sig(0.6), stone(0.57)]];
    cam.views = { from: 2, matches: [sig(0.74), stone(0.54)] };
    act(() => root.render(<ScannerView onAccept={async () => true} />));
    await until(() => (named() ? true : null), "the card named from its views");
  });

  it("asks the mean to lead on two frames in a row, as one frame's lead must", async () => {
    cam.frames = [[sig(0.6), stone(0.57)]];
    // A leading mean on one frame only (frame 2), then none.
    cam.views = { from: 2, to: 2, matches: [sig(0.74), stone(0.54)] };
    act(() => root.render(<ScannerView onAccept={async () => true} />));
    await until(() => (cam.n > 6 ? true : null), "several frames read", 600);
    expect(chip()).not.toContain("Arcane Signet");
  });

  it("holds the mean to one frame's lead rule: a mean that doesn't lead names nothing (wrong-card guard)", async () => {
    cam.frames = [[sig(0.6), stone(0.57)]];
    // Better than any one frame, but Mind Stone is still close behind: not a lead.
    cam.views = { from: 2, matches: [sig(0.7), stone(0.64)] };
    act(() => root.render(<ScannerView onAccept={async () => true} />));
    await until(() => (cam.n > 6 ? true : null), "several frames read", 600);
    expect(chip()).not.toContain("Arcane Signet");
  });
});
