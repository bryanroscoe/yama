// @vitest-environment jsdom
// The art worker tells the page where a model runs as soon as Scan settings switches it (accel.ts),
// so Scan settings and the timing records don't show the replaced model's tier meanwhile; and a
// switch that fails keeps the report of the model still running.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { embedFileOf, type ArtWorkerReply, type ArtWorkerRequest, type BundleInfo } from "./artClient";
import type { Accelerate, Session } from "./recognizer";
import type { GpuOrt, TensorLike } from "./accel";
import type { Quad } from "./types";

class Tensor implements TensorLike {
  constructor(
    readonly type: string,
    readonly data: unknown,
    readonly dims: readonly number[],
  ) {}
  dispose() {}
}

vi.mock("onnxruntime-web/wasm", () => ({ env: { wasm: {} }, Tensor }));
vi.mock("onnxruntime-web/ort-wasm-simd-threaded.wasm?url", () => ({ default: "/ort.wasm" }));
/** URLs for which mocked `cachedFile` simulates a network/cache failure, plus last seen sha256. */
const failUrls = new Set<string>();
const seenSha = new Map<string, string | null | undefined>();
vi.mock("./scanCache", () => ({
  SCAN_CACHE: "test-cache",
  cachedFile: async (url: string, _size?: number, _onBytes?: unknown, sha256?: string | null) => {
    seenSha.set(url, sha256);
    if (failUrls.has(url)) throw new Error(`Couldn't download ${url.split("/").pop()}`);
    if (url.endsWith("/v2.ygv2")) {
      const { ygv2 } = await import("./galleryV2.fixture");
      return ygv2([["a", "Sol Ring", "ecc", "57", "ill-a", "normal", 1]], [[1, 0, 0, 0]], [0]);
    }
    if (url.endsWith(".ympc")) {
      const { buildYmpcFixture } = await import("./mpcGallery.fixture");
      return buildYmpcFixture({
        model: "v/embed",
        dim: 4,
        cards: [["Savannah", "sav1", "3ed", "285"]],
        blocks: [{ frame: 0, centroids: [[1, 0, 0, 0]], rowsPerCluster: [[{ cardIdx: 0, vec: [1, 0, 0, 0] }]] }],
      });
    }
    return new TextEncoder().encode(url.endsWith("/arts") ? JSON.stringify({ columns: ["id", "name"], rows: [] }) : "graph");
  },
}));

/** A CPU session answering [1, 2, 3]. */
const cpuSession = (): Session =>
  ({
    inputNames: ["x"],
    outputNames: ["y"],
    async run() {
      return { y: new Tensor("float32", Float32Array.from([1, 2, 3]), [3]) };
    },
    async release() {},
  }) as unknown as Session;

