// @vitest-environment jsdom
// Foil by its sheen, and Foil or Not foil after filing (Bryan, 23 Nov 2026: "Let's detect foils by
// the rainbow sheen ... it should be easier to switch between foil and not foil"). The camera and
// the recognizer are faked as in ScannerView.rescan.test.tsx; the recognizer says each frame's
// sheen (foil.ts), and Arcane Signet's printing comes in regular and foil.
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Printing } from "../api";
import type { ArtRecognizer, BundleInfo } from "./artClient";
import type { Provisional } from "./later";
import type { Quad, ScanCandidate } from "./types";

const V = "gallery-20261106T183001884398Z";
const printing = (id: string, set: string, number: string): Printing => ({
  scryfall_id: id, oracle_id: "o", name: "Arcane Signet", set_code: set, set_name: `Set ${set.toUpperCase()}`, collector_number: number, lang: "en",
  rarity: "common", finishes: ["nonfoil", "foil"], released_at: cam.released, image_normal: null, image_small: null, back_image_normal: null, artist: null,
  price_date: "2026-11-20", usd: 1, usd_foil: 3, full_art: cam.fullArt, promo_types: cam.promoTypes, usd_etched: null, eur: null, eur_foil: null,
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

/** What lies in view (Arcane Signet, or nothing), and its text box's sheen (foil.ts). */
const cam = vi.hoisted(() => ({ card: "signet" as "signet" | "weak" | "lookalike" | "titled" | "other" | "none", printings: 1, ill: 0, title: "", line: "", lineHangs: false, lineReads: 0, sheen: { spread: 2, hues: 0 } as { spread: number; hues: number; diagExcess?: number; diagAniso?: number }, fullArt: false, promoTypes: [] as string[], glyph: null as "foil" | "nonfoil" | null, released: "2024-01-01" }));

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
        const matches = cam.card === "signet" ? [{ ...signet(), score: 0.93 }] : cam.card === "weak" ? [{ ...signet(), score: 0.3 }] : cam.card === "lookalike" ? [{ ...other, score: 0.5 }, { ...signet(), score: 0.45 }] : cam.card === "titled" ? [{ ...other, score: 0.7 }, { ...signet(), score: 0.66 }] : cam.card === "other" ? [{ ...other, score: 0.9 }, { ...signet(), score: 0.4 }] : [];
        return { quad, upright: 1, matches, ...(quad ? { sheen: cam.sheen } : {}), timings: { detectMs: 1, embedMs: 1, totalMs: 2 } };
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
  // A title read gives `cam.title` (the card's name, read off it); the collector line gives `cam.line`
  // (or never answers, `lineHangs`).
  createScannerOcr: async () => ({
    engine: "tesseract",
    read: async (_img: unknown, o: { mode: string }) => {
      if (o.mode === "line") return cam.title ? { text: cam.title, confidence: 95 } : { text: "", confidence: 0 };
      cam.lineReads += 1;
      if (cam.lineHangs) return new Promise<never>(() => undefined);
      return { text: cam.line, confidence: cam.line ? 90 : 0 };
    },
    terminate: async () => undefined,
  }),
}));
// The mark's shape on the strip (mark.ts): what `cam.glyph` says (the canvas here draws nothing).
vi.mock("./mark", async (original) => ({ ...(await original<typeof import("./mark")>()), readMarkGlyph: () => ({ mark: cam.glyph }) }));
// Every view of the collector line is sharp enough to read: the canvas here draws nothing, so every
// strip would be turned away otherwise (quality.ts).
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
  Object.assign(cam, { card: "signet", printings: 1, ill: cam.ill + 1, title: "", line: "", lineHangs: false, lineReads: 0, sheen: { spread: 2, hues: 0 }, fullArt: false, promoTypes: [], glyph: null, released: "2024-01-01" });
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
const button = (name: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === name);
const click = (el: Element) => act(async () => void (el as HTMLElement).click());

