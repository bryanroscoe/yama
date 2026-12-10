// @vitest-environment jsdom
// Settling by look (look.ts `lookSettles`, ScannerView.tsx): with the look option that settles when
// sure (`look-v1-sure`, opt-in), a card whose printings share its art is settled by itself once the
// look has scored every printing and the closest leads the next by 0.10, unless the collector line
// read something pointing to another printing; it's filed as a collector-line settle is (Keep
// adding, Wrong printing), and its timing record says "look" with the lead. The default only orders
// the list, and identity-only scanners run no look. The card comes from "Use a photo" (no camera
// here), with the recognizer, the look and the text reader faked.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Printing } from "../api";
import type { ArtRecognizer, BundleInfo, LookDone } from "./artClient";
import type { LookCandidate } from "./look";
import { saveModel } from "./models";
import { setDiagnosticsOn } from "./diagnostics";
import type { ScanCandidate } from "./types";

const V = "gallery-20261106T183001884398Z";
const printing = (id: string, set: string, number: string, released: string): Printing => ({
  scryfall_id: id, oracle_id: "o", name: "Arcane Signet", set_code: set, set_name: `Set ${set.toUpperCase()}`, collector_number: number, lang: "en",
  rarity: "common", finishes: ["nonfoil"], released_at: released, image_normal: `https://cards.scryfall.io/normal/front/${id}.jpg`, image_small: null, back_image_normal: null, artist: null,
  price_date: null, usd: null, usd_foil: null, usd_etched: null, eur: null, eur_foil: null,
});
// Newest first, as the server lists them.
const printings = [printing("p-new", "eoc", "101", "2025-08-01"), printing("p-mid", "woc", "145", "2023-09-08"), printing("p-old", "c19", "236", "2019-08-23")];
const v1File = `/scan-bundle/${V}/look-152f52c100f0.onnx`;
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
      default: "look-v1",
      options: [
        { id: "off", label: "Off", note: "" },
        { id: "look-v1", label: "Yama's look model v1", note: "", file: v1File, bytes: 9 },
        { id: "look-v1-sure", label: "Yama's look model v1, settles when sure", note: "", file: v1File, bytes: 9, settles: true },
      ],
    },
    text: { default: "auto", options: [{ id: "auto", label: "Automatic", note: "" }] },
    lock: { default: "lead", options: [{ id: "lead", label: "Art that leads", note: "" }] },
  },
});

/** The printings the server lists, and the artwork found, when a test wants others (the printing lists are cached per artwork). */
const listed = vi.hoisted(() => ({ printings: null as Printing[] | null, art: "ill-signet", score: 0.93, rival: null as number | null, sameArt: true }));
/** The timing records sent (diagnostics on). */
const timings = vi.hoisted(() => [] as Record<string, unknown>[]);
vi.mock("../api", async (original) => ({
  ...(await original<typeof import("../api")>()),
  api: (path: string, opts?: { json?: unknown }) => {
    if (path === "/api/scan/bundle?can=cuts,settle,whole224") return Promise.resolve(bundle());
    if (path.startsWith("/api/scan/printings")) return Promise.resolve({ same_art: listed.sameArt, printings: listed.printings ?? printings });
    if (path === "/api/scan/diagnostics/timings") {
      timings.push(opts?.json as Record<string, unknown>);
      return Promise.resolve({ id: "t" });
    }
    if (path.startsWith("/api/scan/diagnostics")) return Promise.resolve({ count: 0, bytes: 0, keep: 200 });
    return Promise.reject(new Error(`offline: ${path}`));
  },
}));

