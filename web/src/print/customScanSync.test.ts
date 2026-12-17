// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { cleanCustomCardSpec, defaultCustomSpec, type CustomCard } from "@yama/core/print";
import { customCardScanFrame, encodeUnitFloat16Base64, float32ToFloat16Bits, syncCustomCardsToScanner } from "./customScanSync";
import type { BundleInfo } from "../scanner/artClient";

function decodeFloat16LeBase64(b64: string): Float32Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  const view = new DataView(bytes.buffer);
  const out = new Float32Array(bytes.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    const h = view.getUint16(i * 2, true);
    const s = (h & 0x8000) ? -1 : 1;
    const e = (h >>> 10) & 0x1f;
    const m = h & 0x03ff;
    if (e === 0) out[i] = s * Math.pow(2, -14) * (m / 1024);
    else if (e === 31) out[i] = m ? Number.NaN : s * Number.POSITIVE_INFINITY;
    else out[i] = s * Math.pow(2, e - 15) * (1 + m / 1024);
  }
  return out;
}

function makeCard(id: string, name: string, overrides: Partial<CustomCard> & { frame?: CustomCard["spec"]["frame"]; realName?: string } = {}): CustomCard {
  const spec = cleanCustomCardSpec({
    ...defaultCustomSpec(),
    name,
    frame: overrides.frame ?? "borderless",
    realName: overrides.realName,
    oracleId: overrides.oracle_id ?? undefined,
  });
  return {
    id,
    name,
    real_name: overrides.real_name ?? overrides.realName ?? null,
    oracle_id: overrides.oracle_id ?? null,
    group_name: "Deck",
    spec,
    version: 1,
    created_at: "2026-12-16T00:00:00Z",
    updated_at: "2026-12-16T00:00:00Z",
  };
}

describe("customCardScanFrame", () => {
  it("maps modern frame to modern and full-width/showcase/borderless frames to extended", () => {
    expect(customCardScanFrame("modern")).toBe("modern");
    expect(customCardScanFrame("borderless")).toBe("extended");
    expect(customCardScanFrame("showcase")).toBe("extended");
    expect(customCardScanFrame("extended")).toBe("extended");
    expect(customCardScanFrame("fullart-land")).toBe("extended");
  });
});

describe("float16 vector encoding", () => {
  it("encodes exact IEEE-754 binary16 values including zero, subnormals, and negatives", () => {
    expect(float32ToFloat16Bits(0)).toBe(0x0000);
    expect(float32ToFloat16Bits(1)).toBe(0x3c00);
    expect(float32ToFloat16Bits(-2)).toBe(0xc000);
    expect(float32ToFloat16Bits(0.5)).toBe(0x3800);
    // Smallest positive subnormal: 2^-24
    expect(float32ToFloat16Bits(Math.pow(2, -24))).toBe(0x0001);
  });

  it("L2-normalises a 128-d vector and round-trips at cosine > 0.9999", () => {
    const raw = Float32Array.from({ length: 128 }, (_, i) => Math.sin(i * 0.7) * 3.5);
    const b64 = encodeUnitFloat16Base64(raw);
    const decoded = decodeFloat16LeBase64(b64);
    expect(decoded.length).toBe(128);

    const rawNorm = Math.sqrt(raw.reduce((s, v) => s + v * v, 0));
    let decNormSq = 0;
    let dot = 0;
    for (let i = 0; i < 128; i += 1) {
      decNormSq += decoded[i]! * decoded[i]!;
      dot += (raw[i]! / rawNorm) * decoded[i]!;
    }
    expect(Math.sqrt(decNormSq)).toBeCloseTo(1, 3);
    expect(dot / Math.sqrt(decNormSq)).toBeGreaterThan(0.9999);
  });

  it("rejects wrong dimensions, zero vectors, and non-finite inputs", () => {
    expect(() => encodeUnitFloat16Base64(new Float32Array(64))).toThrow();
    expect(() => encodeUnitFloat16Base64(new Float32Array(128))).toThrow();
    const bad = new Float32Array(128);
    bad[0] = Number.NaN;
    expect(() => encodeUnitFloat16Base64(bad)).toThrow();
  });
});

