/// <reference lib="webworker" />
// Computes 128-d art embeddings for the owner's custom proxy cards in the browser using the
// bundle's frozen `embed.onnx`, so zero custom card images ever leave the device.
import * as ort from "onnxruntime-web/wasm";
import wasmUrl from "onnxruntime-web/ort-wasm-simd-threaded.wasm?url";
import { cachedFile, SCAN_CACHE } from "../scanner/scanCache";

ort.env.wasm.wasmPaths = { wasm: wasmUrl };
ort.env.wasm.numThreads = 1;
ort.env.logLevel = "warning";

export type CustomEmbedRequest =
  | { id: number; type: "init"; embedUrl: string; bytes: number; frameNames: string[] }
  | { id: number; type: "embed"; rgba: ArrayBuffer; width: number; height: number; frame: "modern" | "old" | "extended" };

export type CustomEmbedReply =
  | { id: number; ok: true }
  | { id: number; ok: true; vector: ArrayBuffer }
  | { id: number; ok: false; error: string };

const EMBED_DIM = 128;

let session: ort.InferenceSession | null = null;
let loadedUrl: string | null = null;
let frames: string[] = [];
let queue: Promise<void> = Promise.resolve();

const post = (m: CustomEmbedReply, transfer: Transferable[] = []) =>
  (self as DedicatedWorkerGlobalScope).postMessage(m, transfer);

async function handle(req: CustomEmbedRequest): Promise<void> {
  if (req.type === "init") {
    frames = req.frameNames;
    if (!session || loadedUrl !== req.embedUrl) {
      const modelBytes = await cachedFile(req.embedUrl, req.bytes, () => undefined);
      // Verify WebGPU isn't needed here; WASM CPU matches server scan_mpc exactly for offline indexing.
      session = await ort.InferenceSession.create(modelBytes, {
        executionProviders: ["wasm"],
        graphOptimizationLevel: "all",
      });
      loadedUrl = req.embedUrl;
    }
    post({ id: req.id, ok: true });
    return;
  }

  if (!session) throw new Error("Custom embedder is not initialised");
  const w = req.width;
  const h = req.height;
  const rgba = new Uint8Array(req.rgba);
  if (rgba.byteLength !== w * h * 4) throw new Error("RGBA pixel buffer size mismatch");

  const scene = new ort.Tensor("uint8", rgba, [h, w, 4]);
  const quad = new ort.Tensor("float32", Float32Array.from([0, 0, w, 0, w, h, 0, h]), [4, 2]);
  const feeds: Record<string, ort.Tensor> = { scene, quad };
  const frameIndex = frames.indexOf(req.frame);
  if (frameIndex < 0) throw new Error(`Embedder bundle doesn't list frame "${req.frame}"`);
  if (session.inputNames.includes("cuts")) {
    feeds.cuts = new ort.Tensor("int64", BigInt64Array.from([BigInt(frameIndex)]), [1]);
  }

  const outMap = await session.run(feeds);
  const outName = session.outputNames[0] ?? Object.keys(outMap)[0]!;
  const tensor = outMap[outName];
  if (!tensor) throw new Error("Embedder returned no output tensor");
  const data = tensor.data as Float32Array;
  const rows = tensor.dims[0] ?? Math.floor(data.length / EMBED_DIM);
  const rowIndex = rows === 1 ? 0 : frameIndex;
  const offset = rowIndex * EMBED_DIM;
  if (offset + EMBED_DIM > data.length) {
    throw new Error(`Embedder output shorter than expected (${data.length} floats)`);
  }
  const vec = data.slice(offset, offset + EMBED_DIM);
  post({ id: req.id, ok: true, vector: vec.buffer }, [vec.buffer]);
}

self.addEventListener("message", (ev: MessageEvent<CustomEmbedRequest>) => {
  const req = ev.data;
  queue = queue.then(async () => {
    try {
      await handle(req);
    } catch (e) {
      post({ id: req.id, ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  });
});

// Keep SCAN_CACHE referenced so Vite keeps the shared scanner cache module aligned.
void SCAN_CACHE;
