// @vitest-environment jsdom
// MPC proxies on the scanner (docs/plans/proxy-scanning.md; review of #285), from "Use a photo"
// with the recognizer and the text reader faked as in ScannerView.later.test.tsx:
// - With the finish at Regular and Keep adding, a real card whose art is the same as an MPC image the
//   person printed is filed as the real card, its printing read from its collector line; an MPC face
//   whose art no real printing has is filed as a proxy.
// - A collector line naming another artwork's printing settles nothing, however early one exact crop
//   reads it (Card first's rows too), and a stamp read with it never lets it through.
// - A card back known surely by its art is said before a strong runner-up card's art is accepted.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Printing } from "../api";
import type { ArtRecognizer, BundleInfo, LookDone } from "./artClient";
import type { Provisional } from "./later";
import { setDiagnosticsOn } from "./diagnostics";
import { saveModel } from "./models";
import { scannedPrinting } from "../pages/PrintingFixes";
import type { ScanCandidate } from "./types";

const V = "gallery-20261106T183001884398Z";
const printing = (id: string, set: string, number: string, released: string, extra: Partial<Printing> = {}): Printing => ({
  scryfall_id: id, oracle_id: "o", name: "Arcane Signet", set_code: set, set_name: `Set ${set.toUpperCase()}`, collector_number: number, lang: "en",
  rarity: "common", finishes: ["nonfoil"], released_at: released, image_normal: `https://cards.scryfall.io/normal/front/${id}.jpg`, image_small: null, back_image_normal: null, artist: null,
  price_date: "2026-11-20", usd: null, usd_foil: null, usd_etched: null, eur: null, eur_foil: null, ...extra,
});