/** Whether the next GPU compile works (the first art model's does; the one switched to doesn't). */
let gpuCompiles = true;
/** Whether the switched model fails its own check after the GPU check (outputs not the bundle's shape). */
let switchFails = false;
/** Optional barrier held while validating the switched model, to test concurrent `accel` queries. */
let validateGate: Promise<void> | null = null;
/** Last `setMpc` call received by the mocked recognizer. */
let lastMpc: unknown = null;
/** Barrier and invocation counters for serialized recognizer calls in worker tests. */
let identifyGate: Promise<void> | null = null;
let matchAtGate: Promise<void> | null = null;
let activeCalls = 0;
let maxActive = 0;
/** The second look in a cut fails (refind.ts). */
let refindFails = false;
const events: string[] = [];
const blankRecognition = { quad: null, upright: 1, matches: [], timings: { detectMs: 0, embedMs: 0, totalMs: 0 } };
let hook: Accelerate | null = null;
vi.mock("./recognizer", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./recognizer")>()),
  createRecognizer: async (_ort: unknown, _graphs: unknown, _c: unknown, _g: unknown, _s: unknown, extras: { accelerate: Accelerate }) => {
    hook = extras.accelerate;
    const warm = { x: new Tensor("float32", new Float32Array(3), [3]) };
    await hook("detector", cpuSession(), new Uint8Array(), warm);
    await hook("embed", cpuSession(), new Uint8Array(), warm);
    return {
      async setEmbed(graph: Uint8Array) {
        await hook!("embed", cpuSession(), graph, warm);
        if (validateGate) await validateGate;
        if (switchFails) throw new Error("This art model's outputs aren't the bundle's");
      },
      async setDetector(graph: Uint8Array) {
        await hook!("detector", cpuSession(), graph, warm);
      },
      async identify() {
        activeCalls += 1;
        maxActive = Math.max(maxActive, activeCalls);
        events.push("identify:start");
        try {
          if (identifyGate) await identifyGate;
          return blankRecognition;
        } finally {
          events.push("identify:end");
          activeCalls -= 1;
        }
      },
      async matchAt(_frame: unknown, _handed: unknown, opts?: { remote?: (quad: [[number, number], [number, number], [number, number], [number, number]], cuts?: number[]) => Promise<unknown> }) {
        activeCalls += 1;
        maxActive = Math.max(maxActive, activeCalls);
        events.push("match-at:start");
        try {
          if (opts?.remote) await opts.remote([[0, 0], [1, 0], [1, 1], [0, 1]], [0, 1]);
          if (matchAtGate) await matchAtGate;
          return blankRecognition;
        } finally {
          events.push("match-at:end");
          activeCalls -= 1;
        }
      },
      async refind(_frame: unknown, was: Quad) {
        events.push("refind");
        if (refindFails) throw new Error("The model stopped");
        return was;
      },
      // (The MPC images the worker hands it: mpc.ts.)
      setMpc(sets: unknown) {
        lastMpc = sets;
      },
      reset() {
        activeCalls += 1;
        maxActive = Math.max(maxActive, activeCalls);
        events.push("reset");
        activeCalls -= 1;
      },
    };
  },
}));

vi.mock("./gpuRuntime", () => ({
  loadGpuOrt: async (): Promise<GpuOrt> => ({
    vendor: "apple",
    Tensor: Tensor as never,
    onLost() {},
    async create() {
      if (!gpuCompiles) throw new Error("no WebGPU kernel for this model");
      return cpuSession() as never;
    },
  }),
}));

const info: BundleInfo = {
  version: "v",
  ready: true,
  error: null,
  files: { detector: "/b/detector", embed: "/b/embed", search: "/b/search", arts: "/b/arts" },
  bytes: { detector: 1, embed: 1, search: 1, arts: 1 },
  constants: { scene: 640 },
};

const posted: ArtWorkerReply[] = [];
const send = async (m: ArtWorkerRequest) => {
  await (self.onmessage as (e: MessageEvent) => Promise<void>)({ data: m } as MessageEvent);
};

