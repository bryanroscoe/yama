/// <reference lib="webworker" />
// Print proxies' picture work, off the page's thread (upscaler.ts): paint out a holo stamp, bring
// the picture up to the PDF's resolution (bicubic, Lanczos, or Real-ESRGAN then Lanczos), and
// change its colour. One job at a time.
import { adjustColour, coverStamp, findStamp, lanczosResize, type Pixels } from "@yama/core/print";
import wasmUrl from "onnxruntime-web/ort-wasm-simd-threaded.wasm?url";
import { AI_GLUE, AI_MODEL, AI_RUNTIME, UPSCALE_CACHE, type Pinned, type ProcessJob, type ProcessResult, type WorkerReply, type WorkerRequest } from "./upscaler";

const post = (m: WorkerReply, transfer: Transferable[] = []) => (self as DedicatedWorkerGlobalScope).postMessage(m, transfer);

/** A download that failed or isn't the pinned file: not the GPU's fault, so never retried on the CPU runtime. */
class Integrity extends Error {}
class Download extends Error {}

async function sha256(bytes: Uint8Array): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** A pinned file from the cache, or downloaded, checked and cached. Refuses any other bytes. */
async function pinned(file: Pinned, say: (label: string) => void, what: string): Promise<Uint8Array> {
  // No Cache API (some private windows): downloaded each time.
  const cache = (await self.caches?.open(UPSCALE_CACHE).catch(() => null)) ?? null;
  const hit = await cache?.match(file.url);
  if (hit) {
    const bytes = new Uint8Array(await hit.arrayBuffer());
    if ((await sha256(bytes)) === file.sha256) return bytes;
    await cache?.delete(file.url);
  }
  say(`Downloading the ${what} (once)`);
  let bytes: Uint8Array;
  try {
    const res = await fetch(file.url, { credentials: "omit" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    bytes = new Uint8Array(await res.arrayBuffer());
  } catch (e) {
    throw new Download(`The ${what} didn't download (${e instanceof Error ? e.message : String(e)}). Try again, or upscale with Lanczos.`);
  }
  if ((await sha256(bytes)) !== file.sha256) throw new Integrity(`The ${what} that downloaded isn't the one Yama checked, so it wasn't used.`);
  await cache?.put(file.url, new Response(bytes as BodyInit)).catch(() => undefined);
  return bytes;
}

interface Session {
  run: (input: Float32Array, h: number, w: number) => Promise<Float32Array>;
  engine: "webgpu" | "wasm";
}

let session: Promise<Session> | null = null;

async function startSession(gpu: boolean, say: (label: string) => void): Promise<Session> {
  const model = await pinned(AI_MODEL, say, "AI upscaler");
  say("Starting the AI upscaler");
  if (gpu) {
    const ort = await import("yama-ort-webgpu");
    // The runtime and its glue, checked, handed over from memory: nothing else is loaded. Only the
    // GPU needs them, so if either won't download (or isn't the pinned file) the CPU runtime,
    // built into Yama, takes over: a plain error, which the page moves to the CPU.
    const gpuOnly = <T,>(p: Promise<T>) => p.catch((e: unknown) => Promise.reject(new Error(e instanceof Error ? e.message : String(e))));
    const glue = await gpuOnly(pinned(AI_GLUE, say, "GPU runtime's loader"));
    ort.env.wasm.wasmBinary = await gpuOnly(pinned(AI_RUNTIME, say, "GPU runtime"));
    ort.env.wasm.wasmPaths = { mjs: URL.createObjectURL(new Blob([glue as BlobPart], { type: "text/javascript" })) };
    ort.env.wasm.numThreads = 1;
    ort.env.logLevel = "error";
    const s = await ort.InferenceSession.create(model, { executionProviders: ["webgpu"], graphOptimizationLevel: "all" });
    return {
      engine: "webgpu",
      run: async (input, h, w) => {
        const out = await s.run({ [s.inputNames[0]!]: new ort.Tensor("float32", input, [1, 3, h, w]) });
        return (await out[s.outputNames[0]!]!.getData()) as Float32Array;
      },
    };
  }
  const ort = await import("onnxruntime-web/wasm");
  ort.env.wasm.wasmPaths = { wasm: wasmUrl };
  ort.env.wasm.numThreads = 1;
  ort.env.logLevel = "error";
  const s = await ort.InferenceSession.create(model, { executionProviders: ["wasm"], graphOptimizationLevel: "all" });
  return {
    engine: "wasm",
    run: async (input, h, w) => {
      const out = await s.run({ [s.inputNames[0]!]: new ort.Tensor("float32", input, [1, 3, h, w]) });
      return out[s.outputNames[0]!]!.data as Float32Array;
    },
  };
}

/**
 * The picture four times the size, by Real-ESRGAN, a tile at a time. Each tile is read with a
 * margin of its neighbours' pixels (edges repeated at the picture's sides) and only its middle is
 * kept, so the seams don't show; every tile has the same shape, so the GPU compiles once.
 */
async function aiUpscale(src: Pixels, s: Session, say: (label: string) => void): Promise<Pixels> {
  const tile = s.engine === "webgpu" ? 256 : 128;
  const pad = 12;
  const size = tile + 2 * pad;
  const W = src.width;
  const H = src.height;
  const out = new Uint8ClampedArray(W * 4 * H * 4 * 4);
  const input = new Float32Array(3 * size * size);
  const plane = size * size;
  const across = Math.ceil(W / tile);
  const down = Math.ceil(H / tile);
  let done = 0;
  for (let ty = 0; ty < down; ty++) {
    for (let tx = 0; tx < across; tx++) {
      const x0 = tx * tile - pad;
      const y0 = ty * tile - pad;
      for (let y = 0; y < size; y++) {
        const sy = Math.min(H - 1, Math.max(0, y0 + y));
        for (let x = 0; x < size; x++) {
          const sx = Math.min(W - 1, Math.max(0, x0 + x));
          const at = (sy * W + sx) * 4;
          const i = y * size + x;
          input[i] = src.data[at]! / 255;
          input[plane + i] = src.data[at + 1]! / 255;
          input[2 * plane + i] = src.data[at + 2]! / 255;
        }
      }
      const res = await s.run(input, size, size);
      const S = size * 4;
      const P = S * S;
      // The tile's middle, into its place in the picture four times the size.
      const keepW = Math.min(tile, W - tx * tile) * 4;
      const keepH = Math.min(tile, H - ty * tile) * 4;
      for (let y = 0; y < keepH; y++) {
        const oy = ty * tile * 4 + y;
        const row = (oy * W * 4 + tx * tile * 4) * 4;
        const ry = (pad * 4 + y) * S + pad * 4;
        for (let x = 0; x < keepW; x++) {
          const r = ry + x;
          const o = row + x * 4;
          out[o] = res[r]! * 255;
          out[o + 1] = res[P + r]! * 255;
          out[o + 2] = res[2 * P + r]! * 255;
          out[o + 3] = 255;
        }
      }
      done++;
      say(`AI upscaling (${s.engine === "webgpu" ? "GPU" : "CPU"}): part ${done} of ${across * down}`);
    }
  }
  return { data: out, width: W * 4, height: H * 4 };
}

/** The browser's own smoothing (bicubic or close to it), for "bicubic". */
function bicubic(src: Pixels, width: number, height: number): Pixels {
  const from = new OffscreenCanvas(src.width, src.height);
  from.getContext("2d")!.putImageData(new ImageData(src.data as Uint8ClampedArray<ArrayBuffer>, src.width, src.height), 0, 0);
  const to = new OffscreenCanvas(width, height);
  const ctx = to.getContext("2d")!;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(from, 0, 0, width, height);
  return { data: ctx.getImageData(0, 0, width, height).data, width, height };
}

async function process(job: ProcessJob, gpu: boolean, say: (label: string) => void): Promise<ProcessResult> {
  let px: Pixels = { data: new Uint8ClampedArray(job.pixels), width: job.width, height: job.height };
  let covered = false;
  if (job.cover) {
    const stamp = findStamp(px.data, px.width, px.height, { cardW: job.cardW, cardH: job.cardH });
    if (stamp) {
      covered = coverStamp(px.data, px.width, px.height, stamp, { notch: job.cover !== "spot", cardW: job.cardW, cardH: job.cardH });
    }
  }
  let engine: ProcessResult["engine"] = null;
  if (job.target && job.method !== "none") {
    const { width, height } = job.target;
    if (job.method === "ai") {
      session ??= startSession(gpu, say);
      const s = await session.catch((e) => {
        session = null;
        throw e;
      });
      engine = s.engine;
      px = await aiUpscale(px, s, say);
      px = lanczosResize(px, width, height);
    } else if (job.method === "bicubic") {
      px = bicubic(px, width, height);
    } else {
      px = lanczosResize(px, width, height);
    }
  }
  if (job.colour) adjustColour(px, job.colour);
  return { pixels: px.data.buffer as ArrayBuffer, width: px.width, height: px.height, covered, engine };
}

self.onmessage = async (e: MessageEvent<WorkerRequest>) => {
  const { id, job, gpu } = e.data;
  try {
    const done = await process(job, gpu, (progress) => post({ id, progress }));
    post({ id, done }, [done.pixels]);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // The GPU failed (its runtime wouldn't start or download, or the device was lost
    // mid-picture): the page moves the job to a CPU worker. The model, which the CPU needs too,
    // failing to download (or not being the pinned file) fails as it is.
    const gpuFailed = gpu && job.method === "ai" && !(err instanceof Integrity) && !(err instanceof Download);
    // A session that failed is never reused: the next picture starts afresh.
    if (job.method === "ai") session = null;
    post({ id, error: message, gpuFailed });
  }
};