function scan(o: { bySheen?: boolean; auto?: boolean; accepted: ScanCandidate[]; flipped: [ScanCandidate, string][]; rows?: Provisional[]; corrected?: ScanCandidate[] }) {
  act(() =>
    root.render(
      <ScannerView
        autoAdd={o.auto ?? true}
        foilBySheen={o.bySheen ?? true}
        onAccept={async (c) => {
          o.accepted.push(c);
          return true;
        }}
        onUndo={async () => undefined}
        {...(o.corrected
          ? {
              onCorrect: async (_: ScanCandidate, to: ScanCandidate) => {
                o.corrected!.push(to);
                return "changed" as const;
              },
            }
          : {})}
        {...(o.rows ? { onProvisional: (row: Provisional) => void o.rows!.push(row) } : {})}
        onFinish={async (c, to) => {
          o.flipped.push([c, to]);
        }}
      />,
    ),
  );
}

describe("foil by its sheen", { timeout: 20_000 }, () => {
  it("files a card whose text box shows a foil's rainbow as foil, says so, and Not foil changes it", async () => {
    cam.sheen = { spread: 24, hues: 4 };
    const accepted: ScanCandidate[] = [];
    const flipped: [ScanCandidate, string][] = [];
    scan({ accepted, flipped });
    await until(() => (accepted.length === 1 ? true : null), "the card filed");
    expect(accepted[0]!.finish).toBe("foil");
    expect(accepted[0]!.foil).toMatchObject({ foil: true, sure: true });
    // Its foil price ($3), and the finish said.
    await until(() => (chip().includes("Added Arcane Signet (EOC 101), foil, $3.00") ? true : null), "the foil said");
    await click(await until(() => button("Not foil"), "Not foil"));
    expect(flipped).toHaveLength(1);
    expect(flipped[0]![0]).toBe(accepted[0]);
    expect(flipped[0]![1]).toBe("nonfoil");
    await until(() => (chip().includes("Arcane Signet (EOC 101): not foil, $1.00") ? true : null), "now not foil");
    // And back again: the same card each time.
    await click(await until(() => button("Foil"), "Foil"));
    expect(flipped[1]).toEqual([accepted[0], "foil"]);
  });

  it("files a rainbow over two hues as foil, unsure (foils checked by hand, 3 Dec 2026)", async () => {
    // A red-framed foil: spread 24.1 over two hues, which the three-hue rule filed as regular.
    cam.sheen = { spread: 24.1, hues: 2 };
    const accepted: ScanCandidate[] = [];
    scan({ accepted, flipped: [] });
    await until(() => (accepted.length === 1 ? true : null), "the card filed");
    expect(accepted[0]!.finish).toBe("foil");
    expect(accepted[0]!.foil).toMatchObject({ foil: true, sure: false, weakFrames: accepted[0]!.foil!.foilFrames });
    await until(() => (chip().includes("Added Arcane Signet (EOC 101), foil?, $3.00") ? true : null), "the unsure foil said");
  });

  it("files a plain card as regular, with Foil beside Undo for when it is one", async () => {
    const accepted: ScanCandidate[] = [];
    const flipped: [ScanCandidate, string][] = [];
    scan({ accepted, flipped });
    await until(() => (accepted.length === 1 ? true : null), "the card filed");
    expect(accepted[0]!.finish).toBe("nonfoil");
    await until(() => (chip().includes("Added Arcane Signet (EOC 101), $1.00") ? true : null), "the plain add");
    await click(await until(() => button("Foil"), "Foil"));
    expect(flipped[0]![1]).toBe("foil");
  });

  it("leaves the finish to the host when it's turned off, or for a full-art printing (no text box)", async () => {
    cam.sheen = { spread: 24, hues: 4 };
    const off: ScanCandidate[] = [];
    scan({ bySheen: false, accepted: off, flipped: [] });
    await until(() => (off.length === 1 ? true : null), "the card filed");
    expect(off[0]!.finish).toBeUndefined();
    act(() => root.unmount());
    root = createRoot(host);
    cam.fullArt = true;
    cam.ill += 1;
    const full: ScanCandidate[] = [];
    scan({ accepted: full, flipped: [] });
    await until(() => (full.length === 1 ? true : null), "the full-art card filed");
    expect(full[0]!.finish).toBeUndefined();
    // What its sheen said is still kept for its record.
    expect(full[0]!.foil?.foil).toBe(true);
  });

  it("files +1 copy in the finish chosen with Not foil, not the sheen's again (Codex review of #211)", async () => {
    cam.sheen = { spread: 24, hues: 4 };
    const accepted: ScanCandidate[] = [];
    function Strip() {
      const [cards, setCards] = useState<ScanCandidate[]>([]);
      const [finishes, setFinishes] = useState<Record<number, string>>({});
      return (
        <ScannerView
          autoAdd
          foilBySheen
          onAccept={async (c) => {
            accepted.push(c);
            setCards((a) => [c, ...a]);
            return true;
          }}
          onUndo={async () => undefined}
          onFinish={async (c, to) => {
            setFinishes((f) => ({ ...f, [accepted.indexOf(c)]: to }));
          }}
          entryOf={(c) => `k${accepted.indexOf(c)}`}
          recentCards={cards.map((c) => {
            const i = accepted.indexOf(c);
            return { key: `k${i}`, name: c.name, set: c.set, number: c.number, finish: (finishes[i] ?? c.finish ?? "nonfoil") as "foil" | "nonfoil", copies: 1, prices: c.prices, image: null, oracleId: c.oracle_id };
          })}
        />
      );
    }
    act(() => root.render(<Strip />));
    await until(() => (accepted.length === 1 ? true : null), "the card filed");
    expect(accepted[0]!.finish).toBe("foil");
    await click(await until(() => button("Not foil"), "Not foil on the strip"));
    // The strip's copy is regular now: the button offers Foil back.
    await until(() => button("Foil"), "Foil on the strip");
    await click(await until(() => button("+1 copy"), "+1 copy"));
    await until(() => (accepted.length === 2 ? true : null), "the second copy");
    expect(accepted[1]!.finish).toBe("nonfoil");
    // Switched to Foil, the next copy is foil because the person said so: not "foil?".
    await click(await until(() => button("Foil"), "Foil on the second copy"));
    await until(() => button("Not foil"), "the second copy now foil");
    await click(await until(() => button("+1 copy"), "+1 copy again"));
    await until(() => (accepted.length === 3 ? true : null), "the third copy");
    expect(accepted[2]!.finish).toBe("foil");
    await until(() => (document.body.textContent?.includes("Added Arcane Signet (EOC 101), foil, $3.00") ? true : null), "foil, without a question mark");
  });

  it("identifies surge foil subtype internally and labels surge-capable printings as surge foil", async () => {
    cam.sheen = { spread: 36, hues: 5, diagExcess: 6.2, diagAniso: 1.45 };
    cam.promoTypes = ["surgefoil", "universesbeyond"];
    const accepted: ScanCandidate[] = [];
    scan({ accepted, flipped: [] });
    await until(() => (accepted.length === 1 ? true : null), "the surge card filed");
    expect(accepted[0]!.finish).toBe("foil");
    expect(accepted[0]!.foil).toMatchObject({ foil: true, sure: true, subtype: "surgefoil", surgeFrames: 1 });
    await until(() => (chip().includes("Added Arcane Signet (EOC 101), surge foil, $3.00") ? true : null), "the surge foil said");
  });

  it("does not label an ordinary printing as surge foil when promo_types is empty or lacks surgefoil", async () => {
    cam.sheen = { spread: 36, hues: 5, diagExcess: 6.2, diagAniso: 1.45 };
    cam.promoTypes = [];
    const accepted: ScanCandidate[] = [];
    scan({ accepted, flipped: [] });
    await until(() => (accepted.length === 1 ? true : null), "the ordinary foil filed");
    expect(accepted[0]!.finish).toBe("foil");
    expect(accepted[0]!.foil).toMatchObject({ foil: true, sure: true, subtype: "surgefoil", surgeFrames: 1 });
    await until(() => (chip().includes("Added Arcane Signet (EOC 101), foil, $3.00") ? true : null), "ordinary foil label kept");
    expect(chip()).not.toContain("surge foil");
  });
});