beforeEach(async () => {
  posted.length = 0;
  gpuCompiles = true;
  switchFails = false;
  validateGate = null;
  identifyGate = null;
  matchAtGate = null;
  activeCalls = 0;
  maxActive = 0;
  events.length = 0;
  refindFails = false;
  failUrls.clear();
  seenSha.clear();
  lastMpc = null;
  vi.stubGlobal("caches", { open: async () => ({ keys: async () => [], delete: async () => true }) });
  vi.spyOn(self, "postMessage").mockImplementation(((m: ArtWorkerReply) => void posted.push(m)) as never);
  vi.resetModules();
  await import("./art.worker");
  await send({ type: "load", info, base: "https://yama.test", embed: { url: "/b/embed", bytes: 1 }, detector: { url: "/b/detector", bytes: 1 }, gpu: true });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a model switched in Scan settings", () => {
  it("is reported at once, before the switch is answered", async () => {
    expect(posted.find((m) => m.type === "ready")).toMatchObject({ accel: { embed: { active: "gpu" } } });
    posted.length = 0;
    gpuCompiles = false;
    await send({ type: "embed", id: 7, embed: { url: "/b/other-embed", bytes: 1 } });
    expect(posted.map((m) => m.type)).toEqual(["accel-changed", "embedded"]);
    const changed = posted[0] as Extract<ArtWorkerReply, { type: "accel-changed" }>;
    expect(changed.accel.embed).toMatchObject({ active: "cpu", tried: [expect.objectContaining({ tier: "gpu", ok: false, reason: expect.stringContaining("no WebGPU kernel") }), expect.objectContaining({ tier: "cpu" })] });
    expect(changed.accel.detector?.active).toBe("gpu");
  });

  it("is reported at once for the card finder too", async () => {
    posted.length = 0;
    gpuCompiles = false;
    await send({ type: "detector", id: 8, file: { url: "/b/other-detector", bytes: 1 } });
    expect(posted.map((m) => m.type)).toEqual(["accel-changed", "embedded"]);
    expect((posted[0] as Extract<ArtWorkerReply, { type: "accel-changed" }>).accel.detector?.active).toBe("cpu");
  });

  it("that fails keeps the report of the model still running, even during validation", async () => {
    posted.length = 0;
    gpuCompiles = false;
    switchFails = true;
    let release!: () => void;
    validateGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pending = send({ type: "embed", id: 9, embed: { url: "/b/other-embed", bytes: 1 } });
    // Let the GPU check finish inside setEmbed while output validation waits: `accel` must still see the live model.
    await new Promise((r) => setTimeout(r, 5));
    await send({ type: "accel", id: 99 });
    expect(posted.find((m) => m.type === "accel" && m.id === 99)).toMatchObject({ type: "accel", accel: { embed: { active: "gpu" } } });
    release();
    await pending;
    expect(posted.filter((m) => m.type !== "accel")).toEqual([{ type: "embedded", id: 9, error: "This art model's outputs aren't the bundle's" }]);
    await send({ type: "accel", id: 10 });
    expect(posted.at(-1)).toMatchObject({ type: "accel", accel: { embed: { active: "gpu" } } });
  });

  it("loads a v2 primary model with gallery SHA-256 even when the optional escalation fetch fails", async () => {
    posted.length = 0;
    failUrls.add("https://yama.test/b/v2-accurate.onnx");
    await send({
      type: "embed",
      id: 11,
      embed: {
        url: "/b/v2-fast.onnx",
        bytes: 1,
        gallery: { url: "/b/v2.ygv2", bytes: 1, sha256: "abc123" },
        calibration: [1, 0],
        escalate: { url: "/b/v2-accurate.onnx", bytes: 1, calibration: [1, 0] },
      },
    });
    expect(seenSha.get("https://yama.test/b/v2.ygv2")).toBe("abc123");
    expect(posted.find((m) => m.type === "embedded")).toEqual({ type: "embedded", id: 11, error: null });
    const built = embedFileOf(
      { id: "v2-fast", label: "fast", note: "", file: "/b/v2-fast.onnx", bytes: 1, gallery: "/b/v2.ygv2", galleryBytes: 2, gallerySha256: "deadbeef", calibration: [2, -1], escalate: "v2-acc" },
      { models: { art: { default: null, options: [{ id: "v2-acc", label: "acc", note: "", file: "/b/v2-acc.onnx", bytes: 3, gallery: "/b/v2.ygv2", calibration: [1, 0] }] } } },
    );
    expect(built).toEqual({
      url: "/b/v2-fast.onnx",
      bytes: 1,
      gallery: { url: "/b/v2.ygv2", bytes: 2, sha256: "deadbeef" },
      calibration: [2, -1],
      escalate: { url: "/b/v2-acc.onnx", bytes: 3, calibration: [1, 0] },
    });
  });

  it("serializes overlapping identify, reset, and match-at calls in FIFO order", async () => {
    let releaseIdentify!: () => void;
    identifyGate = new Promise<void>((resolve) => {
      releaseIdentify = resolve;
    });
    const p1 = send({ type: "identify", id: 20, width: 2, height: 2, buffer: new ArrayBuffer(16) });
    const p2 = send({ type: "reset" });
    const p3 = send({ type: "match-at", id: 21, width: 2, height: 2, buffer: new ArrayBuffer(16), handed: { quad: [[0, 0], [2, 0], [2, 2], [0, 2]], upright: 1 } });
    await new Promise((r) => setTimeout(r, 5));
    expect(events).toEqual(["identify:start"]);
    releaseIdentify();
    await Promise.all([p1, p2, p3]);
    expect(maxActive).toBe(1);
    expect(events).toEqual(["identify:start", "identify:end", "reset", "match-at:start", "match-at:end"]);
  });

  it("finds the card again in a cut after the work before it, and answers even when that fails (refind.ts)", async () => {
    let releaseIdentify!: () => void;
    identifyGate = new Promise<void>((resolve) => {
      releaseIdentify = resolve;
    });
    const quad: Quad = [[0, 0], [2, 0], [2, 2], [0, 2]];
    const p1 = send({ type: "identify", id: 40, width: 2, height: 2, buffer: new ArrayBuffer(16) });
    const p2 = send({ type: "refind", id: 41, width: 2, height: 2, buffer: new ArrayBuffer(16), quad });
    await new Promise((r) => setTimeout(r, 5));
    expect(events).toEqual(["identify:start"]);
    releaseIdentify();
    await Promise.all([p1, p2]);
    expect(events).toEqual(["identify:start", "identify:end", "refind"]);
    expect(posted.at(-1)).toEqual({ type: "refound", id: 41, quad });
    refindFails = true;
    await send({ type: "refind", id: 42, width: 2, height: 2, buffer: new ArrayBuffer(16), quad });
    expect(posted.at(-1)).toEqual({ type: "refound", id: 42, quad: null, error: "The model stopped" });
  });

  it("keeps embed-reply out-of-band so remote match-at does not deadlock behind queued work", async () => {
    posted.length = 0;
    const p1 = send({ type: "match-at", id: 30, width: 2, height: 2, buffer: new ArrayBuffer(16), handed: { quad: [[0, 0], [2, 0], [2, 2], [0, 2]], upright: 1 }, remote: true });
    const p2 = send({ type: "identify", id: 31, width: 2, height: 2, buffer: new ArrayBuffer(16) });
    await new Promise((r) => setTimeout(r, 5));
    const req = posted.find((m): m is Extract<ArtWorkerReply, { type: "embed-request" }> => m.type === "embed-request");
    expect(req).toBeDefined();
    expect(events).toEqual(["match-at:start"]);
    await send({ type: "embed-reply", req: req!.req, data: new Float32Array([1, 2]), rows: 1, dim: 2, ms: 1 });
    await Promise.all([p1, p2]);
    expect(maxActive).toBe(1);
    expect(events).toEqual(["match-at:start", "match-at:end", "identify:start", "identify:end"]);
  });

  it("lazily fetches and attaches mpc_gallery only when Proxy mode enables global-mpc", async () => {
    posted.length = 0;
    lastMpc = null;
    await send({
      type: "load",
      info: { ...info, mpc_gallery: { url: "/b/mpc-gallery-0123456789abcdef.ympc", bytes: 100, sha256: "f".repeat(64), rows: 1 } },
      base: "https://yama.test",
      embed: { url: "/b/embed", bytes: 1 },
      detector: { url: "/b/detector", bytes: 1 },
    });
    expect(posted.find((m) => m.type === "ready")).toBeDefined();
    await new Promise((r) => setTimeout(r, 20));
    expect(seenSha.has("https://yama.test/b/mpc-gallery-0123456789abcdef.ympc")).toBe(false);
    expect((lastMpc as { global?: unknown } | null)?.global).toBeUndefined();

    await send({ type: "global-mpc", on: true });
    await vi.waitFor(() => expect(lastMpc).toMatchObject({ global: { count: 1, model: "v/embed" } }));
    expect(seenSha.get("https://yama.test/b/mpc-gallery-0123456789abcdef.ympc")).toBe("f".repeat(64));

    await send({ type: "global-mpc", on: false });
    expect(lastMpc).toEqual({ global: null });
  });
});