/** The faked look: what it was asked, the scores it gives (a printing left out can't be scored), and the text reader's collector line. */
const look = vi.hoisted(() => ({
  asked: [] as { index: number; candidates: LookCandidate[] }[],
  loaded: "off",
  scores: {} as Record<string, number>,
  line: "",
  /** How many times the text reader read. */
  reads: 0,
  /** Holds the text reader's reads back while set. */
  ocrGate: null as Promise<void> | null,
  /** Holds the look back while set. */
  gate: null as Promise<void> | null,
}));
// These tests are about what the collector line's reads do, not whether a strip is sharp enough
// to read: the canvas here draws nothing, so every strip would be turned away (quality.ts).
const quality = vi.hoisted(() => ({ sharp: true }));
vi.mock("./quality", async (original) => ({ ...(await original<typeof import("./quality")>()), worthReading: () => quality.sharp }));
vi.mock("./artClient", async (original) => ({
  ...(await original<typeof import("./artClient")>()),
  loadArtRecognizer: async () => {
    const r: ArtRecognizer = {
      embed: `${V}/embed.onnx`,
      art: "bundle",
      useArt: async () => undefined,
      detector: "bundle-detector",
      useDetector: async () => undefined,
      get look() {
        return look.loaded;
      },
      useLook: async (o) => void (look.loaded = o?.id ?? "off"),
      async lookAt(index, candidates, onScore) {
        look.asked.push({ index, candidates });
        await look.gate;
        let scored = 0;
        for (const c of candidates) {
          const s = look.scores[c.id];
          if (s === undefined) continue;
          onScore(c.id, s);
          scored += 1;
        }
        return { model: "look-152f52c100f0", frames: 2, queryMs: 1, scored, cached: 0, fetchMs: 1, decodeMs: 1, embedMs: 1, ms: 5 } satisfies LookDone;
      },
      // The photo: a card in the middle, its art shared by the three printings.
      identify: async () => ({
        quad: [[100, 100], [400, 100], [400, 520], [100, 520]],
        upright: 1,
        matches: [
          { index: 4, id: "p-new", name: "Arcane Signet", set: "eoc", number: "101", illustrationId: listed.art, layout: "normal", printings: 3, score: listed.score },
          ...(listed.rival === null ? [] : [{ index: 9, id: "r-1", name: "Mind Stone", set: "c19", number: "222", illustrationId: "ill-rival", layout: "normal", printings: 1, score: listed.rival }]),
        ],
        timings: { detectMs: 1, embedMs: 1, totalMs: 2 },
      }),
      locate: () => new Promise(() => undefined),
      matchAt: () => new Promise(() => undefined),
      reset: () => undefined,
      setPool: async () => -1,
      dispose: () => undefined,
    };
    return r;
  },
}));
/** The border colour the edge read says, when a test wants one. */
const edge = vi.hoisted(() => ({ border: null as "black" | "white" | null, proxy: undefined as "black" | "white" | null | undefined }));
vi.mock("./border", async (original) => {
  const real = await original<typeof import("./border")>();
  return {
    ...real,
    readBorder: (...args: Parameters<typeof real.readBorder>) => (edge.border ? { ...real.readBorder(...args), border: edge.border } : real.readBorder(...args)),
    proxyBorder: (read: Parameters<typeof real.proxyBorder>[0]) => (edge.proxy !== undefined ? edge.proxy : real.proxyBorder(read)),
  };
});
vi.mock("./serverCatalog", () => ({ createServerCatalog: async () => ({ hasSet: () => false, lookup: async () => null, names: () => [] }) }));
// The collector line's first read gives `look.line` from every crop.
vi.mock("./ocrEngine", async (original) => ({
  ...(await original<typeof import("./ocrEngine")>()),
  createScannerOcr: async () => ({
    engine: "tesseract",
    read: async () => {
      await look.ocrGate;
      look.reads += 1;
      return { text: look.line, confidence: look.line ? 0.9 : 0 };
    },
    terminate: async () => undefined,
  }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollIntoView ??= () => undefined;
vi.stubGlobal("Worker", class {});
// jsdom draws nothing: a canvas that hands back blank pixels, and a photo that decodes to a size.
vi.stubGlobal("createImageBitmap", async () => ({ width: 500, height: 640, close: () => undefined }));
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

const { ScannerView } = await import("./ScannerView");

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  look.asked.length = 0;
  look.loaded = "off";
  // The closest (C19) well ahead of the next: 0.4.
  look.scores = { "p-old": 0.9, "p-mid": 0.5, "p-new": 0.2 };
  look.line = "";
  edge.border = null;
  edge.proxy = undefined;
  look.reads = 0;
  listed.printings = null;
  listed.art = "ill-signet";
  listed.score = 0.93;
  listed.rival = null;
  listed.sameArt = true;
  look.ocrGate = null;
  look.gate = null;
  timings.length = 0;
  setDiagnosticsOn(true);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  saveModel("look", null);
  setDiagnosticsOn(false);
  localStorage.clear();
});

const wait = (ms: number) => act(() => new Promise((r) => setTimeout(r, ms)));
async function until<T>(get: () => T | null | undefined, what: string): Promise<T> {
  for (let i = 0; i < 150; i += 1) {
    const v = get();
    if (v) return v;
    await wait(20);
  }
  throw new Error(`never saw ${what}`);
}
const button = (name: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === name);
const click = (el: HTMLElement) => act(() => el.click());
const order = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')].map((o) => o.querySelector(".scan-printing-code")?.textContent?.split(" ")[0]);
async function scanPhoto(model: string) {
  await until(() => (look.loaded === model ? true : null), `the look model ${model}`);
  const input = document.querySelector<HTMLInputElement>(".scan-photo-input")!;
  Object.defineProperty(input, "files", { configurable: true, value: [new File(["photo"], "card.jpg", { type: "image/jpeg" })] });
  await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
}
function scanner(props: { autoAdd?: boolean; identityOnly?: boolean; finish?: "nonfoil" | "proxy"; askPrinting?: boolean } = {}) {
  const accepted: ScanCandidate[] = [];
  act(() =>
    root.render(
      <ScannerView
        {...props}
        onAccept={async (c) => {
          accepted.push(c);
          return true;
        }}
      />,
    ),
  );
  return accepted;
}

describe("settling by look, when chosen", () => {
  it("settles the closest printing once it leads by 0.10, Keep adding files it, and its record says look with the lead", async () => {
    saveModel("look", "look-v1-sure");
    const accepted = scanner({ autoAdd: true });
    await scanPhoto("look-v1-sure");
    await until(() => (accepted.length ? accepted : null), "the card filed by itself");
    expect(accepted).toHaveLength(1);
    expect(accepted[0]).toMatchObject({ scryfall_id: "p-old" });
    // Every printing was compared, by its own picture.
    expect(look.asked[0]!.candidates.map((c) => c.id)).toEqual(["p-new", "p-mid", "p-old"]);
    const t = await until(() => timings[0], "the timing record");
    expect(t).toMatchObject({ outcome: "filed", printing: "look", mode: "printing", models: expect.objectContaining({ look: "look-v1-sure" }) });
    expect(t.detail).toMatchObject({ look_lead: 0.4, look_sure: true, look_option: "look-v1-sure", look_top_filed: true, auto: true });
  });

  it("doesn't settle once the person has touched the list, before the look finished", async () => {
    saveModel("look", "look-v1-sure");
    let release!: () => void;
    look.gate = new Promise((r) => (release = r));
    const accepted = scanner({ autoAdd: true });
    await scanPhoto("look-v1-sure");
    await until(() => (order().length === 3 && look.asked.length ? true : null), "the printings");
    await act(async () => document.querySelector(".scan-printings")!.dispatchEvent(new Event("pointerdown", { bubbles: true })));
    await act(async () => release());
    await wait(100);
    expect(document.querySelector(".scan-printing.is-chosen")).toBeNull();
    expect(order()).toEqual(["EOC", "WOC", "C19"]);
    expect(accepted).toEqual([]);
  });

  it("follows a switch to plain v1 made while the look runs: nothing settles", async () => {
    let release!: () => void;
    look.gate = new Promise((r) => (release = r));
    saveModel("look", "look-v1-sure");
    const accepted = scanner({ autoAdd: true });
    await scanPhoto("look-v1-sure");
    await until(() => (look.asked.length ? true : null), "the look");
    act(() => saveModel("look", "look-v1"));
    await until(() => (look.loaded === "look-v1" ? true : null), "the switch");
    await act(async () => release());
    await until(() => (order()[0] === "C19" ? true : null), "the look's order");
    await wait(60);
    expect(accepted).toEqual([]);
    expect(document.querySelector(".scan-printing.is-chosen")).toBeNull();
  });

  it("settles when switched to the option while the look runs on v1's model", async () => {
    let release!: () => void;
    look.gate = new Promise((r) => (release = r));
    const accepted = scanner({ autoAdd: true });
    await scanPhoto("look-v1");
    await until(() => (look.asked.length ? true : null), "the look");
    act(() => saveModel("look", "look-v1-sure"));
    await until(() => (look.loaded === "look-v1-sure" ? true : null), "the switch");
    await act(async () => release());
    await until(() => (accepted.length ? accepted : null), "the card filed by itself");
    expect(accepted[0]).toMatchObject({ scryfall_id: "p-old" });
    const t = await until(() => timings[0], "the timing record");
    // Named under v1, weighed and settled under the option: the record says which rule applied.
    expect(t).toMatchObject({ printing: "look", models: expect.objectContaining({ look: "look-v1" }) });
    expect(t.detail).toMatchObject({ look_option: "look-v1-sure", look_sure: true });
  });

  it("shows a look settle like the scanner's other settles: chosen, with Wrong printing under More", async () => {
    saveModel("look", "look-v1-sure");
    const accepted = scanner();
    await scanPhoto("look-v1-sure");
    await until(() => document.querySelector("h3"), "the card");
    // The list goes: the printing is chosen. Nothing filed without Keep adding.
    await until(() => (document.querySelector('[role="option"]') ? null : true), "the list to close");
    await click(await until(() => button("More"), "More"));
    expect(button("Wrong printing")).toBeDefined();
    expect(button("Change printing (3)")).toBeUndefined();
    expect(accepted).toEqual([]);
    await click(button("Add")!);
    expect(accepted[0]).toMatchObject({ scryfall_id: "p-old" });
  });

  it("Wrong printing after a look settle reopens the list with it marked and last, never settles it again, and counts the correction", async () => {
    saveModel("look", "look-v1-sure");
    const accepted = scanner();
    await scanPhoto("look-v1-sure");
    await click(await until(() => button("More"), "More"));
    await click(await until(() => button("Wrong printing"), "Wrong printing"));
    const marked = await until(() => document.querySelector(".scan-misread"), "the misread mark");
    expect(marked.textContent).toBe("Read as this");
    expect(marked.closest('[role="option"]')?.textContent).toContain("C19");
    // The look's order with the printing said to be wrong last, and nothing settled again.
    await until(() => (order().join() === "WOC,EOC,C19" ? true : null), "the look's order without the misread");
    await wait(60);
    expect(document.querySelector(".scan-printing.is-chosen")).toBeNull();
    expect(document.querySelector(".scan-printing.is-look")?.textContent).toContain("WOC");
    expect(accepted).toEqual([]);
    const options = document.querySelectorAll<HTMLElement>('[role="option"]');
    await click([...options].find((o) => o.textContent?.includes("WOC"))!);
    expect(accepted[0]).toMatchObject({ scryfall_id: "p-mid" });
    const t = await until(() => timings[0], "the timing record");
    expect(t).toMatchObject({ printing: "corrected" });
    expect(t.detail).toMatchObject({ printing_rejected: "look", look_lead: 0.4 });
  });

  it("leaves strict twins to the collector line: a lead under 0.10 only orders the list", async () => {
    saveModel("look", "look-v1-sure");
    look.scores = { "p-old": 0.9, "p-mid": 0.86, "p-new": 0.2 };
    const accepted = scanner({ autoAdd: true });
    await scanPhoto("look-v1-sure");
    await until(() => (order()[0] === "C19" ? true : null), "the look's order");
    await wait(60);
    expect(order()).toEqual(["C19", "WOC", "EOC"]);
    expect(document.querySelector(".scan-printing.is-look")?.textContent).toContain("Looks closest");
    expect(document.querySelector(".scan-printing.is-chosen")).toBeNull();
    expect(accepted).toEqual([]);
  });

  it("settles nothing when a printing couldn't be scored", async () => {
    saveModel("look", "look-v1-sure");
    look.scores = { "p-old": 0.9, "p-mid": 0.2 };
    const accepted = scanner({ autoAdd: true });
    await scanPhoto("look-v1-sure");
    await until(() => (order()[0] === "C19" ? true : null), "the look's order");
    await wait(60);
    expect(document.querySelector(".scan-printing.is-chosen")).toBeNull();
    expect(accepted).toEqual([]);
  });

  it("never settles against what the collector line read: another printing's set code read exactly", async () => {
    saveModel("look", "look-v1-sure");
    look.line = "WOC • EN";
    const accepted = scanner({ autoAdd: true });
    await scanPhoto("look-v1-sure");
    await until(() => (order().length === 3 && look.asked.length ? true : null), "the printings");
    await wait(100);
    expect(document.querySelector(".scan-printing.is-chosen")).toBeNull();
    expect(accepted).toEqual([]);
    // Recorded as a lead the rule refused, for the default's comparison too.
    const options = document.querySelectorAll<HTMLElement>('[role="option"]');
    await click([...options].find((o) => o.textContent?.includes("WOC"))!);
    const t = await until(() => timings[0], "the timing record");
    expect(t.detail).toMatchObject({ look_lead: 0.4, look_sure: false });
  });

  it("waits for the collector line's first read before settling: a look done first doesn't settle against what it then reads", async () => {
    saveModel("look", "look-v1-sure");
    let release!: () => void;
    look.ocrGate = new Promise((r) => (release = r));
    look.line = "WOC • EN";
    const accepted = scanner({ autoAdd: true });
    await scanPhoto("look-v1-sure");
    // The look has finished while the first read is held back: nothing settled yet.
    await until(() => (look.asked.length ? true : null), "the look");
    await wait(100);
    expect(accepted).toEqual([]);
    await act(async () => release());
    await until(() => (order().length === 3 ? true : null), "the printings");
    await wait(100);
    expect(document.querySelector(".scan-printing.is-chosen")).toBeNull();
    expect(accepted).toEqual([]);
  });

  it("settles once the first read is done when it agrees", async () => {
    saveModel("look", "look-v1-sure");
    let release!: () => void;
    look.ocrGate = new Promise((r) => (release = r));
    look.line = "C19 • EN";
    const accepted = scanner({ autoAdd: true });
    await scanPhoto("look-v1-sure");
    await until(() => (look.asked.length ? true : null), "the look");
    await wait(100);
    expect(accepted).toEqual([]);
    await act(async () => release());
    await until(() => (accepted.length ? accepted : null), "the card filed by itself");
    expect(accepted[0]).toMatchObject({ scryfall_id: "p-old" });
  });

  it("settles when the collector line's read agrees with the look", async () => {
    saveModel("look", "look-v1-sure");
    look.line = "C19 • EN";
    const accepted = scanner({ autoAdd: true });
    await scanPhoto("look-v1-sure");
    await until(() => (accepted.length ? accepted : null), "the card filed by itself");
    expect(accepted[0]).toMatchObject({ scryfall_id: "p-old" });
    expect(await until(() => timings[0], "the timing record")).toMatchObject({ printing: "look" });
  });

  it("leaves a printing the collector line settled as the collector line's", async () => {
    saveModel("look", "look-v1-sure");
    look.line = "0236 C\nC19 • EN";
    const accepted = scanner({ autoAdd: true });
    await scanPhoto("look-v1-sure");
    await until(() => (accepted.length ? accepted : null), "the card filed by itself");
    expect(accepted[0]).toMatchObject({ scryfall_id: "p-old" });
    expect(await until(() => timings[0], "the timing record")).toMatchObject({ printing: "collector" });
  });
});

describe("the look's default, and scanners where only the card matters", () => {
  it("the default only orders the list, and its record keeps the lead the look had for measuring", async () => {
    const accepted = scanner({ autoAdd: true });
    await scanPhoto("look-v1");
    await until(() => (order()[0] === "C19" ? true : null), "the look's order");
    await wait(60);
    expect(document.querySelector(".scan-printing.is-chosen")).toBeNull();
    expect(accepted).toEqual([]);
    const options = document.querySelectorAll<HTMLElement>('[role="option"]');
    await click([...options].find((o) => o.textContent?.includes("WOC"))!);
    expect(accepted[0]).toMatchObject({ scryfall_id: "p-mid" });
    const t = await until(() => timings[0], "the timing record");
    expect(t).toMatchObject({ printing: "picked", models: expect.objectContaining({ look: "look-v1" }) });
    // What the rule would have done here: settled C19, which wasn't the printing filed.
    expect(t.detail).toMatchObject({ look_lead: 0.4, look_sure: true, look_option: "look-v1", look_top_filed: false });
  });

  it("runs no look in an identity-only scanner, whatever was chosen", async () => {
    saveModel("look", "look-v1-sure");
    const accepted = scanner({ autoAdd: true, identityOnly: true });
    await until(() => document.querySelector(".scan-photo-input"), "the scanner");
    await wait(100);
    expect(look.loaded).toBe("off");
    const input = document.querySelector<HTMLInputElement>(".scan-photo-input")!;
    Object.defineProperty(input, "files", { configurable: true, value: [new File(["photo"], "card.jpg", { type: "image/jpeg" })] });
    await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
    await until(() => (accepted.length ? accepted : null), "the card counted");
    expect(look.asked).toEqual([]);
    const t = await until(() => timings[0], "the timing record");
    expect(t).toMatchObject({ mode: "identity" });
    expect(t.printing).toBeUndefined();
    expect(t.detail).not.toHaveProperty("look_lead");
  });
});

describe("a proxy (docs/plans/proxy-scanning.md)", () => {
  it("settles the closest by look with no lead needed, under the default look, whatever its collector line says", async () => {
    // A small lead (0.02), under the option that only orders: a real card would wait for the line.
    look.scores = { "p-old": 0.52, "p-mid": 0.5, "p-new": 0.2 };
    // A proxy's line naming another printing exactly: never weighed.
    look.line = "145 C WOC EN";
    const accepted = scanner({ autoAdd: true, finish: "proxy" });
    await scanPhoto("look-v1");
    await until(() => (accepted.length ? accepted : null), "the proxy filed by itself");
    expect(accepted[0]).toMatchObject({ scryfall_id: "p-old" });
    const t = await until(() => timings[0], "the timing record");
    expect(t).toMatchObject({ outcome: "filed", printing: "art" });
  });

  // Bryan's proxies, 28 Nov 2026: a promo or memorabilia twin won the look by a whisker.
  it("settles the plainest printing near the look's best, and keeps to the border it reads", async () => {
    listed.printings = [{ ...printings[0]!, set_type: "promo", promo_types: ["prerelease"] }, { ...printings[1]!, set_type: "commander" }, { ...printings[2]!, set_type: "memorabilia", border_color: "white" }];
    listed.art = "ill-proxy-plain";
    look.scores = { "p-new": 0.55, "p-mid": 0.5, "p-old": 0.53 };
    const accepted = scanner({ autoAdd: true, finish: "proxy" });
    await scanPhoto("look-v1");
    await until(() => (accepted.length ? accepted : null), "the proxy filed by itself");
    expect(accepted[0]).toMatchObject({ scryfall_id: "p-mid" });
  });

  it("keeps to the border a proxy's edge reads, by most of its sides", async () => {
    listed.printings = printings.map((p) => ({ ...p, set_type: "commander", border_color: p.scryfall_id === "p-new" ? "white" : "black" }));
    listed.art = "ill-proxy-border";
    look.scores = { "p-new": 0.4, "p-mid": 0.6, "p-old": 0.55 };
    edge.proxy = "white";
    const accepted = scanner({ autoAdd: true, finish: "proxy" });
    await scanPhoto("look-v1");
    await until(() => (accepted.length ? accepted : null), "the proxy filed by itself");
    expect(accepted[0]).toMatchObject({ scryfall_id: "p-new" });
    const t = await until(() => timings[0], "the timing record");
    expect(t.detail).toMatchObject({ border: "white" });
  });

  it("settles the first in the list when the look scores none of them", async () => {
    look.scores = {};
    const accepted = scanner({ autoAdd: true, finish: "proxy" });
    await scanPhoto("look-v1");
    await until(() => (accepted.length ? accepted : null), "the proxy filed by itself");
    expect(accepted[0]).toMatchObject({ scryfall_id: "p-new" });
  });

  it("settles the first in the list with the look off", async () => {
    saveModel("look", "off");
    look.loaded = "loading";
    const accepted = scanner({ autoAdd: true, finish: "proxy" });
    await scanPhoto("off");
    await until(() => (accepted.length ? accepted : null), "the proxy filed by itself");
    expect(accepted[0]).toMatchObject({ scryfall_id: "p-new" });
    expect(look.asked).toEqual([]);
  });

  it("settles by art when the finish is made Proxy after the look ended, and unsettles when made Regular again", async () => {
    look.scores = { "p-old": 0.52, "p-mid": 0.5, "p-new": 0.2 };
    const accepted: ScanCandidate[] = [];
    const render = (finish: "nonfoil" | "proxy") =>
      act(() =>
        root.render(
          <ScannerView
            finish={finish}
            onAccept={async (c) => {
              accepted.push(c);
              return true;
            }}
          />,
        ),
      );
    render("nonfoil");
    await scanPhoto("look-v1");
    await until(() => (order()[0] === "C19" ? true : null), "the look's order");
    await wait(60);
    expect(document.querySelector(".scan-printing.is-chosen")).toBeNull();
    render("proxy");
    // Settled: the list closes on C19.
    await until(() => (order().length === 0 && document.body.textContent?.includes("C19") ? true : null), "the proxy settled on C19");
    render("nonfoil");
    // Unsettled again: the list is back to pick from.
    await until(() => (order().length === 3 ? true : null), "the list again");
    expect(accepted).toEqual([]);
    // Picked now, and recorded as picked, not as the art's settle (Codex review of #225).
    const options = document.querySelectorAll<HTMLElement>('[role="option"]');
    await click([...options].find((o) => o.textContent?.includes("WOC"))!);
    const t = await until(() => timings[0], "the timing record");
    expect(t).toMatchObject({ printing: "picked", detail: expect.objectContaining({ printing_before_real: "art" }) });
  });

  it("sets aside a printing its collector line settled when the finish is made Proxy, and settles it by its art", async () => {
    // The line proves WOC 145; the look likes C19 best.
    look.line = "0145 C\nWOC • EN";
    const accepted: ScanCandidate[] = [];
    const render = (finish: "nonfoil" | "proxy") =>
      act(() =>
        root.render(
          <ScannerView
            finish={finish}
            onAccept={async (c) => {
              accepted.push(c);
              return true;
            }}
          />,
        ),
      );
    render("nonfoil");
    await scanPhoto("look-v1");
    const add = () => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim().startsWith("Add") && !b.disabled);
    await until(() => (order().length === 0 && add() ? true : null), "the line's printing settled");
    render("proxy");
    // From the look's scores if it ended before the line settled, else from a fresh look.
    await wait(150);
    await click(add()!);
    await until(() => (accepted.length ? accepted : null), "the card filed");
    expect(accepted[0]).toMatchObject({ scryfall_id: "p-old" });
    // Its timing record counts the art's settle, and keeps the line's (Codex review of #225).
    const t = await until(() => timings[0], "the timing record");
    expect(t).toMatchObject({ printing: "art", detail: expect.objectContaining({ printing_before_proxy: "collector" }) });
  });

  it("brings back the printings a border read ruled out when the finish is made Proxy", async () => {
    // The edge reads white and only C19 is white-bordered: the border settles it, as a real card.
    edge.border = "white";
    listed.printings = printings.map((p) => ({ ...p, border_color: p.scryfall_id === "p-old" ? "white" : "black" }));
    listed.art = "ill-bordered";
    look.scores = { "p-old": 0.2, "p-mid": 0.9, "p-new": 0.5 };
    const accepted: ScanCandidate[] = [];
    const render = (finish: "nonfoil" | "proxy") =>
      act(() =>
        root.render(
          <ScannerView
            finish={finish}
            onAccept={async (c) => {
              accepted.push(c);
              return true;
            }}
          />,
        ),
      );
    render("nonfoil");
    await scanPhoto("look-v1");
    const add = () => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim().startsWith("Add") && !b.disabled);
    await until(() => (order().length === 0 && add() ? true : null), "the border's printing settled");
    render("proxy");
    // The look runs over all three again, and the closest (WOC) is settled by its art.
    await until(() => (look.asked.some((a) => a.candidates.length === 3) ? true : null), "a look over every printing");
    await wait(150);
    await click(add()!);
    await until(() => (accepted.length ? accepted : null), "the card filed");
    expect(accepted[0]).toMatchObject({ scryfall_id: "p-mid" });
  });

  it("looks again over every printing when the border had narrowed the list before the finish was made Proxy", async () => {
    // The edge reads white: WOC (black-bordered, the closest by look) is ruled out, two are left.
    edge.border = "white";
    listed.printings = printings.map((p) => ({ ...p, border_color: p.scryfall_id === "p-mid" ? "black" : "white" }));
    listed.art = "ill-narrowed";
    look.scores = { "p-old": 0.2, "p-mid": 0.9, "p-new": 0.5 };
    let release!: () => void;
    look.gate = new Promise((r) => (release = r));
    const accepted: ScanCandidate[] = [];
    const render = (finish: "nonfoil" | "proxy") =>
      act(() =>
        root.render(
          <ScannerView
            autoAdd
            finish={finish}
            onAccept={async (c) => {
              accepted.push(c);
              return true;
            }}
          />,
        ),
      );
    render("nonfoil");
    await scanPhoto("look-v1");
    await until(() => (look.asked.length === 1 ? true : null), "the look over the border's two");
    expect(look.asked[0]!.candidates.map((c) => c.id).sort()).toEqual(["p-new", "p-old"]);
    render("proxy");
    await until(() => (look.asked.length === 2 ? true : null), "a look over all three");
    expect(look.asked[1]!.candidates).toHaveLength(3);
    await act(async () => release());
    await until(() => (accepted.length ? accepted : null), "the proxy filed by itself");
    expect(accepted[0]).toMatchObject({ scryfall_id: "p-mid" });
  });

  it("with no look, a proxy made from a card its line settled takes the first in the server's order, not the line's", async () => {
    saveModel("look", "off");
    look.loaded = "loading";
    look.line = "0145 C\nWOC • EN";
    listed.art = "ill-no-look";
    const accepted: ScanCandidate[] = [];
    const render = (finish: "nonfoil" | "proxy") =>
      act(() =>
        root.render(
          <ScannerView
            finish={finish}
            onAccept={async (c) => {
              accepted.push(c);
              return true;
            }}
          />,
        ),
      );
    render("nonfoil");
    await scanPhoto("off");
    const add = () => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim().startsWith("Add") && !b.disabled);
    await until(() => (order().length === 0 && add() ? true : null), "the line's printing settled");
    render("proxy");
    await wait(100);
    await click(add()!);
    await until(() => (accepted.length ? accepted : null), "the card filed");
    expect(accepted[0]).toMatchObject({ scryfall_id: "p-new" });
  });

  it("doesn't settle a list the person touched when the finish is made Proxy", async () => {
    look.scores = { "p-old": 0.52, "p-mid": 0.5, "p-new": 0.2 };
    listed.art = "ill-touched";
    const accepted: ScanCandidate[] = [];
    const render = (finish: "nonfoil" | "proxy") =>
      act(() =>
        root.render(
          <ScannerView
            autoAdd
            finish={finish}
            onAccept={async (c) => {
              accepted.push(c);
              return true;
            }}
          />,
        ),
      );
    let release!: () => void;
    look.gate = new Promise((r) => (release = r));
    render("nonfoil");
    await scanPhoto("look-v1");
    await until(() => (order().length === 3 && look.asked.length ? true : null), "the printings");
    await act(async () => document.querySelector(".scan-printings")!.dispatchEvent(new Event("pointerdown", { bubbles: true })));
    await act(async () => release());
    await wait(60);
    render("proxy");
    await wait(150);
    expect(accepted).toEqual([]);
    expect(order()).toHaveLength(3);
  });

  it("reads a photo's collector line when a proxy's finish is made Regular again", async () => {
    look.scores = { "p-old": 0.52, "p-mid": 0.5, "p-new": 0.2 };
    look.line = "0145 C\nWOC • EN";
    listed.art = "ill-back-to-real";
    const accepted: ScanCandidate[] = [];
    const render = (finish: "nonfoil" | "proxy") =>
      act(() =>
        root.render(
          <ScannerView
            finish={finish}
            onAccept={async (c) => {
              accepted.push(c);
              return true;
            }}
          />,
        ),
      );
    render("proxy");
    await scanPhoto("look-v1");
    await until(() => (order().length === 0 && document.body.textContent?.includes("C19") ? true : null), "the proxy settled by its art");
    render("nonfoil");
    const add = () => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim().startsWith("Add") && !b.disabled);
    await until(() => (order().length === 0 && document.body.textContent?.includes("WOC") && add() ? true : null), "the line's printing settled");
    await click(add()!);
    await until(() => (accepted.length ? accepted : null), "the card filed");
    expect(accepted[0]).toMatchObject({ scryfall_id: "p-mid" });
  });

  it("reads a photo's collector line when the finish is made Regular before its art settled it", async () => {
    look.scores = { "p-old": 0.52, "p-mid": 0.5, "p-new": 0.2 };
    look.line = "0145 C\nWOC • EN";
    listed.art = "ill-before-art";
    let release!: () => void;
    look.gate = new Promise((r) => (release = r));
    const accepted: ScanCandidate[] = [];
    const render = (finish: "nonfoil" | "proxy") =>
      act(() =>
        root.render(
          <ScannerView
            finish={finish}
            onAccept={async (c) => {
              accepted.push(c);
              return true;
            }}
          />,
        ),
      );
    render("proxy");
    await scanPhoto("look-v1");
    await until(() => (look.asked.length ? true : null), "the proxy's look");
    render("nonfoil");
    await act(async () => release());
    const add = () => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim().startsWith("Add") && !b.disabled);
    await until(() => (order().length === 0 && document.body.textContent?.includes("WOC") && add() ? true : null), "the line's printing settled");
    await click(add()!);
    await until(() => (accepted.length ? accepted : null), "the card filed");
    expect(accepted[0]).toMatchObject({ scryfall_id: "p-mid" });
  });

  it("names a proxy photo from art a little off (0.61, leading by 0.2), which a real card's photo isn't named by", async () => {
    listed.score = 0.61;
    listed.rival = 0.41;
    listed.art = "ill-proxy-photo";
    const accepted = scanner({ autoAdd: true, finish: "proxy" });
    await scanPhoto("look-v1");
    await until(() => (accepted.length ? accepted : null), "the proxy filed by itself");
    expect(accepted[0]).toMatchObject({ name: "Arcane Signet" });
  });

  it("a real card with the same small lead isn't settled by look", async () => {
    look.scores = { "p-old": 0.52, "p-mid": 0.5, "p-new": 0.2 };
    const accepted = scanner({ autoAdd: true });
    await scanPhoto("look-v1");
    await until(() => (order()[0] === "C19" ? true : null), "the look's order");
    await wait(60);
    expect(accepted).toEqual([]);
  });
});

