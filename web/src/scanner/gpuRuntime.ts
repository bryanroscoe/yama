// The scanner's GPU tier in a worker (accel.ts, docs/plans/scanner-hardware-accel.md): onnxruntime-web's
// WebGPU build, loaded only on a device that chose "Try the GPU in the browser" and has a hardware adapter. Its
// runtime isn't in Yama's build: it's the print upscaler's pinned copy (ortWebgpu.ts), fetched once
// and checked by SHA-256. The WASM build the scanner always runs stays the fallback, so a failure
// here only means the CPU runs, as it does without a GPU.
//
// The GPU device is made here from the very adapter hardwareAdapter checked (not a software
// fallback) and handed to every session in its WebGPU execution provider's options (`{ name:
// "webgpu", device }`: onnxruntime-web 1.31 picks a session's device from there, not from
// env.webgpu.device), so its sessions run on that one, and its loss is watched from the moment it
// exists. Each graph is compiled with the CPU fallback turned off first, so a session called the
// GPU's runs all of its graph there; a graph WebGPU can't take all of is compiled again with it on
// and says so (`partOnCpu`, accel.ts's ENGINE_WEBGPU_PART). The compute passes the device is given
// are counted (`passCounter`), so accel.ts can check such a session gives the GPU any work at all
// before calling it a GPU session.

import { fetchPinned, GPU_CACHE, GPU_GLUE, GPU_RUNTIME, PinnedIntegrity } from "../ortWebgpu";
import { hardwareAdapter, messageOf, type AdapterLike, type GpuOrt, type GpuSession, type TensorCtor } from "./accel";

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

/** The limits onnxruntime-web's own device asks of its adapter: the adapter's most, as it would. */
const LIMITS = [
  "maxComputeWorkgroupStorageSize",
  "maxComputeWorkgroupsPerDimension",
  "maxStorageBufferBindingSize",
  "maxBufferSize",
  "maxComputeInvocationsPerWorkgroup",
  "maxComputeWorkgroupSizeX",
  "maxComputeWorkgroupSizeY",
  "maxComputeWorkgroupSizeZ",
];
const FEATURES = ["shader-f16", "subgroups"];

interface DeviceLike {
  lost?: Promise<{ message?: string; reason?: string }>;
  createCommandEncoder?: (...args: unknown[]) => { beginComputePass?: (...args: unknown[]) => unknown };
}

/**
 * Counts the compute passes `device` is given from now on (every GPU kernel onnxruntime-web runs is
 * one): its command encoders' `beginComputePass`, wrapped on this device alone. Null where the
 * device has no command encoders to wrap (nothing can be counted).
 */
export function passCounter(device: DeviceLike): (() => number) | null {
  const make = device.createCommandEncoder;
  if (typeof make !== "function") return null;
  let passes = 0;
  device.createCommandEncoder = function (this: unknown, ...args: unknown[]) {
    const encoder = make.apply(this === undefined ? device : this, args);
    const begin = encoder?.beginComputePass;
    if (typeof begin === "function") {
      encoder.beginComputePass = function (this: unknown, ...a: unknown[]) {
        passes += 1;
        return begin.apply(this === undefined ? encoder : this, a);
      };
    }
    return encoder;
  };
  return () => passes;
}

/**
 * The session options for a graph on `device`: the WebGPU execution provider given that device
 * (onnxruntime-web 1.31 takes a custom device only there), and with `strict`, no CPU fallback.
 */
export function sessionOptions(device: unknown, strict: boolean) {
  return {
    executionProviders: [{ name: "webgpu", device }],
    graphOptimizationLevel: "all",
    ...(strict ? { extra: { session: { disable_cpu_ep_fallback: "1" } } } : {}),
  } as const;
}

/** A device on `adapter` with what onnxruntime-web asks for, as far as the adapter has it. */
export async function deviceOn(adapter: AdapterLike): Promise<DeviceLike> {
  if (!adapter.requestDevice) throw new Error("the WebGPU adapter can't make a device");
  const requiredLimits: Record<string, number> = {};
  for (const k of LIMITS) {
    const v = adapter.limits?.[k];
    if (typeof v === "number") requiredLimits[k] = v;
  }
  const requiredFeatures = FEATURES.filter((f) => adapter.features?.has(f));
  return (await adapter.requestDevice({ requiredLimits, requiredFeatures })) as DeviceLike;
}

/** Hears a device's loss: listeners added before it get it when it comes, and ones added after it get it at once. */
export function lossWatch(device: DeviceLike) {
  const listeners = new Set<(why: string) => void>();
  let lost: string | null = null;
  void Promise.resolve(device.lost)
    .then((info) => {
      if (!info) return;
      lost = info.message || info.reason || "lost";
      for (const l of listeners) l(lost);
      listeners.clear();
    })
    .catch(() => undefined);
  return (listener: (why: string) => void) => {
    if (lost != null) {
      const why = lost;
      queueMicrotask(() => listener(why));
    } else listeners.add(listener);
  };
}

async function start(): Promise<GpuOrt> {
  const found = await hardwareAdapter();
  if (!found.ok) throw new Error(found.reason);
  let glue: Uint8Array;
  let runtime: Uint8Array;
  try {
    glue = await fetchPinned(GPU_GLUE, GPU_CACHE);
    runtime = await fetchPinned(GPU_RUNTIME, GPU_CACHE);
  } catch (e) {
    throw new Error(e instanceof PinnedIntegrity ? "the GPU runtime that downloaded isn't the one Yama checked" : `the GPU runtime didn't download (${messageOf(e)})`);
  }
  let device: DeviceLike;
  try {
    device = await deviceOn(found.adapter);
  } catch (e) {
    throw new Error(`WebGPU refused a device (${messageOf(e)})`);
  }
  const onLost = lossWatch(device);
  const passes = passCounter(device);
  const ort = await import("yama-ort-webgpu");
  ort.env.wasm.wasmBinary = runtime;
  ort.env.wasm.wasmPaths = { mjs: URL.createObjectURL(new Blob([glue as BlobPart], { type: "text/javascript" })) };
  ort.env.wasm.numThreads = 1;
  ort.env.logLevel = "warning";
  // The checked adapter, before any session: onnxruntime-web checks for WebGPU on it rather than asking
  // for its own. The device itself goes in each session's options (`sessionOptions`).
  const webgpu = ort.env.webgpu as unknown as { adapter?: unknown };
  webgpu.adapter = found.adapter;
  type Options = Parameters<typeof ort.InferenceSession.create>[1];
  return {
    vendor: found.vendor,
    Tensor: ort.Tensor as unknown as TensorCtor,
    async create(graph) {
      try {
        // All of the graph on the GPU, or this fails.
        const s = await ort.InferenceSession.create(graph, sessionOptions(device, true) as unknown as Options);
        return s as unknown as GpuSession;
      } catch (strict) {
        let s: GpuSession;
        try {
          s = (await ort.InferenceSession.create(graph, sessionOptions(device, false) as unknown as Options)) as unknown as GpuSession;
        } catch {
          throw strict;
        }
        return Object.assign(s, { partOnCpu: true });
      }
    },
    onLost,
    ...(passes ? { computePasses: passes } : {}),
  };
}
