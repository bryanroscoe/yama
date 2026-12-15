// @vitest-environment jsdom
// A card just filed isn't scanned again while it lies there (Bryan, 23 Nov 2026: "Let's also make
// it so we don't automatically rescan things as well. It's kind of annoying"), and "Scan next card"
// says the card there now is another ("It says 'Still in view, +1 copy' but it's not the correct
// one. There should be a 'Scan next card' button"). The art hold used to let go on a few weak
// frames (glare on a foil), and the card was then filed again. The camera and the recognizer are
// faked as in ScannerView.status.test.tsx.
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

/** What lies in view: the card found first, another card, or nothing. */
const cam = vi.hoisted(() => ({ card: "signet" as "signet" | "weak" | "lookalike" | "titled" | "other" | "otherHeld" | "none", printings: 3, ill: 0, title: "" }));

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
      lookAt: async () => ({ model: "none", frames: 0, queryMs: 0, scored: 0, cached: 0, fetchMs: 0, decodeMs: 0, embedMs: 0, ms: 0 }),
      identify: async (_image, onSeen) => {
        const quad = cam.card === "none" ? null : QUAD;
        onSeen?.(quad);
        // "weak": the card still there, its art washed out (a foil in glare): too weak to hold it.
        const matches = cam.card === "signet" ? [{ ...signet(), score: 0.93 }] : cam.card === "weak" ? [{ ...signet(), score: 0.3 }] : cam.card === "lookalike" ? [{ ...other, score: 0.5 }, { ...signet(), score: 0.45 }] : cam.card === "titled" ? [{ ...other, score: 0.7 }, { ...signet(), score: 0.66 }] : cam.card === "other" ? [{ ...other, score: 0.9 }, { ...signet(), score: 0.4 }] : cam.card === "otherHeld" ? [{ ...other, score: 0.9 }, { ...signet(), score: 0.55 }] : [];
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
  // A title read gives `cam.title` (the card's name, read off it); nothing else reads.
  createScannerOcr: async () => ({ engine: "tesseract", read: async (_img: unknown, o: { mode: string }) => (o.mode === "line" && cam.title ? { text: cam.title, confidence: 95 } : { text: "", confidence: 0 }), terminate: async () => undefined }),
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
  Object.assign(cam, { card: "signet", printings: 3, ill: cam.ill + 1, title: "" });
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

describe("a card just filed isn't scanned again while it lies there", { timeout: 20_000 }, () => {
  function Host({ accepted, closeups }: { accepted: ScanCandidate[]; closeups?: boolean }) {
    const [cards, setCards] = useState<ScanCandidate[]>([]);
    return (
      <ScannerView
        autoAdd
        closeups={closeups}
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

  it("holds it through weak frames, offers Scan next card, and reads the card there as new when told", async () => {
    cam.printings = 1;
    const accepted: ScanCandidate[] = [];
    act(() => root.render(<Host accepted={accepted} />));
    await until(() => (chip().startsWith("Added Arcane Signet") ? true : null), "the card added");
    expect(accepted).toHaveLength(1);
    // Glare washes its art out for a while (long enough for the art hold to let go), then it's clear again.
    cam.card = "weak";
    await wait(1000);
    cam.card = "signet";
    await wait(600);
    expect(accepted).toHaveLength(1);
    await until(() => (chip().startsWith("Still in view") ? true : null), "still in view");
    const actions = () => [...document.querySelectorAll(".scan-chip button")].map((b) => b.textContent);
    expect(actions()).toEqual(["+1 copy", "Scan next card"]);
    // "It's not the correct one": the card there is read as a new card, and filed.
    await click([...document.querySelectorAll(".scan-chip button")].find((b) => b.textContent === "Scan next card")!);
    await until(() => (accepted.length === 2 ? true : null), "the card there filed as a new one");
    // And held in its turn.
    await wait(400);
    expect(accepted).toHaveLength(2);
  });

  it("reads the same card again once the view has been clear (another copy)", async () => {
    cam.printings = 1;
    const accepted: ScanCandidate[] = [];
    act(() => root.render(<Host accepted={accepted} />));
    await until(() => (accepted.length === 1 ? true : null), "the card added");
    cam.card = "none";
    await until(() => (chip() === "Ready for the next card" ? true : null), "ready for the next card");
    cam.card = "signet";
    await until(() => (accepted.length === 2 ? true : null), "the next copy filed");
  });

  it("keeps Still in view, with Scan next card, through a lookalike's frame, and lets go for another card matched surely", async () => {
    cam.printings = 1;
    const accepted: ScanCandidate[] = [];
    // (No close-ups: the lookalike's weak frames would otherwise ask for the name up close.)
    act(() => root.render(<Host accepted={accepted} closeups={false} />));
    await until(() => (accepted.length === 1 ? true : null), "the card added");
    // Glare long enough to free the art hold, a frame or two where a lookalike leads weakly, then the card again.
    cam.card = "weak";
    await wait(1000);
    cam.card = "lookalike";
    await wait(300);
    cam.card = "signet";
    await until(() => (chip().startsWith("Still in view") ? true : null), "still in view");
    expect([...document.querySelectorAll(".scan-chip button")].map((b) => b.textContent)).toContain("Scan next card");
    expect(accepted).toHaveLength(1);
    // Another card, surely, slid on without the view clearing: it's read and filed, the one before let go.
    cam.card = "other";
    await until(() => (accepted.length === 2 ? true : null), "the other card filed");
    // (This fake's printings are all Arcane Signet's: the second add is the card in view, Stridehangar.)
    await wait(400);
    expect(accepted).toHaveLength(2);
  });

  it("releases Still in view when a different card clearly leads even while the filed card still matches above ART_UNKNOWN", async () => {
    cam.printings = 1;
    const accepted: ScanCandidate[] = [];
    act(() => root.render(<Host accepted={accepted} closeups={false} />));
    await until(() => (accepted.length === 1 ? true : null), "the first card added");
    expect(accepted[0]!.name).toBe("Arcane Signet");
    await until(() => (chip().startsWith("Still in view") ? true : null), "still in view");
    // Slide in a different card (0.90) while the held card still appears weakly (0.55 >= ART_UNKNOWN).
    cam.card = "otherHeld";
    await until(() => (accepted.length === 2 ? true : null), "the second card filed despite weak held match");
    expect(accepted[0]!.confidence).toBe(0.93);
    expect(accepted[1]!.confidence).toBe(0.9);
    await wait(400);
    expect(accepted).toHaveLength(2);
  });

  it("puts the guide's corners away while a card is in view, and shows them, locked, once it's found", async () => {
    act(() => root.render(<ScannerView onAccept={async () => true} />));
    const guide = await until(() => document.querySelector(".scan-guide.is-hint"), "the guide");
    cam.card = "none";
    await until(() => (guide.classList.contains("is-away") ? null : true), "the corners shown with no card");
    cam.card = "signet";
    // Found (three printings, so it waits): the corners come back, locked.
    await until(() => (document.querySelector(".scan-guide.is-locked:not(.is-away)") ? true : null), "the locked corners");
  });

  it("leaves the name close-up from the camera's chip, not only the sheet", async () => {
    cam.card = "none";
    act(() => root.render(<ScannerView onAccept={async () => true} />));
    const more = await until(() => [...document.querySelectorAll("button")].find((b) => b.textContent === "More"), "More");
    await click(more);
    await click(await until(() => [...document.querySelectorAll("button")].find((b) => b.textContent === "Read the name up close"), "Read the name up close"));
    await until(() => document.querySelector(".scan-closeup.is-title"), "the name close-up");
    const back = await until(() => [...document.querySelectorAll(".scan-chip button")].find((b) => b.textContent === "Back to scanning"), "Back to scanning on the chip");
    await click(back);
    await until(() => (document.querySelector(".scan-closeup") ? null : true), "the close-up gone");
  });

  it("holds a card named by its title while a lookalike's art leads, frame after frame (review of #205)", async () => {
    cam.printings = 1;
    // The art leads with a lookalike (Stridehangar at 0.70, the card at 0.66); its title says what it is.
    cam.card = "titled";
    cam.title = "Arcane Signet";
    const accepted: ScanCandidate[] = [];
    act(() => root.render(<Host accepted={accepted} closeups={false} />));
    await until(() => (accepted.length === 1 ? true : null), "the card added by its title");
    // It lies there: the lookalike keeps leading, glare comes and goes. Not filed again.
    await wait(1500);
    cam.card = "weak";
    await wait(1000);
    cam.card = "titled";
    await wait(1500);
    expect(accepted).toHaveLength(1);
  });

  it("doesn't ask for the name up close while the card just filed still lies there (Codex review of #205)", async () => {
    cam.printings = 1;
    const accepted: ScanCandidate[] = [];
    act(() => root.render(<Host accepted={accepted} />));
    await until(() => (accepted.length === 1 ? true : null), "the card added");
    // Glare frees the art hold, then the art leads weakly with a lookalike: nothing names it.
    cam.card = "weak";
    await wait(1000);
    cam.card = "lookalike";
    await wait(2500);
    expect(document.querySelector(".scan-closeup.is-title")).toBeNull();
    expect(accepted).toHaveLength(1);
  });
});