// The collector line's finish mark (evidence.ts `finishMarks`; 5 Dec 2026: in one booster bundle the
// sheen filed 8 foils as regular and 6 regular cards as foil, and every one showed its mark): a star
// between set code and language on a foil, a dot on a regular card. The printing here is the only
// one, so nothing else needs its line read: it's read for the mark alone.
describe("the star on the collector line", { timeout: 20_000 }, () => {
  it("files a card with no rainbow on its text box as foil, sure, when its line shows the star", async () => {
    cam.line = "C 0101\nEOC * EN JANE DOE";
    const accepted: ScanCandidate[] = [];
    scan({ accepted, flipped: [] });
    await until(() => (accepted.length === 1 ? true : null), "the card filed");
    expect(accepted[0]!.finish).toBe("foil");
    expect(accepted[0]!.foil).toMatchObject({ foil: true, sure: true, line: "foil" });
    await until(() => (chip().includes("Added Arcane Signet (EOC 101), foil by its star, $3.00") ? true : null), "the foil said, sure, and by what");
  });

  it("reads the star glued to the artist's name, and a star read as a dot-less line on another crop doesn't undo it", async () => {
    cam.line = "R0101\nEOC *ENJANE DOE";
    const accepted: ScanCandidate[] = [];
    scan({ accepted, flipped: [] });
    await until(() => (accepted.length === 1 ? true : null), "the card filed");
    expect(accepted[0]!.finish).toBe("foil");
  });

  it("files a two-hue 'foil?' as regular when its line shows the dot", async () => {
    cam.sheen = { spread: 24.1, hues: 2 };
    cam.line = "C 0101\nEOC • EN JANE DOE";
    const accepted: ScanCandidate[] = [];
    scan({ accepted, flipped: [] });
    await until(() => (accepted.length === 1 ? true : null), "the card filed");
    expect(accepted[0]!.finish).toBe("nonfoil");
    expect(accepted[0]!.foil).toMatchObject({ foil: false, line: "nonfoil" });
    await until(() => (chip().includes("Added Arcane Signet (EOC 101), regular, no star, $1.00") ? true : null), "the regular add, and by what");
  });

  it("files a full-art printing, whose sheen isn't judged, by its line's star", async () => {
    cam.fullArt = true;
    cam.line = "L 0101\nEOC * EN JANE DOE";
    const accepted: ScanCandidate[] = [];
    scan({ accepted, flipped: [] });
    await until(() => (accepted.length === 1 ? true : null), "the card filed");
    expect(accepted[0]!.finish).toBe("foil");
  });

  // The mark by its shape (mark.ts; 17 Dec 2026: ML Kit read the line without the star on four foils
  // of a collector booster, each plain on its strip).
  it("files a card as foil by its star's shape when the text reader drops the star", async () => {
    cam.glyph = "foil";
    cam.line = "C 0101\nEOC EN JANE DOE";
    const accepted: ScanCandidate[] = [];
    scan({ accepted, flipped: [] });
    await until(() => (accepted.length === 1 ? true : null), "the card filed");
    expect(accepted[0]!.finish).toBe("foil");
    expect(accepted[0]!.foil).toMatchObject({ foil: true, sure: true, line: "foil" });
    await until(() => (chip().includes("foil by its star") ? true : null), "the star named as what decided");
  });

  it("reads the mark's shape even when the text reader never answers", async () => {
    cam.glyph = "foil";
    cam.lineHangs = true;
    const accepted: ScanCandidate[] = [];
    scan({ accepted, flipped: [] });
    await until(() => (accepted.length === 1 ? true : null), "the card filed", 250);
    expect(accepted[0]!.finish).toBe("foil");
  });

  it("files a sure several-hue sheen as regular when the dot's shape shows", async () => {
    cam.sheen = { spread: 30, hues: 4 };
    cam.glyph = "nonfoil";
    cam.line = "C 0101\nEOC EN JANE DOE";
    const accepted: ScanCandidate[] = [];
    scan({ accepted, flipped: [] });
    await until(() => (accepted.length === 1 ? true : null), "the card filed");
    expect(accepted[0]!.finish).toBe("nonfoil");
    await until(() => (chip().includes("regular, no star") ? true : null), "the line named as what decided");
  });

  it("counts the star's shape in Card first when two printings share the art (Codex review of #318)", async () => {
    localStorage.setItem("yama.scan.cardFirst", "1");
    cam.printings = 2;
    cam.glyph = "foil";
    cam.line = "C 0101\nEOC EN JANE DOE";
    const accepted: ScanCandidate[] = [];
    const rows: Provisional[] = [];
    scan({ accepted, flipped: [], rows });
    const row = await until(() => rows[0], "the Card first row");
    await until(() => (row.state.phase === "settled" ? true : null), "the row to settle", 250);
    expect(row.state.chosen?.scryfall_id).toBe("p1");
    expect(row.state.filed?.finish).toBe("foil");
  });

  it("ignores a mark's shape on a printing from before 2015, whose line prints none", async () => {
    cam.released = "2010-07-16";
    cam.glyph = "foil";
    cam.line = "C 0101";
    const accepted: ScanCandidate[] = [];
    scan({ accepted, flipped: [] });
    await until(() => (accepted.length === 1 ? true : null), "the card filed");
    expect(accepted[0]!.finish).toBe("nonfoil");
  });

  it("leaves the sheen to decide when the line is read without its mark, or the mark is the card's below", async () => {
    cam.sheen = { spread: 24, hues: 4 };
    cam.line = "C 0101\nEOC EN JANE DOE";
    const plain: ScanCandidate[] = [];
    scan({ accepted: plain, flipped: [] });
    await until(() => (plain.length === 1 ? true : null), "the card filed");
    expect(plain[0]!.finish).toBe("foil");
    expect(plain[0]!.foil?.line).toBeUndefined();
    act(() => root.unmount());
    root = createRoot(host);
    // Its own line read without the mark, the card under it in the pile with a star: still regular.
    Object.assign(cam, { sheen: { spread: 2, hues: 0 }, ill: cam.ill + 1, line: "C 0101\nEOC EN JANE DOE\nEOC * EN JOHN ROE" });
    const piled: ScanCandidate[] = [];
    scan({ accepted: piled, flipped: [] });
    await until(() => (piled.length === 1 ? true : null), "the piled card filed");
    expect(piled[0]!.finish).toBe("nonfoil");
  });

  it("doesn't read the line for its mark with Foil by its sheen off", async () => {
    cam.line = "C 0101\nEOC * EN JANE DOE";
    const accepted: ScanCandidate[] = [];
    scan({ bySheen: false, accepted, flipped: [] });
    await until(() => (accepted.length === 1 ? true : null), "the card filed");
    expect(accepted[0]!.finish).toBeUndefined();
    expect(cam.lineReads).toBe(0);
  });

  it("files the card by its sheen after MARK_WAIT_MS when the reader never answers", async () => {
    cam.lineHangs = true;
    cam.sheen = { spread: 24, hues: 4 };
    const accepted: ScanCandidate[] = [];
    scan({ accepted, flipped: [] });
    await wait(300);
    // Keep adding waits on the read...
    expect(accepted).toHaveLength(0);
    // ...but not for ever.
    await until(() => (accepted.length === 1 ? true : null), "the card filed after the wait");
    expect(accepted[0]!.finish).toBe("foil");
  });

  it("files a two-hue 'foil?' as regular when its line reads cleanly without a star, but not a several-hue foil", async () => {
    cam.sheen = { spread: 17.6, hues: 2 };
    cam.line = "R 0101\nEOC EN JANE DOE";
    const weak: ScanCandidate[] = [];
    scan({ accepted: weak, flipped: [] });
    await until(() => (weak.length === 1 ? true : null), "the card filed");
    expect(weak[0]!.finish).toBe("nonfoil");
    expect(weak[0]!.foil).toMatchObject({ line: "nonfoil" });
    act(() => root.unmount());
    root = createRoot(host);
    Object.assign(cam, { sheen: { spread: 16.9, hues: 4 }, ill: cam.ill + 1 });
    const strong: ScanCandidate[] = [];
    scan({ accepted: strong, flipped: [] });
    await until(() => (strong.length === 1 ? true : null), "the several-hue card filed");
    expect(strong[0]!.finish).toBe("foil");
  });

  it("keeps the star read so far when the printing is tapped (independent review)", async () => {
    // Two printings share the art; the line shows the star but no number, so it waits for a tap.
    cam.printings = 2;
    cam.line = "EOC * EN JANE DOE";
    const accepted: ScanCandidate[] = [];
    scan({ accepted, flipped: [] });
    const eoc = await until(() => [...document.querySelectorAll<HTMLElement>(".scan-printing")].find((b) => b.title.includes("#101")), "the printings to pick");
    await until(() => (cam.lineReads > 0 ? true : null), "the line read");
    await wait(100);
    await click(eoc);
    await until(() => (accepted.length === 1 ? true : null), "the tapped card filed");
    expect(accepted[0]!.finish).toBe("foil");
    expect(accepted[0]!.foil).toMatchObject({ line: "foil", sure: true });
  });

  it("keeps the star read when the printing it settled on is said to be wrong before filing", async () => {
    cam.printings = 2;
    cam.fullArt = true;
    cam.line = "C 0101\nEOC * EN JANE DOE";
    const accepted: ScanCandidate[] = [];
    scan({ auto: false, accepted, flipped: [] });
    await until(() => (document.body.textContent?.includes("Set EOC #101") ? true : null), "the printing its line names");
    await click(await until(() => button("More"), "More"));
    const wrong = await until(() => button("Wrong printing"), "Wrong printing");
    // Its line isn't read again: the card has been put down.
    cam.line = "";
    await click(wrong);
    await click(await until(() => [...document.querySelectorAll<HTMLElement>(".scan-printing")].find((b) => b.title.includes("#145")), "the other printing"));
    await until(() => (accepted.length === 1 ? true : null), "the corrected card filed");
    expect(accepted[0]).toMatchObject({ scryfall_id: "p2", finish: "foil" });
  });

  it("goes by a star read after Wrong printing over the dot read before it", async () => {
    cam.printings = 2;
    cam.line = "C 0101\nEOC • EN JANE DOE";
    const accepted: ScanCandidate[] = [];
    scan({ auto: false, accepted, flipped: [] });
    await until(() => (document.body.textContent?.includes("Set EOC #101") ? true : null), "the printing its line names");
    await click(await until(() => button("More"), "More"));
    // The line misread: this is the other printing, a foil.
    cam.line = "C 0145\nWOC * EN JANE DOE";
    await click(await until(() => button("Wrong printing"), "Wrong printing"));
    await until(() => (document.body.textContent?.includes("Set WOC #145") ? true : null), "the printing read again");
    await click(await until(() => button("Add"), "Add"));
    await until(() => (accepted.length === 1 ? true : null), "the card filed");
    expect(accepted[0]).toMatchObject({ scryfall_id: "p2", finish: "foil" });
  });

  it("carries the person's Foil into Wrong printing after filing", async () => {
    cam.printings = 2;
    cam.line = "C 0101\nEOC • EN JANE DOE";
    const accepted: ScanCandidate[] = [];
    const corrected: ScanCandidate[] = [];
    scan({ accepted, flipped: [], corrected });
    await until(() => (accepted.length === 1 ? true : null), "the card filed");
    expect(accepted[0]!.finish).toBe("nonfoil");
    await click(await until(() => button("Foil"), "Foil"));
    await until(() => (chip().includes("foil, $3.00") ? true : null), "now foil");
    cam.line = "";
    await click(await until(() => button("Wrong printing"), "Wrong printing"));
    await click(await until(() => [...document.querySelectorAll<HTMLElement>(".scan-printing")].find((b) => b.title.includes("#145")), "the other printing"));
    await until(() => (corrected.length === 1 ? true : null), "the correction");
    expect(corrected[0]).toMatchObject({ scryfall_id: "p2", finish: "foil" });
  });
});
