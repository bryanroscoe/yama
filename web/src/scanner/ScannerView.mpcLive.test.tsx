// @vitest-environment jsdom
// A card back the scanner knows surely by its art (mpc.ts) on the camera (review of #285): said, and
// Proxy offered, before any card's art is accepted from the frame, however strong the card's art
// that comes second. The camera and the recognizer are faked as in ScannerView.status.test.tsx.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Printing } from "../api";
import type { ArtRecognizer, BundleInfo, LookDone } from "./artClient";
import type { Provisional } from "./later";
import { saveModel } from "./models";
import { setTieByPrice } from "./prefs";
import type { Quad, ScanCandidate } from "./types";

const V = "gallery-20261106T183001884398Z";
const printing = (id: string, set: string, number: string, usd = 1): Printing => ({
  scryfall_id: id, oracle_id: "o", name: "Arcane Signet", set_code: set, set_name: `Set ${set.toUpperCase()}`, collector_number: number, lang: "en",
  rarity: "common", finishes: ["nonfoil"], released_at: "2024-01-01", image_normal: null, image_small: null, back_image_normal: null, artist: null,
  price_date: "2026-11-20", usd, usd_foil: null, usd_etched: null, eur: null, eur_foil: null,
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
        { id: "look-v1-sure", label: "Yama's look model v1, settles when sure", note: "", file: `/scan-bundle/${V}/look-152f52c100f0.onnx`, bytes: 9, settles: true },
      ],
    },
    text: { default: "auto", options: [{ id: "auto", label: "Automatic", note: "" }] },
    lock: { default: "lead", options: [{ id: "lead", label: "Art that leads", note: "" }] },
  },
});

/** What lies in view: the card found first, another card, or nothing. */
const cam = vi.hoisted(() => ({
  card: "signet" as "signet" | "other" | "none",
  printings: 3,
  usd: [1, 1, 1] as [number, number, number],
  ill: 0,
  back: false,
  standardBack: false,
  look: "off",
  scores: {} as Record<string, number>,
  /** What the text reader reads (every read: the collector line's crops). */
  line: "",
  reads: 0,
  /** Optional text returned once at least `after` reads have run (to trigger a held-crop line check after firstRead). */
  heldLine: null as { after: number; text: string } | null,
  /** The printings each set holds (`/api/scan/set`), and a set whose answer is held back while set. */
  sets: {} as Record<string, unknown[]>,
  /** While asked for, the card's crops read `then` from then on (counted in `thenReads`). */
  holdSet: null as { code: string; asked: boolean; release: () => void; seen: Promise<void>; then: string; thenReads: number } | null,
  /** How long the card's printings take to come. */
  printingsMs: 0,
}));