/** The photo's card as the gallery knows it. */
const signet = (score: number) => ({ index: 4, id: "p-new", name: "Arcane Signet", set: "eoc", number: "101", illustrationId: `ill-signet-${state.ill}`, layout: "normal", printings: 3, score });
const state = vi.hoisted(() => ({
  printings: [] as unknown[],
  line: "",
  /** Collector-line reads given before `line`, one per read (a crop that missed the line). */
  lineSeq: [] as string[],
  /** Once `lineSeq` is used up, the reader never answers again. */
  hangAfterSeq: false,
  /** The finish mark the shape reader (mark.ts) sees on every strip. */
  glyph: null as "foil" | "nonfoil" | null,
  /** Holds the text reader's reads back while set. */
  ocrGate: null as Promise<void> | null,
  timings: [] as Record<string, unknown>[],
  samples: [] as { label_scryfall_id?: string; kind: string }[],
  /** Draw a black-bordered card on a light table in the photo's view of the card. */
  drawCard: false,
  /** The artwork matched: one per test, as printings.ts keeps each artwork's printings for the session. */
  ill: 0,
  /** Whether the printings share the art (false: a card's every printing, as for a title read). */
  sameArt: true,
  /** The look model loaded, and the scores the faked look gives. */
  look: "off",
  scores: {} as Record<string, number>,
  /** What the recognizer reads in the photo: its matches, and a card back known by its art. */
  matches: null as unknown[] | null,
  mpcBack: null as unknown,
  /** The standard back's colour test fires on the photo's card too. */
  standardBack: false,
  /** The printings each set holds, for the proxy cues (`/api/scan/set`). */
  sets: {} as Record<string, unknown[]>,
  /** Calls to setGlobalMpc(on) from ScannerView. */
  globalMpcCalls: [] as boolean[],
  /** What a title read gives (the text reader's line reads), when set; the card names it knows. */
  title: null as string | null,
  names: [] as string[],
  /** Optional gates to hold in-flight printingOptions / identify calls open across finish changes. */
  printingsGate: null as ((path: string) => Promise<void>) | null,
  identifyGate: null as Promise<void> | null,
  identifyStarted: 0,
}));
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
vi.mock("../api", async (original) => ({
  ...(await original<typeof import("../api")>()),
  api: (path: string, opts?: { json?: unknown }) => {
    if (path === "/api/scan/bundle?can=cuts,settle,whole224") return Promise.resolve(bundle());
    if (path.startsWith("/api/scan/printings")) {
      const gate = state.printingsGate?.(path);
      return Promise.resolve(gate).then(() => ({ same_art: state.sameArt, printings: state.printings }));
    }
    if (path === "/api/scan/diagnostics/timings") {
      state.timings.push(opts?.json as Record<string, unknown>);
      return Promise.resolve({ id: "t" });
    }
    if (path.startsWith("/api/scan/diagnostics")) return Promise.resolve({ count: 0, bytes: 0, keep: 200 });
    if (path.startsWith("/api/scan/set?code=")) {
      const code = decodeURIComponent(path.split("=")[1]!);
      return state.sets[code] ? Promise.resolve({ code, name: code, printings: state.sets[code] }) : Promise.reject(new Error("no such set"));
    }
    return Promise.reject(new Error(`offline: ${path}`));
  },
}));
// Each card's scan photo (samples.ts, ScanPhoto): its labels, as given.
vi.mock("./samples", async (original) => ({
  ...(await original<typeof import("./samples")>()),
  ScanPhoto: class {
    constructor(readonly shot: unknown) {}
    get labelled() {
      return false;
    }
    label(label: { label_scryfall_id?: string; kind: string }) {
      state.samples.push(label);
    }
    letGo() {
      state.samples.push({ kind: "unconfirmed" });
    }
  },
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
        return state.look;
      },
      useLook: async (o) => void (state.look = o?.id ?? "off"),
      lookAt: async (_index, candidates, onScore) => {
        let scored = 0;
        for (const c of candidates)
          if (state.scores[c.id] !== undefined) {
            onScore(c.id, state.scores[c.id]!);
            scored += 1;
          }
        return { model: "m", frames: 1, queryMs: 1, scored, cached: 0, fetchMs: 1, decodeMs: 1, embedMs: 1, ms: 1 } satisfies LookDone;
      },
      keepLook: async () => [],
      // The photo: a card in the middle, its art shared by the printings.
      identify: async () => {
        state.identifyStarted += 1;
        await state.identifyGate;
        return {
          quad: [[100, 100], [400, 100], [400, 520], [100, 520]],
          upright: 1,
          matches: (state.matches ?? [signet(0.93)]) as never,
          ...(state.mpcBack ? { mpcBack: state.mpcBack as never } : {}),
          ...(state.standardBack ? { back: true } : {}),
          timings: { detectMs: 1, embedMs: 1, totalMs: 2 },
        };
      },
      locate: () => new Promise(() => undefined),
      matchAt: () => new Promise(() => undefined),
      reset: () => undefined,
      setPool: async () => -1,
      setGlobalMpc: (on) => void state.globalMpcCalls.push(on),
      dispose: () => undefined,
    };
    return r;
  },
}));
vi.mock("./serverCatalog", () => ({ createServerCatalog: async () => ({ hasSet: () => false, lookup: async () => null, names: () => state.names }) }));
vi.mock("./ocrEngine", async (original) => ({
  ...(await original<typeof import("./ocrEngine")>()),
  createScannerOcr: async () => ({
    engine: "tesseract",
    read: async (_img: unknown, o?: { mode?: string }) => {
      await state.ocrGate;
      if (o?.mode === "line" && state.title != null) return { text: state.title, confidence: 95 };
      if (!state.lineSeq.length && state.hangAfterSeq) await new Promise(() => undefined);
      const text = state.lineSeq.length ? state.lineSeq.shift()! : state.line;
      return { text, confidence: text ? 0.9 : 0 };
    },
    terminate: async () => undefined,
  }),
}));
vi.mock("./mark", async (original) => ({ ...(await original<typeof import("./mark")>()), readMarkGlyph: () => ({ mark: state.glyph }) }));
vi.mock("./sounds", async (original) => ({ ...(await original<typeof import("./sounds")>()), playScanSound: () => undefined, playPriceSound: () => undefined }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollIntoView ??= () => undefined;
vi.stubGlobal("Worker", class {});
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
/**
 * The photo's view of the card (`around` in ScannerView: the card's quad padded by 8%, 368 × 488):
 * with `drawCard`, a light table, a black border 3.5% of the card's width, and art inside.
 */
function view(w: number, h: number): Uint8ClampedArray {
  const data = new Uint8ClampedArray(w * h * 4);
  if (!state.drawCard || w !== 368 || h !== 488) return data;
  const [x0, y0, x1, y1] = [34, 34, 334, 454];
  const bw = 0.035 * (x1 - x0);
  for (let j = 0; j < h; j++)
    for (let i = 0; i < w; i++) {
      const card = i >= x0 && i < x1 && j >= y0 && j < y1;
      const art = i >= x0 + bw && i < x1 - bw && j >= y0 + bw && j < y1 - bw;
      const c = !card ? [205, 205, 200] : art ? [(i * 37) % 255, (j * 71) % 255, ((i + j) * 5) % 255] : [16, 16, 18];
      data.set([...c, 255], (j * w + i) * 4);
    }
  return data;
}
HTMLCanvasElement.prototype.getContext = function () {
  return {
    drawImage: () => undefined,
    getImageData: (_x: number, _y: number, w: number, h: number) => ({ width: w, height: h, data: view(w, h) }),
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
  state.printings = [printing("p-new", "eoc", "101", "2025-08-01"), printing("p-mid", "woc", "145", "2023-09-08"), printing("p-old", "c19", "236", "2019-08-23")];
  state.line = "";
  state.glyph = null;
  state.lineSeq = [];
  state.hangAfterSeq = false;
  state.ocrGate = null;
  state.timings.length = 0;
  state.samples.length = 0;
  state.drawCard = false;
  state.ill += 1;
  state.sameArt = true;
  state.look = "off";
  state.scores = {};
  state.matches = null;
  state.mpcBack = null;
  state.standardBack = false;
  state.sets = {};
  state.title = null;
  state.names = [];
  state.printingsGate = null;
  state.identifyGate = null;
  state.identifyStarted = 0;
  setDiagnosticsOn(true);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  setDiagnosticsOn(false);
  localStorage.clear();
});

const wait = (ms: number) => act(() => new Promise((r) => setTimeout(r, ms)));
async function until<T>(get: () => T | null | undefined | false, what: string): Promise<T> {
  for (let i = 0; i < 150; i += 1) {
    const v = get();
    if (v) return v;
    await wait(20);
  }
  throw new Error(`never saw ${what}`);
}
const button = (name: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === name);
const click = (el: HTMLElement) => act(() => el.click());
async function scanPhoto() {
  const input = await until(() => document.querySelector<HTMLInputElement>(".scan-photo-input"), "the photo input");
  // The recognizer has loaded (its settings line says so) before the photo is read.
  await wait(30);
  Object.defineProperty(input, "files", { configurable: true, value: [new File(["photo"], "card.jpg", { type: "image/jpeg" })] });
  await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
}
function scanner(props: { autoAdd?: boolean; withRows?: boolean; foilBySheen?: boolean; finish?: "nonfoil" | "proxy" } = {}) {
  const accepted: ScanCandidate[] = [];
  const rows: Provisional[] = [];
  act(() =>
    root.render(
      <ScannerView
        autoAdd={props.autoAdd}
        foilBySheen={props.foilBySheen}
        finish={props.finish}
        onProxyFinish={() => undefined}
        onAccept={async (c) => {
          accepted.push(c);
          return true;
        }}
        onUndo={async () => undefined}
        onProvisional={props.withRows === false ? undefined : (row) => void rows.push(row)}
      />,
    ),
  );
  return { accepted, rows };
}

/** An MPC face from the person's own print projects: Arcane Signet's, filed as its newest printing. */
const mpcFace = (score: number, genuine: number) => ({
  index: 10_000_000, id: "p-new", name: "Arcane Signet", set: "eoc", number: "101", illustrationId: null, layout: "normal", printings: 1, score, genuine,
  mpc: { driveId: "1Mpc0000000000000000000000000000", kind: "card", name: "Arcane Signet", source: "Chilli", tags: [] },
});

describe("an MPC face the person printed, with the finish at Regular and Keep adding", () => {
  it("files a real card with the same art as itself, its printing read from its collector line, never as a proxy", async () => {
    // The personal MPC image scores a hair over the gallery's own art of the card: the same art.
    state.matches = [mpcFace(0.95, 0.93), signet(0.93)];
    state.line = "0145 R\nWOC • EN";
    const { accepted } = scanner({ autoAdd: true, withRows: false });
    await scanPhoto();
    const c = await until(() => accepted[0], "the card filed");
    expect(c).toMatchObject({ name: "Arcane Signet", scryfall_id: "p-mid", set: "woc", number: "145" });
    expect(c.finish).not.toBe("proxy");
  });

  it("files an MPC face whose art no real printing has as a proxy, as the printing named for it", async () => {
    state.matches = [mpcFace(0.9, 0.4), { ...signet(0.4), index: 7, id: "q1", name: "Mind Stone", illustrationId: "ill-stone" }];
    state.line = "0145 R\nWOC • EN";
    const { accepted } = scanner({ autoAdd: true, withRows: false });
    await scanPhoto();
    const c = await until(() => accepted[0], "the proxy filed");
    expect(c).toMatchObject({ name: "Arcane Signet", scryfall_id: "p-new", finish: "proxy" });
  });
});

describe("a collector line naming another artwork's printing", () => {
  // WOC 145 is Arcane Signet with other art than the one found: a proxy printed with a real line.
  beforeEach(() => {
    state.sets = { woc: [{ name: "Arcane Signet", collector_number: "145", lang: "en", illustration_id: "ill-signet-other" }] };
  });

  it("settles no row of Card first, however early one exact crop reads it", async () => {
    localStorage.setItem("yama.scan.cardFirst", "1");
    state.line = "0145 R\nWOC • EN";
    const { rows } = scanner({ autoAdd: true });
    await scanPhoto();
    const row = await until(() => rows[0], "the provisional row");
    await wait(400);
    expect(row.state.how).not.toBe("collector");
    expect(row.state.phase).not.toBe("settled");
  });

  it("settles nothing on the sheet when a stamp is read with it, and asks", async () => {
    state.line = "0145 R\nWOC • EN NOT FOR SALE";
    const { accepted } = scanner({ autoAdd: true, withRows: false });
    await scanPhoto();
    await until(() => document.body.textContent?.includes("This might be a proxy"), "the proxy question");
    await wait(300);
    expect(accepted).toEqual([]);
    expect(document.querySelector(".scan-result")).not.toBeNull();
  });

  it("is no cue when the line is the found artwork's own printing: it settles", async () => {
    // (Another set than the tests above: the scanner keeps each set's printings for the session.)
    state.printings = [printing("p-new", "eoc", "101", "2025-08-01"), printing("p-m3c", "m3c", "283", "2024-06-14"), printing("p-old", "c19", "236", "2019-08-23")];
    state.sets = { m3c: [{ name: "Arcane Signet", collector_number: "283", lang: "en", illustration_id: `ill-signet-${state.ill}` }] };
    state.line = "0283 C\nM3C • EN";
    const { accepted } = scanner({ autoAdd: true, withRows: false });
    await scanPhoto();
    const c = await until(() => accepted[0], "the card filed");
    expect(c).toMatchObject({ scryfall_id: "p-m3c" });
  });
});

describe("a card back known surely by its art, in a photo", () => {
  it("is said, and no card is named, even with a strong card match second", async () => {
    state.matches = [signet(0.86)];
    state.mpcBack = { driveId: "1Back000000000000000000000000000", name: "Proxy back", source: "JuxT", score: 0.95 };
    const { accepted } = scanner({ autoAdd: true, withRows: false });
    await scanPhoto();
    // (No camera here: the sheet says it, and offers Proxy for the pile.)
    await until(() => document.body.textContent?.includes("That's an MPC proxy's card back"), "the MPC back said");
    await wait(200);
    expect(accepted).toEqual([]);
    expect(document.querySelector(".scan-result")).toBeNull();
    expect(document.body.textContent).toContain("File as proxies");
  });

  it("is said when the standard back's colour test fires on it too", async () => {
    state.matches = [signet(0.5)];
    state.mpcBack = { driveId: "1Back000000000000000000000000000", name: "Proxy back", source: "JuxT", score: 0.95 };
    state.standardBack = true;
    const { accepted } = scanner({ autoAdd: true, withRows: false });
    await scanPhoto();
    await until(() => document.body.textContent?.includes("That's an MPC proxy's card back"), "the MPC back said");
    await wait(200);
    expect(accepted).toEqual([]);
    expect(document.body.textContent).toContain("File as proxies");
  });
});

describe("a stamp the text reader read with the card's title, its line giving no set or number", () => {
  it("is kept on the card: the sheet asks, and Keep adding waits, when its printing then settles cleanly", async () => {
    // Art the scanner doesn't know; the title reads Arcane Signet and the collector line only NOT FOR SALE.
    state.matches = [];
    state.names = ["Arcane Signet"];
    state.title = "Arcane Signet";
    state.line = "NOT FOR SALE";
    // One printing: its printing settles without any line to read (the only one).
    state.printings = [printing("p-new", "eoc", "101", "2025-08-01")];
    state.sameArt = false;
    const { accepted } = scanner({ autoAdd: true, withRows: false });
    await scanPhoto();
    await until(() => document.querySelector(".scan-result"), "the card found");
    await until(() => document.body.textContent?.includes("This might be a proxy"), "the proxy question");
    expect(document.body.textContent).toContain("NOT FOR SALE");
    await wait(300);
    expect(accepted).toEqual([]);
    // Filed as a proxy when the person says so.
    await click(button("File as a proxy")!);
    const c = await until(() => accepted[0], "the proxy filed");
    expect(c).toMatchObject({ name: "Arcane Signet", finish: "proxy" });
  });
});

describe("Card first with a stamped collector line (review of #285)", () => {
  it("never auto-saves when a valid set/number also reads NOT FOR SALE; holds in pick with proxyCue", async () => {
    localStorage.setItem("yama.scan.cardFirst", "1");
    state.printings = [printing("p-new", "eoc", "101", "2025-08-01"), printing("p-blb", "blb", "11", "2024-08-02"), printing("p-old", "c19", "236", "2019-08-23")];
    state.sets = { blb: [{ name: "Arcane Signet", collector_number: "11", lang: "en", illustration_id: `ill-signet-${state.ill}` }] };
    state.line = "0011 R\nBLB • EN NOT FOR SALE";
    const { accepted, rows } = scanner({ autoAdd: true });
    await scanPhoto();
    const row = await until(() => rows[0], "the provisional row");
    await until(() => row.state.phase === "pick" || null, "the row held for a finish decision");
    expect(row.state.proxyCue).toEqual({ kind: "stamp", text: "NOT FOR SALE" });
    expect(row.state.why).toContain("NOT FOR SALE");
    expect(row.state.options?.[0]?.scryfall_id).toBe("p-blb");
    await wait(200);
    expect(accepted).toEqual([]);
    // Picking "File as a proxy" files the matched printing with finish "proxy".
    act(() => void row.pick(row.state.options![0]!, true));
    expect(row.state.phase).toBe("settled");
    expect(row.state.filed?.finish).toBe("proxy");
    expect(row.state.filed?.scryfall_id).toBe("p-blb");
  });

  it("holds a text-reader result routed into Card first when its line reads PROXY with a valid set/number", async () => {
    localStorage.setItem("yama.scan.cardFirst", "1");
    state.printings = [
      printing("p-sol-new", "eoc", "101", "2025-08-01", { name: "Sol Ring" }),
      printing("p-dsk", "dsk", "11", "2024-09-27", { name: "Sol Ring" }),
      printing("p-sol-old", "c19", "236", "2019-08-23", { name: "Sol Ring" }),
    ];
    state.sets = { dsk: [{ name: "Sol Ring", collector_number: "11", lang: "en", illustration_id: `ill-sol-${state.ill}` }] };
    state.matches = [];
    state.names = ["Sol Ring"];
    state.title = "Sol Ring";
    state.line = "0011 R\nDSK • EN PROXY";
    const { accepted, rows } = scanner({ autoAdd: true });
    await scanPhoto();
    const row = await until(() => rows[0], "the text-reader provisional row");
    await until(() => row.state.phase === "pick" || null, "the text-reader row held for a finish decision");
    expect(row.state.proxyCue).toEqual({ kind: "stamp", text: "PROXY" });
    expect(row.state.options?.[0]?.scryfall_id).toBe("p-dsk");
    await wait(200);
    expect(accepted).toEqual([]);
  });
});

describe("single-printing proxy stamps on both sheet finish-mark and Card first paths (review of #285)", () => {
  it("keeps a NOT FOR SALE stamp on the sheet when Foil by its sheen reads the finish mark on one printing", async () => {
    await notForSaleOnSheet();
  });

  it("still reads the line for a NOT FOR SALE stamp when the mark's shape was read first (Codex review of #318)", async () => {
    state.glyph = "nonfoil";
    await notForSaleOnSheet();
  });

  it("keeps a stamp read on a first crop when the reader then hangs, with the mark's shape read (Codex re-check of #318)", async () => {
    state.glyph = "nonfoil";
    state.lineSeq = ["0227 C\nNOT FOR SALE"];
    state.hangAfterSeq = true;
    await notForSaleOnSheet();
  });

  it("reads on to the stamp's line after a crop that read only the number, with the mark's shape read (Codex re-check of #318)", async () => {
    state.glyph = "nonfoil";
    state.lineSeq = ["C 0227"];
    await notForSaleOnSheet();
  });

  const notForSaleOnSheet = async () => {
    const solo = (score: number) => ({ index: 40, id: "p-fdn", name: "Llanowar Elves", set: "fdn", number: "227", illustrationId: `ill-elves-${state.ill}`, layout: "normal", printings: 1, score });
    state.matches = [solo(0.94)];
    state.printings = [printing("p-fdn", "fdn", "227", "2024-11-15", { name: "Llanowar Elves", finishes: ["nonfoil", "foil"] })];
    state.sets = { fdn: [{ name: "Llanowar Elves", collector_number: "227", lang: "en", illustration_id: `ill-elves-${state.ill}` }] };
    state.line = "0227 C\nFDN • EN NOT FOR SALE";
    const { accepted } = scanner({ autoAdd: true, withRows: false, foilBySheen: true });
    await scanPhoto();
    await until(() => document.body.textContent?.includes("This might be a proxy"), "the sheet proxy question from marker reads");
    await wait(200);
    expect(accepted).toEqual([]);
  };

  it("holds a Card first single-printing nonfoil-only art scan in pick when its line reads PROXY", async () => {
    localStorage.setItem("yama.scan.cardFirst", "1");
    const solo = (score: number) => ({ index: 41, id: "p-inr", name: "Delver of Secrets", set: "inr", number: "60", illustrationId: `ill-inr-${state.ill}`, layout: "normal", printings: 1, score });
    state.matches = [solo(0.94)];
    state.printings = [printing("p-inr", "inr", "60", "2025-01-24", { name: "Delver of Secrets", finishes: ["nonfoil"] })];
    state.sets = { inr: [{ name: "Delver of Secrets", collector_number: "60", lang: "en", illustration_id: `ill-inr-${state.ill}` }] };
    state.line = "0060 C\nINR • EN PROXY";
    const { accepted, rows } = scanner({ autoAdd: true, foilBySheen: false });
    await scanPhoto();
    const row = await until(() => rows[0], "the Card first single-printing row");
    await until(() => row.state.phase === "pick" || null, "single-printing Card first row held for finish decision");
    expect(row.state.proxyCue).toEqual({ kind: "stamp", text: "PROXY" });
    expect(row.state.why).toContain("PROXY");
    await wait(200);
    expect(accepted).toEqual([]);
  });
});

describe("title-named proxies and custom/global MPC matches", () => {
  it("auto-settles a title-named proxy onto an ordinary black-bordered printing in proxy finish", async () => {
    state.matches = [];
    state.sameArt = false;
    state.names = ["Savannah"];
    state.title = "Savannah";
    state.printings = [
      printing("p-30a", "30a", "285", "2022-11-28", { name: "Savannah", set_type: "memorabilia", border_color: "black" }),
      printing("p-lea", "lea", "285", "1993-08-05", { name: "Savannah", set_type: "core", border_color: "black" }),
    ];

    const { accepted } = scanner({ finish: "proxy", autoAdd: true, withRows: false });
    await scanPhoto();
    await until(() => (accepted.length === 1 ? true : null), "title-named proxy auto-accepted");
    expect(accepted[0]).toMatchObject({ name: "Savannah", scryfall_id: "p-lea", set: "lea", inferredPrinting: true });
    expect(scannedPrinting(accepted[0]!)).toBeUndefined();
  });

  it("still opens the picker for real cards (even Fast printing) named only by title", async () => {
    state.matches = [];
    state.sameArt = false;
    state.names = ["Savannah"];
    state.title = "Savannah";
    state.printings = [
      printing("p-30a", "30a", "285", "2022-11-28", { name: "Savannah", set_type: "memorabilia", border_color: "black" }),
      printing("p-lea", "lea", "285", "1993-08-05", { name: "Savannah", set_type: "core", border_color: "black" }),
    ];
    localStorage.setItem("yama.scan.fastPrinting", "1");

    const real = scanner({ finish: "nonfoil", autoAdd: true, withRows: false });
    await scanPhoto();
    await until(() => document.body.textContent?.includes("Savannah: tap its printing") || null, "real card waiting on picker");
    await wait(150);
    expect(real.accepted).toEqual([]);
  });

  it("renders custom and global MPC badges cleanly without broken external Drive URLs", async () => {
    state.printings = [printing("p-new", "eoc", "101", "2025-08-01")];
    state.matches = [
      {
        index: 10_000_001,
        id: "p-new",
        name: "Arcane Signet",
        set: "eoc",
        number: "101",
        illustrationId: null,
        layout: "normal",
        printings: 1,
        score: 0.91,
        genuine: -1,
        mpc: { driveId: "custom:custom1234", kind: "card", name: "Arcane Signet", source: "Ring of Fate", tags: ["Custom"] },
      },
    ];
    scanner({ finish: "proxy", autoAdd: false, withRows: false });
    await scanPhoto();
    const customLabel = await until(() => document.querySelector(".scan-mpc .dim")?.textContent ?? null, "custom proxy label");
    expect(customLabel).toContain("Custom proxy, Ring of Fate");
    expect(document.querySelector(".scan-mpc img[src*='mpcautofill']")).toBeNull();

    // Global MPC gallery hit (empty driveId): label shown cleanly, zero broken Drive <img>.
    state.ill += 1;
    state.matches = [
      {
        index: 20_000_002,
        id: "p-new",
        name: "Arcane Signet",
        set: "eoc",
        number: "101",
        illustrationId: null,
        layout: "normal",
        printings: 1,
        score: 0.91,
        genuine: -1,
        mpc: { driveId: "", kind: "card", name: "Arcane Signet", source: "", tags: [], global: true },
      },
    ];
    scanner({ finish: "proxy", autoAdd: false, withRows: false });
    await scanPhoto();
    const globalLabel = await until(() => {
      const els = [...document.querySelectorAll(".scan-mpc .dim")];
      return els.find((el) => el.textContent === "MPC proxy")?.textContent ?? null;
    }, "global MPC proxy label");
    expect(globalLabel).toBe("MPC proxy");
  });

  it("enables global MPC gallery only in Proxy finish and never files global hits as proxy outside Proxy finish", async () => {
    state.globalMpcCalls = [];
    state.printings = [printing("p-new", "eoc", "101", "2025-08-01")];
    state.sameArt = true;
    const globalHit = {
      index: 20_000_003,
      id: "p-new",
      name: "Arcane Signet",
      set: "eoc",
      number: "101",
      illustrationId: `ill-signet-${state.ill}`,
      layout: "normal",
      printings: 1,
      score: 0.91,
      genuine: 0.89,
      mpc: { driveId: "", kind: "card", name: "Arcane Signet", source: "", tags: [], global: true },
    };
    state.matches = [globalHit, signet(0.89)];
    const { accepted } = scanner({ finish: "nonfoil", autoAdd: true, withRows: false });
    await scanPhoto();
    await until(() => (accepted.length === 1 ? true : null), "non-proxy global match filed");
    expect(state.globalMpcCalls).toContain(false);
    expect(state.globalMpcCalls).not.toContain(true);
    expect(accepted[0]?.finish).not.toBe("proxy");

    // In Proxy finish, global MPC is enabled and files as proxy even without a genuine fallback.
    state.globalMpcCalls = [];
    state.ill += 1;
    state.matches = [{ ...globalHit, illustrationId: `ill-signet-${state.ill}`, genuine: 0.4 }];
    const proxyScan = scanner({ finish: "proxy", autoAdd: true, withRows: false });
    await scanPhoto();
    await until(() => (proxyScan.accepted.length === 1 ? true : null), "proxy global match filed");
    expect(state.globalMpcCalls).toContain(true);
    expect(proxyScan.accepted[0]?.finish).toBe("proxy");
  });

  it("drops the global MPC printing shortcut and asks for a printing when switching out of Proxy mode", async () => {
    state.printings = [
      printing("p-lp-1", "tmp", "294", "1997-10-14", { name: "Lotus Petal" }),
      printing("p-lp-2", "mb2", "226", "2024-08-02", { name: "Lotus Petal" }),
    ];
    state.sameArt = true;
    state.matches = [
      {
        index: 20_000_004,
        id: "p-lp-1",
        name: "Lotus Petal",
        set: "tmp",
        number: "294",
        illustrationId: `ill-lp-${state.ill}`,
        layout: "normal",
        printings: 2,
        score: 0.91,
        genuine: 0.4,
        mpc: { driveId: "", kind: "card", name: "Lotus Petal", source: "", tags: [], global: true },
      },
    ];
    scanner({ finish: "proxy", autoAdd: false, withRows: false });
    await scanPhoto();
    await until(() => document.querySelector(".scan-mpc .dim")?.textContent === "MPC proxy", "proxy global match on sheet");

    // Switching out of Proxy finish clears the inferred global shortcut and re-settles for a real printing.
    scanner({ finish: "nonfoil", autoAdd: false, withRows: false });
    await until(() => document.body.textContent?.includes("Lotus Petal: tap its printing") || null, "re-settled onto real card picker");
    expect(document.querySelector(".scan-mpc")).toBeNull();
  });

  it("drops an in-flight global MPC printing shortcut while printing options are still loading", async () => {
    state.printings = [
      printing("p-cm-1", "mrd", "152", "2003-10-02", { name: "Chrome Mox" }),
      printing("p-cm-2", "2xm", "240", "2020-08-07", { name: "Chrome Mox" }),
    ];
    state.sameArt = true;
    let releaseGlobal!: () => void;
    const globalWait = new Promise<void>((resolve) => {
      releaseGlobal = resolve;
    });
    state.printingsGate = (path) => (path.includes("id=") ? globalWait : Promise.resolve());
    state.matches = [
      {
        index: 20_000_005,
        id: "p-cm-1",
        name: "Chrome Mox",
        set: "mrd",
        number: "152",
        illustrationId: `ill-cm-${state.ill}`,
        layout: "normal",
        printings: 1,
        score: 0.91,
        genuine: 0.4,
        mpc: { driveId: "", kind: "card", name: "Chrome Mox", source: "", tags: [], global: true },
      },
    ];
    scanner({ finish: "proxy", autoAdd: false, withRows: false });
    await scanPhoto();
    await until(() => document.body.textContent?.includes("Chrome Mox") || null, "global card matched before printings arrive");

    scanner({ finish: "nonfoil", autoAdd: false, withRows: false });
    releaseGlobal();
    await until(() => document.body.textContent?.includes("Chrome Mox: tap its printing") || null, "re-settled onto real card picker");
    expect(document.querySelector(".scan-mpc")).toBeNull();
  });

  it("ignores an in-flight global MPC identify result that finishes after leaving Proxy mode", async () => {
    let releaseIdentify!: () => void;
    state.identifyGate = new Promise<void>((resolve) => {
      releaseIdentify = resolve;
    });
    state.matches = [
      {
        index: 20_000_006,
        id: "p-new",
        name: "Arcane Signet",
        set: "eoc",
        number: "101",
        illustrationId: `ill-signet-${state.ill}`,
        layout: "normal",
        printings: 1,
        score: 0.91,
        genuine: 0.4,
        mpc: { driveId: "", kind: "card", name: "Arcane Signet", source: "", tags: [], global: true },
      },
    ];
    const { accepted } = scanner({ finish: "proxy", autoAdd: true, withRows: false });
    await scanPhoto();
    await until(() => (state.identifyStarted > 0 ? true : null), "identify started");

    scanner({ finish: "nonfoil", autoAdd: true, withRows: false });
    await wait(30);
    await act(async () => {
      releaseIdentify();
    });
    await wait(50);
    expect(document.querySelector(".scan-mpc")).toBeNull();
    expect(accepted).toHaveLength(0);
  });
});
