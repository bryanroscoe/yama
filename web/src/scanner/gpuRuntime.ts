// The scanner's GPU tier in a worker (accel.ts, docs/plans/scanner-hardware-accel.md): onnxruntime-web's
// WebGPU build, loaded only on a device that chose it and has a hardware adapter. Its runtime isn't in
// Yama's build: it's the print upscaler's pinned copy (ortWebgpu.ts), fetched once and checked by
// SHA-256. The WASM build the scanner always runs stays the fallback, so a failure here only means
// the CPU runs, as it does without a GPU.

import { fetchPinned, GPU_CACHE, GPU_GLUE, GPU_RUNTIME, PinnedIntegrity } from "../ortWebgpu";
import { hardwareAdapter, messageOf, type GpuOrt, type SessionLike, type TensorCtor } from "./accel";

let loading: Promise<GpuOrt> | null = null;

/**
 * onnxruntime-web's WebGPU build, ready to compile graphs for the GPU, or rejects with why not (no
 * hardware adapter, the runtime didn't download or isn't the pinned file, WebGPU refused a device).
 * Loaded once per worker.
 */
export function loadGpuOrt(): Promise<GpuOrt> {
  return (loading ??= start().catch((e: unknown) => {
    loading = null;
    throw e;
  }));
}

async function start(): Promise<GpuOrt> {
  const adapter = await hardwareAdapter();
  if (!adapter.ok) throw new Error(adapter.reason);
  let glue: Uint8Array;
  let runtime: Uint8Array;
  try {
    glue = await fetchPinned(GPU_GLUE, GPU_CACHE);
    runtime = await fetchPinned(GPU_RUNTIME, GPU_CACHE);
  } catch (e) {
    throw new Error(e instanceof PinnedIntegrity ? "the GPU runtime that downloaded isn't the one Yama checked" : `the GPU runtime didn't download (${messageOf(e)})`);
  }
  const ort = await import("yama-ort-webgpu");
  ort.env.wasm.wasmBinary = runtime;
  ort.env.wasm.wasmPaths = { mjs: URL.createObjectURL(new Blob([glue as BlobPart], { type: "text/javascript" })) };
  ort.env.wasm.numThreads = 1;
  ort.env.logLevel = "warning";
  const lost = new Set<(why: string) => void>();
  let watching = false;
  /** Once the first session has made the device, hear if it's lost. */
  const watch = () => {
    if (watching) return;
    watching = true;
    const device = (ort.env.webgpu as { device?: unknown }).device;
    void Promise.resolve(device)
      .then((d) => (d as { lost?: Promise<{ message?: string; reason?: string }> } | undefined)?.lost)
      .then((info) => {
        if (!info) return;
        const why = info.message || info.reason || "lost";
        for (const l of lost) l(why);
        lost.clear();
      })
      .catch(() => undefined);
  };
  return {
    vendor: adapter.vendor,
    Tensor: ort.Tensor as unknown as TensorCtor,
    async create(graph) {
      const s = await ort.InferenceSession.create(graph, { executionProviders: ["webgpu"], graphOptimizationLevel: "all" });
      watch();
      return s as unknown as SessionLike;
    },
    onLost(listener) {
      lost.add(listener);
    },
  };
}