describe("syncCustomCardsToScanner", () => {
  const readyInfo: BundleInfo = {
    version: "gallery-20261106T183001884398Z",
    ready: true,
    error: null,
    files: {
      detector: "/scan-bundle/gallery-20261106T183001884398Z/detector.onnx",
      embed: "/scan-bundle/gallery-20261106T183001884398Z/query-abc.onnx",
      search: "/scan-bundle/gallery-20261106T183001884398Z/search.onnx",
      arts: "/scan-bundle/gallery-20261106T183001884398Z/arts.slim.json.gz",
    },
    bytes: { detector: 1, embed: 99, search: 1, arts: 1 },
    constants: { frame_names: ["modern", "old", "extended"] },
    models: {
      art: {
        default: "query-abc",
        options: [
          { id: "bundle", label: "ManaVault", note: "", file: "/scan-bundle/gallery-20261106T183001884398Z/embed.onnx", bytes: 5_118_408 },
          { id: "query-abc", label: "Yama", note: "", file: "/scan-bundle/gallery-20261106T183001884398Z/query-abc.onnx", bytes: 99 },
        ],
      },
    },
  };

  function makeFakeWorker() {
    const requests: unknown[] = [];
    const w = {
      onmessage: null as ((ev: MessageEvent) => void) | null,
      onerror: null as ((ev: ErrorEvent) => void) | null,
      terminated: false,
      postMessage: (msg: { id: number; type: string }) => {
        requests.push(msg);
        queueMicrotask(() => {
          if (msg.type === "init") {
            w.onmessage?.({ data: { id: msg.id, ok: true } } as MessageEvent);
          } else if (msg.type === "embed") {
            const vec = Float32Array.from({ length: 128 }, (_, i) => (i === 0 ? 1 : 0.05));
            w.onmessage?.({ data: { id: msg.id, ok: true, vector: vec.buffer } } as MessageEvent);
          }
        });
      },
      terminate: () => {
        w.terminated = true;
      },
    };
    return { w, requests };
  }

  it("uses the bundle embed.onnx model, skips missing-art renders, batches 50 items, and terminates the worker", async () => {
    const cards = [
      makeCard("c001", "Dragonslayer", { real_name: "Buster Sword", oracle_id: "11111111-1111-1111-1111-111111111111", frame: "borderless" }),
      makeCard("c-missing", "Missing Art", { frame: "modern" }),
      ...Array.from({ length: 54 }, (_, i) => makeCard(`c${i + 10}`, `Sol Ring`, { frame: i % 2 === 0 ? "modern" : "showcase" })),
    ];

    const { w, requests } = makeFakeWorker();
    const uploads: { model: string; count: number; firstKey: string; firstName: string; firstDisplay?: string; firstFrame: string; firstVersion: number }[] = [];
    const res = await syncCustomCardsToScanner(cards, {
      fetchBundle: async () => readyInfo,
      createWorker: () => w as unknown as Worker,
      renderCard: async (card) => {
        if (card.id === "c-missing") throw new Error("Missing upload art");
        return { rgba: new ArrayBuffer(16), width: 2, height: 2 };
      },
      upload: async (model, items) => {
        uploads.push({
          model,
          count: items.length,
          firstKey: items[0]!.card_key,
          firstName: items[0]!.card_name,
          firstDisplay: items[0]!.display_name,
          firstFrame: items[0]!.frame,
          firstVersion: items[0]!.card_version,
        });
      },
    });

    expect(w.terminated).toBe(true);
    expect(res).toEqual({ synced: 55, skipped: 1, failed: 0 });
    expect(requests[0]).toMatchObject({
      type: "init",
      embedUrl: `${window.location.origin}/scan-bundle/gallery-20261106T183001884398Z/embed.onnx`,
      bytes: 5_118_408,
      frameNames: ["modern", "old", "extended"],
    });
    expect(uploads).toHaveLength(2);
    expect(uploads[0]).toEqual({
      model: "gallery-20261106T183001884398Z/embed",
      count: 50,
      firstKey: "custom:c001",
      firstName: "Buster Sword",
      firstDisplay: "Dragonslayer",
      firstFrame: "extended",
      firstVersion: 1,
    });
    expect(uploads[1]!.count).toBe(5);
  });

  it("stops immediately, terminates the worker, and never uploads to the next account on abort", async () => {
    const controller = new AbortController();
    const { w } = makeFakeWorker();
    const uploads: unknown[] = [];
    const cards = Array.from({ length: 60 }, (_, i) => makeCard(`c${i}`, "Sol Ring"));
    await expect(
      syncCustomCardsToScanner(cards, {
        signal: controller.signal,
        fetchBundle: async () => readyInfo,
        createWorker: () => w as unknown as Worker,
        renderCard: async (card) => {
          if (card.id === "c1") controller.abort();
          return { rgba: new ArrayBuffer(16), width: 2, height: 2 };
        },
        upload: async (_model, items) => {
          uploads.push(items);
        },
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(w.terminated).toBe(true);
    expect(uploads).toHaveLength(0);
  });

  it("propagates mid-loop batch upload failures instead of swallowing them in per-card catch", async () => {
    const { w } = makeFakeWorker();
    const cards = Array.from({ length: 55 }, (_, i) => makeCard(`c${i}`, "Sol Ring"));
    await expect(
      syncCustomCardsToScanner(cards, {
        fetchBundle: async () => readyInfo,
        createWorker: () => w as unknown as Worker,
        renderCard: async () => ({ rgba: new ArrayBuffer(16), width: 2, height: 2 }),
        upload: async () => {
          throw new Error("429 Too Many Requests");
        },
      }),
    ).rejects.toThrow("429 Too Many Requests");
    expect(w.terminated).toBe(true);
  });

  it("reports server stored and skipped counts accurately for zero-stored and mixed stale batches", async () => {
    const { w: w1 } = makeFakeWorker();
    const resZero = await syncCustomCardsToScanner([makeCard("c1", "Sol Ring")], {
      fetchBundle: async () => readyInfo,
      createWorker: () => w1 as unknown as Worker,
      renderCard: async () => ({ rgba: new ArrayBuffer(16), width: 2, height: 2 }),
      upload: async () => ({ stored: 0, skipped: 1, total: 0 }),
    });
    expect(resZero).toEqual({ synced: 0, skipped: 1, failed: 0 });

    const { w: w2 } = makeFakeWorker();
    const resMixed = await syncCustomCardsToScanner(
      [makeCard("c1", "Sol Ring"), makeCard("c2", "Arcane Signet"), makeCard("c3", "Command Tower")],
      {
        fetchBundle: async () => readyInfo,
        createWorker: () => w2 as unknown as Worker,
        renderCard: async () => ({ rgba: new ArrayBuffer(16), width: 2, height: 2 }),
        upload: async () => ({ stored: 2, skipped: 1, total: 2 }),
      },
    );
    expect(resMixed).toEqual({ synced: 2, skipped: 1, failed: 0 });
  });

  it("skips sync cleanly when scan bundle is not ready yet", async () => {
    const createWorker = vi.fn();
    const res = await syncCustomCardsToScanner([makeCard("c1", "Sol Ring")], {
      fetchBundle: async () => ({ ...readyInfo, ready: false }),
      createWorker,
    });
    expect(res).toEqual({ synced: 0, skipped: 1, failed: 0 });
    expect(createWorker).not.toHaveBeenCalled();
  });
});