describe("the picker's scroll", () => {
  it("brings the look's closest into view once the look has ordered the list", async () => {
    const offset = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetLeft");
    Object.defineProperty(HTMLElement.prototype, "offsetLeft", { configurable: true, get(this: HTMLElement) { return this.classList.contains("is-look") ? 316 : 0; } });
    const scrolled: number[] = [];
    HTMLElement.prototype.scrollTo = function (this: HTMLElement, o?: ScrollToOptions | number) {
      if (this.classList.contains("scan-printings") && typeof o === "object") scrolled.push(o.left ?? 0);
    } as typeof HTMLElement.prototype.scrollTo;
    try {
      scanner({ autoAdd: true });
      await scanPhoto("look-v1");
      await until(() => (scrolled.includes(300) ? true : null), "the list scrolled to its closest");
    } finally {
      if (offset) Object.defineProperty(HTMLElement.prototype, "offsetLeft", offset);
      delete (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo;
    }
  });
});

describe("old cards (docs/scanner.md, \"Old cards\")", () => {
  const why = async () => {
    const help = document.querySelector<HTMLButtonElement>('[aria-label="Help: how it was found"]');
    if (!help) return "";
    if (help.getAttribute("aria-expanded") !== "true") await click(help);
    return document.querySelector(".help-pop-body")?.textContent ?? "";
  };

  it("doesn't read the collector line when no printing carries a number, and leaves the list in the look's order", async () => {
    // Another artwork, so the printings aren't the ones cached for it by earlier tests.
    listed.art = "ill-old";
    listed.printings = [printing("p-new", "2ed", "84", "1993-12-01"), printing("p-mid", "leb", "84", "1993-10-04"), printing("p-old", "lea", "83", "1993-08-05")];
    look.line = "ILLUS AMY WEBER";
    const accepted = scanner({ autoAdd: true });
    await scanPhoto("look-v1");
    await until(() => (order()[0] === "LEA" ? true : null), "the look's order");
    await wait(100);
    expect(await why()).toContain("before cards carried collector numbers");
    expect(look.reads).toBe(0);
    expect(button("Read the collector number up close")).toBeUndefined();
    expect(accepted).toEqual([]);
  });

  it("goes on as before when one of them carries a number", async () => {
    listed.art = "ill-mixed";
    listed.printings = [printing("p-new", "30a", "380", "2022-11-28"), printing("p-mid", "leb", "84", "1993-10-04"), printing("p-old", "lea", "83", "1993-08-05")];
    scanner({ autoAdd: true });
    await scanPhoto("look-v1");
    await until(() => (order().length === 3 ? true : null), "the printings");
    await wait(100);
    expect(await why()).not.toContain("before cards carried collector numbers");
  });
});

// Bryan, 29 Nov 2026: "a scanning mode that does not care about exact printing but just tries to get
// close like the other proxy ones". A real card, filed in its finish, settled as a proxy is.
describe("Fast printing (Scan settings)", () => {
  it("files a real card under the plainest printing near the look's best without reading its line", async () => {
    localStorage.setItem("yama.scan.fastPrinting", "1");
    listed.printings = [{ ...printings[0]!, set_type: "promo", promo_types: ["prerelease"] }, { ...printings[1]!, set_type: "commander" }, { ...printings[2]!, set_type: "commander" }];
    listed.art = "ill-fast-plain";
    look.scores = { "p-new": 0.55, "p-mid": 0.5, "p-old": 0.3 };
    // A line naming another printing exactly: never read.
    look.line = "236 C C19 EN";
    const accepted = scanner({ autoAdd: true, finish: "nonfoil" });
    await scanPhoto("look-v1");
    await until(() => (accepted.length ? accepted : null), "the card filed by itself");
    expect(accepted[0]).toMatchObject({ scryfall_id: "p-mid" });
    expect(accepted[0]!.finish).not.toBe("proxy");
    expect(look.reads).toBe(0);
    const t = await until(() => timings[0], "the timing record");
    expect(t).toMatchObject({ outcome: "filed", printing: "art" });
    expect(t.detail).toMatchObject({ printing_mode: "fast", look_top_frame: "regular", filed_frame: "regular" });
  });

  it("keeps to the border a real card's edge plainly shows", async () => {
    localStorage.setItem("yama.scan.fastPrinting", "1");
    listed.printings = printings.map((p) => ({ ...p, set_type: "commander", border_color: p.scryfall_id === "p-old" ? "white" : "black" }));
    listed.art = "ill-fast-border";
    look.scores = { "p-new": 0.6, "p-mid": 0.55, "p-old": 0.4 };
    edge.border = "white";
    const accepted = scanner({ autoAdd: true, finish: "nonfoil" });
    await scanPhoto("look-v1");
    await until(() => (accepted.length ? accepted : null), "the card filed by itself");
    expect(accepted[0]).toMatchObject({ scryfall_id: "p-old" });
  });

  // Gemini review, 29 Nov 2026: only the person can say which picture theirs is.
  it("still shows the picker when the printings don't share one art", async () => {
    localStorage.setItem("yama.scan.fastPrinting", "1");
    listed.art = "ill-fast-mixed";
    listed.sameArt = false;
    const accepted = scanner({ autoAdd: true, finish: "nonfoil" });
    await scanPhoto("look-v1");
    await until(() => (order().length === 3 ? true : null), "the picker");
    await wait(100);
    expect(accepted).toEqual([]);
  });

  it("opens the picker on Wrong printing rather than settling again", async () => {
    localStorage.setItem("yama.scan.fastPrinting", "1");
    listed.art = "ill-fast-wrong";
    // Its border settles it (the only white one); Wrong printing lists every printing again, with
    // no look to run.
    listed.printings = printings.map((p) => ({ ...p, border_color: p.scryfall_id === "p-old" ? "white" : "black" }));
    edge.border = "white";
    saveModel("look", "off");
    look.loaded = "loading";
    const accepted = scanner({ finish: "nonfoil" });
    await scanPhoto("off");
    await click(await until(() => button("More"), "More"));
    await click(await until(() => button("Wrong printing"), "Wrong printing"));
    await until(() => document.querySelector(".scan-misread"), "the misread mark");
    await until(() => (order().length === 3 ? true : null), "the picker");
    await wait(100);
    expect(document.querySelector(".scan-printing.is-chosen")).toBeNull();
    expect(accepted).toEqual([]);
  });

  it("is off by default: the same card waits for its line under the look that only orders", async () => {
    listed.art = "ill-fast-off";
    look.scores = { "p-old": 0.52, "p-mid": 0.5, "p-new": 0.2 };
    const accepted = scanner({ autoAdd: true, finish: "nonfoil" });
    await scanPhoto("look-v1");
    await until(() => (look.reads > 0 ? true : null), "the collector line read");
    await wait(200);
    expect(accepted).toEqual([]);
  });

  // Bryan, 29 Nov 2026: "the first time someone scans they should be prompted if they want exact or fast mode".
  it("asks exact or fast on the first scan, reads nothing until answered, and remembers the answer", async () => {
    listed.art = "ill-fast-ask";
    look.scores = { "p-new": 0.55, "p-mid": 0.5, "p-old": 0.3 };
    const accepted = scanner({ autoAdd: true, finish: "nonfoil", askPrinting: true });
    await until(() => button("Fast"), "the question");
    expect(document.body.textContent).toContain("Exact or fast printings?");
    click(button("Fast")!);
    expect(localStorage.getItem("yama.scan.fastPrinting")).toBe("1");
    expect(button("Fast")).toBeUndefined();
    await scanPhoto("look-v1");
    await until(() => (accepted.length ? accepted : null), "the card filed by itself");
    expect(accepted[0]).toMatchObject({ scryfall_id: "p-new" });
    expect(look.reads).toBe(0);
  });

  it("doesn't ask once chosen, nor where the host doesn't ask, nor for a deck or box check", async () => {
    scanner({ finish: "nonfoil" });
    await wait(100);
    expect(button("Fast")).toBeUndefined();
    act(() => root.unmount());
    root = createRoot(host);
    scanner({ identityOnly: true, askPrinting: true });
    await wait(100);
    expect(button("Fast")).toBeUndefined();
    act(() => root.unmount());
    root = createRoot(host);
    localStorage.setItem("yama.scan.fastPrinting", "0");
    scanner({ finish: "nonfoil", askPrinting: true });
    await wait(100);
    expect(button("Fast")).toBeUndefined();
  });

  it("never applies to a one-card rescan, which reads the printing exactly", async () => {
    localStorage.setItem("yama.scan.fastPrinting", "1");
    listed.art = "ill-fast-single";
    look.scores = { "p-old": 0.52, "p-mid": 0.5, "p-new": 0.2 };
    const accepted: ScanCandidate[] = [];
    act(() => root.render(<ScannerView single autoAdd finish="nonfoil" onAccept={async (c) => (accepted.push(c), true)} />));
    await scanPhoto("look-v1");
    await until(() => (look.reads > 0 ? true : null), "the collector line read");
    await wait(100);
    expect(accepted).toEqual([]);
  });

  it("closing the question means Exact", async () => {
    scanner({ finish: "nonfoil", askPrinting: true });
    await until(() => button("Fast"), "the question");
    const close = document.querySelector<HTMLElement>('[aria-label="Close"]') ?? button("Close");
    click(close!);
    expect(localStorage.getItem("yama.scan.fastPrinting")).toBe("0");
  });
});
