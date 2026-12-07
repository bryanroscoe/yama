// The picture work a PDF needs, in a worker (upscale.worker.ts): painting out a holo stamp,
// bringing a picture below the PDF's resolution up to it, and its colour. Bryan, 7 Dec 2026: "good
// upscalers, including AI upscalers ... and all the standard upscalers ... Ideally we would stick
// to 1,200."
//
// The AI upscaler is Real-ESRGAN's realesr-general-x4v3 (BSD-3-Clause, Xintao Wang), run in the
// browser with onnxruntime-web: on the GPU (WebGPU) where the browser has one, else on the CPU.
// Neither the model nor the GPU runtime ships in Yama's build (they'd add 35 MB to every Android
// web update): the first AI upscale downloads them from Hugging Face and jsDelivr, pinned and
// checked byte for byte by SHA-256, and keeps them in the Cache API.
import type { Colour, Upscale } from "@yama/core/print";

/** A file the worker downloads once, checked by its SHA-256. */
export interface Pinned {
  url: string;
  size: number;
  sha256: string;
}

/**
 * realesr-general-x4v3 as ONNX (fp32, opset 17, input "input" NCHW 0..1, output 4x). Converted
 * from the official release (github.com/xinntao/Real-ESRGAN v0.2.5.0, realesr-general-x4v3.pth,
 * SHA-256 8dc7edb9...) by skillsafe-ai; checked on 7 Dec 2026: every tensor equals the official
 * weights exactly, and its output matches the converter's PyTorch reference to 5e-6.
 */
export const AI_MODEL: Pinned = {
  url: "https://huggingface.co/skillsafe-ai/realesr-general-x4v3/resolve/042a40bc4c918349ad3e2e607a68ae509a4c27b5/model.onnx",
  size: 4866428,
  sha256: "a946f7a9397021b9b6b7e71df3d2821b04cc09ff244423b7ca79cb191ce4a00e",
};

/** The version of onnxruntime-web in package-lock.json: its WebGPU runtime must match the JS that loads it (upscaler.test.ts checks). */
export const ORT_VERSION = "1.31.1";

/** onnxruntime-web's WebGPU (asyncify) runtime, the same bytes as node_modules' copy. */
export const AI_RUNTIME: Pinned = {
  url: `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist/ort-wasm-simd-threaded.asyncify.wasm`,
  size: 28747738,
  sha256: "ca319e9539cd0f1e291cf56074760121eaf39650f5dbf84b6e52c07f4b2944ec",
};

/** Its JavaScript glue, the same bytes as node_modules' copy. */
export const AI_GLUE: Pinned = {
  url: `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist/ort-wasm-simd-threaded.asyncify.mjs`,
  size: 53457,
  sha256: "59cf781530e1a16df2a291d78798e3ec1152467edaec402d6f9599d85047c302",
};

/** Also listed in public/sw.js, so the service worker's clean-up keeps it. */
export const UPSCALE_CACHE = "yama-upscale-v1";

export interface ProcessJob {
  pixels: ArrayBuffer;
  width: number;
  height: number;
  /** Paint out a holo stamp if the picture has one. */
  cover: boolean;
  /** The card the picture shows (mm), to find its stamp. */
  cardW: number;
  cardH: number;
  method: Upscale;
  /** The size to bring it to; null leaves it. */
  target: { width: number; height: number } | null;
  colour: Colour | null;
}

export interface ProcessResult {
  pixels: ArrayBuffer;
  width: number;
  height: number;
  /** A stamp was found and painted out. */
  covered: boolean;
  /** Where the AI ran, when it ran. */
  engine: "webgpu" | "wasm" | null;
}

export type WorkerRequest = { id: number; job: ProcessJob; gpu: boolean };
export type WorkerReply =
  | { id: number; done: ProcessResult }
  | { id: number; error: string; gpuFailed?: boolean }
  | { id: number; progress: string };

let worker: Worker | null = null;
let gpu = true;
let next = 1;
const waiting = new Map<number, { resolve: (r: ProcessResult) => void; reject: (e: Error) => void; onProgress?: (label: string) => void; job: ProcessJob }>();
/** One job at a time: each holds a full-size picture or two, and the AI wants the whole GPU. */
let queue: Promise<unknown> = Promise.resolve();

function start(): Worker {
  const w = new Worker(new URL("./upscale.worker.ts", import.meta.url), { type: "module" });
  w.onmessage = (e: MessageEvent<WorkerReply>) => {
    const m = e.data;
    const job = waiting.get(m.id);
    if (!job) return;
    if ("progress" in m) return job.onProgress?.(m.progress);
    waiting.delete(m.id);
    if ("done" in m) return job.resolve(m.done);
    // The GPU runtime failed to start: a fresh worker on the CPU runtime takes the job (the two
    // can't share one worker).
    if (m.gpuFailed && gpu) {
      gpu = false;
      w.terminate();
      worker = null;
      void send(job.job, job.onProgress).then(job.resolve, job.reject);
      return;
    }
    job.reject(new Error(m.error));
  };
  w.onerror = (e) => {
    for (const [, job] of waiting) job.reject(new Error(e.message || "The picture worker stopped."));
    waiting.clear();
    worker = null;
  };
  return w;
}

function send(job: ProcessJob, onProgress?: (label: string) => void): Promise<ProcessResult> {
  worker ??= start();
  const id = next++;
  return new Promise((resolve, reject) => {
    waiting.set(id, { resolve, reject, onProgress, job });
    // The pixels move to the worker; a GPU fallback needs them again, so send a copy.
    const msg: WorkerRequest = { id, job: { ...job, pixels: job.method === "ai" && gpu ? job.pixels.slice(0) : job.pixels }, gpu };
    worker!.postMessage(msg, [msg.job.pixels]);
  });
}

/** Run a picture through the worker, after any job already waiting. */
export function processPicture(job: ProcessJob, onProgress?: (label: string) => void, signal?: AbortSignal): Promise<ProcessResult> {
  const run = queue.then(() => {
    signal?.throwIfAborted();
    return send(job, onProgress);
  });
  queue = run.catch(() => undefined);
  return run;
}

/** Stop the worker (a print was stopped): anything waiting fails, and the next job starts a fresh one. */
export function stopWorker() {
  worker?.terminate();
  worker = null;
  for (const [, job] of waiting) job.reject(new DOMException("Stopped", "AbortError"));
  waiting.clear();
}