vi.mock("../api", async (original) => ({
  ...(await original<typeof import("../api")>()),
  api: (path: string) => {
    if (path.startsWith("/api/scan/bundle")) return Promise.resolve(bundle());
    if (path.startsWith("/api/scan/printings")) return new Promise((r) => setTimeout(r, cam.printingsMs)).then(() => ({ same_art: true, printings: [printing("p1", "eoc", "101", cam.usd[0]), printing("p2", "woc", "145", cam.usd[1]), printing("p3", "c19", "236", cam.usd[2])].slice(0, cam.printings) }));
    if (path.startsWith("/api/scan/diagnostics")) return Promise.resolve({ count: 0, bytes: 0, keep: 200 });
    if (path.startsWith("/api/scan/set?code=")) {
      const code = decodeURIComponent(path.split("=")[1]!);
      const answer = () => (cam.sets[code] ? Promise.resolve({ code, name: code, printings: cam.sets[code] }) : Promise.reject(new Error("no such set")));
      const held = cam.holdSet;
      if (held && held.code === code) {
        held.asked = true;
        return held.seen.then(answer);
      }
      return answer();
    }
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
      get look() {
        return cam.look;
      },
      useLook: async (o) => void (cam.look = o?.id ?? "off"),
      lookAt: async (_index, candidates, onScore) => {
        let scored = 0;
        for (const c of candidates)
          if (cam.scores[c.id] !== undefined) {
            onScore(c.id, cam.scores[c.id]!);
            scored += 1;
          }
        return { model: cam.look, frames: 1, queryMs: 1, scored, cached: 0, fetchMs: 1, decodeMs: 1, embedMs: 1, ms: 1 } satisfies LookDone;
      },
      keepLook: async () => (cam.look !== "off" ? [{ quad: QUAD, width: 16, height: 16, buffer: new ArrayBuffer(16 * 16 * 4) }] : []),
      identify: async (_image, onSeen) => {
        const quad = cam.card === "none" ? null : QUAD;
        onSeen?.(quad);
        const matches = cam.card === "signet" ? [{ ...signet(), score: 0.93 }] : cam.card === "other" ? [{ ...other, score: 0.9 }, { ...signet(), score: 0.4 }] : [];
        // A face-down MPC proxy: its back known surely by its art, with a strong card's art second.
        // (With `standardBack`, the standard back's colour test fires on it too.)
        if (cam.back) return { quad: QUAD, upright: 1, matches: [{ ...signet(), score: 0.9 }], ...(cam.standardBack ? { back: true } : {}), mpcBack: { driveId: "1Back000000000000000000000000000", name: "Proxy back", source: "JuxT", score: 0.97 }, timings: { detectMs: 1, embedMs: 1, totalMs: 2 } };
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
vi.mock("./serverCatalog", () => ({ createServerCatalog: async () => ({ hasSet: () => false, lookup: async () => null, names: () => [] }) }));
vi.mock("./ocrEngine", async (original) => ({
  ...(await original<typeof import("./ocrEngine")>()),
  createScannerOcr: async () => ({
    engine: "tesseract",
    read: async () => {
      cam.reads += 1;
      if (cam.holdSet?.asked) {
        cam.holdSet.thenReads += 1;
        return { text: cam.holdSet.then, confidence: 0.9 };
      }
      if (cam.heldLine && cam.reads > cam.heldLine.after) return { text: cam.heldLine.text, confidence: 0.9 };
      return { text: cam.line, confidence: cam.line ? 0.9 : 0 };
    },
    terminate: async () => undefined,
  }),
}));
// These tests are about what the collector line's reads do, not whether a strip is sharp enough.
vi.mock("./quality", async (original) => ({ ...(await original<typeof import("./quality")>()), worthReading: () => true }));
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

const { ScannerView, MPC_BACK } = await import("./ScannerView");

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  const track = { stop: () => undefined, getSettings: () => ({ deviceId: "x", width: 2160, height: 3840 }), getCapabilities: () => ({}), applyConstraints: async () => undefined, label: "fake" };
  const stream = { getTracks: () => [track], getVideoTracks: () => [track] } as unknown as MediaStream;
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: async () => stream, enumerateDevices: async () => [] } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  Object.assign(cam, { card: "signet", printings: 3, usd: [1, 1, 1], ill: cam.ill + 1, back: false, standardBack: false, look: "off", scores: {}, line: "", reads: 0, heldLine: null, sets: {}, holdSet: null, printingsMs: 0 });
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  saveModel("look", null);
  setTieByPrice(false);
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
const chip = () => (document.querySelector('.scan-chip [role="status"]') ?? document.querySelector(".scan-chip"))?.textContent ?? "";
const click = (el: Element) => act(async () => void (el as HTMLElement).click());

describe("an MPC proxy's card back on the camera", { timeout: 20_000 }, () => {
  it("is said, and no card named from its frames, even with a strong card's art second", async () => {
    cam.back = true;
    const accepted: ScanCandidate[] = [];
    act(() =>
      root.render(
        <ScannerView
          autoAdd
          onAccept={async (c) => {
            accepted.push(c);
            return true;
          }}
          onProxyFinish={() => undefined}
        />,
      ),
    );
    await until(() => chip() === MPC_BACK, "the MPC back said");
    await wait(500);
    expect(chip()).toBe(MPC_BACK);
    expect(accepted).toEqual([]);
    expect(document.querySelector(".scan-info h3")).toBeNull();
    expect(document.querySelector(".scan-chip .scan-chip-action")?.textContent).toBe("File as proxies");
    expect(document.body.textContent).toContain("File as proxies");
    // Turned over: the card is named as ever.
    cam.back = false;
    await until(() => chip().includes("Arcane Signet") || null, "the card named once turned over");
  });

  it("is said when the standard back's colour test fires on it too: the MPC back known by its art wins", async () => {
    Object.assign(cam, { back: true, standardBack: true });
    const accepted: ScanCandidate[] = [];
    act(() =>
      root.render(
        <ScannerView
          autoAdd
          onAccept={async (c) => {
            accepted.push(c);
            return true;
          }}
          onProxyFinish={() => undefined}
        />,
      ),
    );
    await until(() => chip() === MPC_BACK, "the MPC back said");
    await wait(300);
    expect(chip()).toBe(MPC_BACK);
    expect(accepted).toEqual([]);
    expect(document.body.textContent).toContain("File as proxies");
  });

  it("is said while the card just added is still held, before its reads", async () => {
    const accepted: ScanCandidate[] = [];
    act(() =>
      root.render(
        <ScannerView
          autoAdd
          onAccept={async (c) => {
            accepted.push(c);
            return true;
          }}
          onProxyFinish={() => undefined}
        />,
      ),
    );
    // One printing: the card is added at once and held while it lies there.
    cam.printings = 1;
    await until(() => accepted.length > 0 || null, "the card added");
    // Turned face down where it lies: an MPC proxy's back.
    cam.back = true;
    await until(() => chip() === MPC_BACK, "the MPC back said over the held card");
    expect(document.body.textContent).toContain("File as proxies");
    expect(accepted).toHaveLength(1);
  });
});

describe("Card first's row on the camera, its collector line read while the card lies there", { timeout: 20_000 }, () => {
  it("never settles on a held crop's reads before that crop's own proxy line is checked (review of #285)", async () => {
    localStorage.setItem("yama.scan.cardFirst", "1");
    // WOC 145 is Arcane Signet with other art than the one found: a proxy printed with a real line.
    cam.sets = { woc: [{ name: "Arcane Signet", collector_number: "145", lang: "en", illustration_id: "ill-signet-other" }] };
    // The crop the card was named in reads a set nobody can answer for yet: its cue check waits.
    let release = () => undefined as void;
    const seen = new Promise<void>((r) => (release = r));
    // While it waits, the card still lies there and its held crops read WOC 145: evidence enough to
    // settle on WOC 145, and a line naming another artwork's printing.
    cam.holdSet = { code: "zzz", asked: false, release, seen, then: "0145 R\nWOC • EN", thenReads: 0 };
    cam.line = "0145 R\nZZZ • EN";
    // (The printings come a moment after the card is named: its first crop is read by then, and the
    // card's held crops start after.)
    cam.printingsMs = 300;
    const rows: Provisional[] = [];
    act(() =>
      root.render(
        <ScannerView
          autoAdd
          onAccept={async () => true}
          onProvisional={(row) => void rows.push(row)}
          onProxyFinish={() => undefined}
        />,
      ),
    );
    const row = await until(() => rows[0], "the provisional row");
    await until(() => cam.holdSet!.asked || null, "the first crop's cue check under way");
    await until(() => cam.holdSet!.thenReads > 0 || null, "a held crop read");
    await wait(200);
    release();
    await wait(600);
    expect(row.state.how).not.toBe("collector");
    expect(row.state.phase).not.toBe("settled");
  });

  it("waits for an in-flight held crop proxy lookup before visual look settlement can auto-save", async () => {
    localStorage.setItem("yama.scan.cardFirst", "1");
    saveModel("look", "look-v1-sure");
    cam.scores = { p3: 0.96, p2: 0.2, p1: 0.1 };
    let release = () => undefined as void;
    const seen = new Promise<void>((r) => (release = r));
    cam.line = "9999";
    cam.heldLine = { after: 3, text: "0145 R\nZZL • EN PROXY" };
    cam.holdSet = { code: "zzl", asked: false, release, seen, then: "0145 R\nZZL • EN PROXY", thenReads: 0 };
    const accepted: ScanCandidate[] = [];
    const rows: Provisional[] = [];
    act(() =>
      root.render(
        <ScannerView
          autoAdd
          onAccept={async (c) => {
            accepted.push(c);
            return true;
          }}
          onProvisional={(row) => void rows.push(row)}
          onProxyFinish={() => undefined}
        />,
      ),
    );
    const row = await until(() => rows[0], "the provisional row with look enabled");
    await until(() => cam.holdSet!.asked || null, "the held crop set lookup in flight");
    await wait(250);
    // Look must wait while the held crop's proxy lookup is still in flight.
    expect(row.state.phase).toBe("finding");
    expect(accepted).toEqual([]);
    release();
    await until(() => row.state.phase === "pick" || null, "row held in pick once cue check resolves");
    expect(row.state.proxyCue).toEqual({ kind: "stamp", text: "PROXY" });
    await wait(150);
    expect(accepted).toEqual([]);
  });

  it("waits for an in-flight held crop proxy lookup after hold ends before tie by price can auto-save", async () => {
    localStorage.setItem("yama.scan.cardFirst", "1");
    setTieByPrice(true);
    cam.usd = [1.0, 1.1, 1.05];
    let release = () => undefined as void;
    const seen = new Promise<void>((r) => (release = r));
    cam.line = "9999";
    cam.heldLine = { after: 3, text: "0145 R\nZZP • EN PROXY" };
    cam.holdSet = { code: "zzp", asked: false, release, seen, then: "0145 R\nZZP • EN PROXY", thenReads: 0 };
    const accepted: ScanCandidate[] = [];
    const rows: Provisional[] = [];
    act(() =>
      root.render(
        <ScannerView
          autoAdd
          onAccept={async (c) => {
            accepted.push(c);
            return true;
          }}
          onProvisional={(row) => void rows.push(row)}
          onProxyFinish={() => undefined}
        />,
      ),
    );
    const row = await until(() => rows[0], "the provisional row with price tie enabled");
    await until(() => cam.holdSet!.asked || null, "the held crop set lookup in flight");
    // End the hold by taking the card out of view while the cue lookup is still unresolved.
    cam.card = "none";
    await wait(250);
    expect(row.state.phase).toBe("finding");
    expect(accepted).toEqual([]);
    release();
    await until(() => row.state.phase === "pick" || null, "row held in pick after pending cue completes");
    expect(row.state.proxyCue).toEqual({ kind: "stamp", text: "PROXY" });
    await wait(150);
    expect(accepted).toEqual([]);
  });
});
