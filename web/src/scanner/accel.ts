// Where the scanner's models run, and the GPU tier in the browser (docs/plans/scanner-hardware-accel.md).
//
// The web scanner runs its models with onnxruntime-web's WASM build on one thread: built into Yama,
// nothing more to download, and the same answer everywhere. Where a device's choice (Scan settings,
// Models, "Run the card finder and art model on the GPU") turns it on and the browser exposes a real
// hardware WebGPU adapter (not a software fallback such as SwiftShader), the card finder and the art
// model also get a WebGPU session (gpuRuntime.ts: onnxruntime-web's WebGPU build, its runtime fetched
// once, pinned by SHA-256). Nothing is trusted because it compiled: each GPU session runs a warm-up
// on a made-up input beside the WASM one and runs only when every output is a number and within the
// parity floor (cosine 0.99) of the CPU's. A GPU session that later fails (the device lost, out of
// memory on iOS Safari's WebKit) or gives anything but numbers hands that run and every later one
// back to WASM, which stays loaded for that. Every tensor handed to or got from the GPU session is
// disposed once read.
//
// The report has the Android app's shape (AcceleratorStatus.java, nativeCamera.ts): the tier running
// (`gpu` or `cpu`; the app adds `npu`), the engine, the vendor, and every tier tried with why not.

export type AccelTier = "npu" | "gpu" | "cpu";

export interface AccelTry {
  tier: AccelTier;
  engine: string;
  ok: boolean;
  /** A warm run's milliseconds, when it ran. */
  ms?: number;
  reason?: string;
}

/** Where one model runs (the app's AcceleratorStatus.toJson, or this file's). */
export interface AccelReport {
  active: AccelTier;
  engine: string;
  /** The GPU's vendor (WebGPU's adapter info), or the phone's NPU vendor in the app. */
  vendor: string | null;
  tried: AccelTry[];
}

/** Where each of the web scanner's models runs (null: not loaded, or a worker from before this). */
export interface WebAccel {
  detector: AccelReport | null;
  embed: AccelReport | null;
  look?: AccelReport | null;
}

export const ENGINE_WEBGPU = "onnxruntime-web-webgpu";
export const ENGINE_WASM = "onnxruntime-web-wasm";

/** Cosine floors against the CPU's answer: a float (FP32 or FP16) model, and an INT8 one. */
export const PARITY_FLOAT = 0.99;
export const PARITY_INT8 = 0.97;

/** This device's choice to run the scanner's models on the GPU; off by default (an opt-in). */
export const GPU_KEY = "yama.scan.gpu";

export function savedGpu(): boolean {
  try {
    return localStorage.getItem(GPU_KEY) === "on";
  } catch {
    return false;
  }
}

export function saveGpu(on: boolean) {
  try {
    if (on) localStorage.setItem(GPU_KEY, "on");
    else localStorage.removeItem(GPU_KEY);
  } catch {
    /* storage off: the GPU stays off */
  }
}

/** The parts of WebGPU's adapter this reads (browsers differ in which they have). */
interface AdapterLike {
  info?: { vendor?: string; architecture?: string; description?: string; device?: string; isFallbackAdapter?: boolean };
  isFallbackAdapter?: boolean;
  requestAdapterInfo?: () => Promise<{ vendor?: string; architecture?: string; description?: string; device?: string }>;
}
export interface GpuLike {
  requestAdapter(options?: { powerPreference?: string }): Promise<AdapterLike | null>;
}

/** Software renderers that call themselves adapters. */
const SOFTWARE = /swiftshader|llvmpipe|lavapipe|softpipe|software|basic render|microsoft basic/i;

/**
 * Whether this browser has a real hardware WebGPU adapter: one that exists, isn't flagged as a
 * fallback adapter, and doesn't name a software renderer. Says why not.
 */
export async function hardwareAdapter(gpu: GpuLike | undefined = (globalThis.navigator as { gpu?: GpuLike } | undefined)?.gpu): Promise<{ ok: true; vendor: string | null } | { ok: false; reason: string }> {
  if (!gpu?.requestAdapter) return { ok: false, reason: "this browser has no WebGPU" };
  let adapter: AdapterLike | null;
  try {
    adapter = await gpu.requestAdapter({ powerPreference: "high-performance" });
  } catch (e) {
    return { ok: false, reason: `WebGPU refused an adapter (${messageOf(e)})` };
  }
  if (!adapter) return { ok: false, reason: "WebGPU has no adapter here" };
  let info = adapter.info;
  if (!info && adapter.requestAdapterInfo) info = await adapter.requestAdapterInfo().catch(() => undefined);
  if (adapter.isFallbackAdapter || info?.isFallbackAdapter) return { ok: false, reason: "the WebGPU adapter is a software fallback" };
  const named = [info?.vendor, info?.architecture, info?.description, info?.device].filter(Boolean).join(" ");
  if (SOFTWARE.test(named)) return { ok: false, reason: `the WebGPU adapter is a software renderer (${named})` };
  return { ok: true, vendor: info?.vendor || null };
}

export const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The cosine of two vectors; two all-zero vectors agree (1), one all-zero against another doesn't (0). */
export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  if (na === 0 && nb === 0) return 1;
  if (na === 0 || nb === 0) return 0;
  return dot / Math.sqrt(na * nb);
}

/** "NaN" or "infinity" when a value is one, else null. */
export function notNumbers(outs: readonly ArrayLike<number>[]): string | null {
  for (const o of outs) {
    for (let i = 0; i < o.length; i += 1) {
      const v = o[i]!;
      if (Number.isNaN(v)) return "NaN";
      if (!Number.isFinite(v)) return "infinity";
    }
  }
  return null;
}

/** Why `got` isn't `want` within `floor` (null when it is): outputs, values, numbers, then each output's cosine. */
export function disagreement(want: readonly ArrayLike<number>[], got: readonly ArrayLike<number>[], floor: number): string | null {
  if (got.length !== want.length) return `gave ${got.length} outputs, not ${want.length}`;
  const bad = notNumbers(got);
  if (bad) return `gave ${bad}`;
  for (let i = 0; i < want.length; i += 1) {
    if (got[i]!.length !== want[i]!.length) return `output ${i} has ${got[i]!.length} values, not ${want[i]!.length}`;
    const c = cosine(want[i]!, got[i]!);
    if (!(c >= floor)) return `output ${i}'s cosine with the CPU's is ${c.toFixed(4)}, under ${floor}`;
  }
  return null;
}

/** `n` made-up bytes, the same every time: a textured warm-up input, so no output is all zeros. */
export function textured(n: number, seed = 20261210): Uint8Array {
  const out = new Uint8Array(n);
  let s = seed >>> 0;
  for (let i = 0; i < n; i += 1) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    out[i] = s >>> 24;
  }
  return out;
}

/** A tensor as onnxruntime-web hands it over: its type, data and shape. */
export interface TensorLike {
  readonly type: string;
  readonly data: unknown;
  readonly dims: readonly number[];
  dispose?(): void;
}

/** The parts of an onnxruntime-web session this uses (recognizer.ts's `Session`). */
export interface SessionLike {
  readonly inputNames: readonly string[];
  readonly outputNames?: readonly string[];
  run(feeds: Record<string, unknown>): Promise<Record<string, TensorLike>>;
  release?(): Promise<void>;
}

export type TensorCtor = new (type: never, data: never, dims: readonly number[]) => unknown;

/** onnxruntime-web's WebGPU build, loaded (gpuRuntime.ts). */
export interface GpuOrt {
  /** Compile a graph for the GPU. */
  create(graph: Uint8Array): Promise<SessionLike>;
  Tensor: TensorCtor;
  vendor: string | null;
  /** Hear once if the GPU device is lost. */
  onLost(listener: (why: string) => void): void;
}

const isNumbers = (d: unknown): d is Float32Array | Float64Array | Int32Array | Uint8Array | Int8Array | Uint16Array | Int16Array | Uint32Array =>
  ArrayBuffer.isView(d) && !(d instanceof DataView) && !(d instanceof BigInt64Array) && !(d instanceof BigUint64Array);

/** An output's values as numbers, for comparing (int64 ones as numbers too). */
function valuesOf(t: TensorLike): ArrayLike<number> {
  const d = t.data;
  if (d instanceof BigInt64Array || d instanceof BigUint64Array) return Array.from(d, Number);
  if (isNumbers(d)) return d;
  return [];
}

/** A copy of a tensor's data that outlives the tensor (its dispose lets the original go). */
function copyOf(d: unknown): unknown {
  return ArrayBuffer.isView(d) && !(d instanceof DataView) ? (d as unknown as { slice(): unknown }).slice() : d;
}

/** The session's outputs in its own order (outputNames), else as they came. */
function ordered(out: Record<string, TensorLike>, names?: readonly string[]): TensorLike[] {
  return names?.length ? names.map((n) => out[n]!).filter(Boolean) : Object.values(out);
}

/** A session that runs on the GPU while it can, and on the CPU's session from the first failure on. */
class Accelerated implements SessionLike {
  readonly inputNames: readonly string[];
  readonly outputNames?: readonly string[];
  private gpu: SessionLike | null;

  constructor(
    private readonly cpu: SessionLike,
    gpu: SessionLike,
    private readonly gpuOrt: GpuOrt,
    private readonly cpuTensor: TensorCtor,
    readonly report: AccelReport,
  ) {
    this.gpu = gpu;
    this.inputNames = cpu.inputNames;
    this.outputNames = cpu.outputNames;
  }

  async run(feeds: Record<string, unknown>): Promise<Record<string, TensorLike>> {
    const g = this.gpu;
    if (g) {
      let why: string;
      const handed = toGpu(feeds, this.gpuOrt.Tensor);
      try {
        const out = await g.run(handed);
        const back: Record<string, TensorLike> = {};
        let bad: string | null = null;
        for (const [name, t] of Object.entries(out)) {
          const data = copyOf(t.data);
          t.dispose?.();
          if (!bad && (data instanceof Float32Array || data instanceof Float64Array)) bad = notNumbers([data]);
          back[name] = new this.cpuTensor(t.type as never, data as never, t.dims) as TensorLike;
        }
        if (!bad) return back;
        why = `gave ${bad} while running`;
      } catch (e) {
        why = `failed while running: ${messageOf(e)}`;
      } finally {
        for (const t of Object.values(handed)) t.dispose?.();
      }
      this.demote(why);
    }
    return this.cpu.run(feeds);
  }

  /** Hand every later run to the CPU, for good, and say why. */
  demote(why: string) {
    const g = this.gpu;
    if (!g) return;
    this.gpu = null;
    this.report.tried.push({ tier: "gpu", engine: ENGINE_WEBGPU, ok: false, reason: why });
    this.report.active = "cpu";
    this.report.engine = ENGINE_WASM;
    void g.release?.().catch(() => undefined);
  }

  async release() {
    const g = this.gpu;
    this.gpu = null;
    await g?.release?.().catch(() => undefined);
    await this.cpu.release?.();
  }
}

/** The same feeds as the GPU build's own tensors (the two builds don't take each other's). */
function toGpu(feeds: Record<string, unknown>, Tensor: TensorCtor): Record<string, TensorLike> {
  const out: Record<string, TensorLike> = {};
  for (const [name, t] of Object.entries(feeds)) {
    const f = t as TensorLike;
    out[name] = new Tensor(f.type as never, f.data as never, f.dims) as TensorLike;
  }
  return out;
}

const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

/** Run twice and time the second (the first sets up the kernels); every output's values, copied. */
async function warmRun(session: SessionLike, feeds: Record<string, unknown>, clock: () => number): Promise<{ values: ArrayLike<number>[]; ms: number }> {
  const first = await session.run(feeds);
  for (const t of Object.values(first)) t.dispose?.();
  const t0 = clock();
  const out = await session.run(feeds);
  const ms = clock() - t0;
  const values = ordered(out, session.outputNames).map((t) => {
    const v = valuesOf(t);
    const kept = Array.from(v);
    return kept;
  });
  for (const t of Object.values(out)) t.dispose?.();
  return { values, ms };
}

const round1 = (ms: number) => Math.round(ms * 10) / 10;

/**
 * The session a model of the web scanner runs with, and where it runs. With no GPU (`gpu` null:
 * off, or no hardware adapter, or its runtime didn't load: `skipped` says which) the CPU's session
 * as it is, at no cost. With one, the graph compiled for the GPU too, both warmed on `warm`, and the
 * GPU's kept only if it agrees with the CPU within `floor`.
 */
export async function accelerate(opts: {
  cpu: SessionLike;
  cpuTensor: TensorCtor;
  gpu: GpuOrt | null;
  skipped?: string;
  graph: Uint8Array;
  warm: Record<string, unknown>;
  floor?: number;
  clock?: () => number;
}): Promise<{ session: SessionLike; report: AccelReport }> {
  const { cpu, gpu } = opts;
  const clock = opts.clock ?? now;
  const report: AccelReport = { active: "cpu", engine: ENGINE_WASM, vendor: gpu?.vendor ?? null, tried: [] };
  if (!gpu) {
    report.tried.push({ tier: "gpu", engine: ENGINE_WEBGPU, ok: false, reason: opts.skipped ?? "off in Scan settings" }, { tier: "cpu", engine: ENGINE_WASM, ok: true });
    return { session: cpu, report };
  }
  const want = await warmRun(cpu, opts.warm, clock);
  const cpuTry: AccelTry = { tier: "cpu", engine: ENGINE_WASM, ok: true, ms: round1(want.ms) };
  let g: SessionLike | null = null;
  try {
    g = await gpu.create(opts.graph);
    const got = await warmRun(g, toGpu(opts.warm, gpu.Tensor), clock);
    const why = disagreement(want.values, got.values, opts.floor ?? PARITY_FLOAT);
    if (why) {
      report.tried.push({ tier: "gpu", engine: ENGINE_WEBGPU, ok: false, ms: round1(got.ms), reason: why });
    } else {
      report.tried.push({ tier: "gpu", engine: ENGINE_WEBGPU, ok: true, ms: round1(got.ms) }, { ...cpuTry, reason: "kept as the reference and fallback" });
      report.active = "gpu";
      report.engine = ENGINE_WEBGPU;
      const s = new Accelerated(cpu, g, gpu, opts.cpuTensor, report);
      gpu.onLost((lost) => s.demote(`the GPU device was lost (${lost})`));
      return { session: s, report };
    }
  } catch (e) {
    report.tried.push({ tier: "gpu", engine: ENGINE_WEBGPU, ok: false, reason: `didn't start: ${messageOf(e)}` });
  }
  await g?.release?.().catch(() => undefined);
  report.tried.push(cpuTry);
  return { session: cpu, report };
}

const TIER_WORDS: Record<AccelTier, string> = { npu: "the NPU", gpu: "the GPU", cpu: "the CPU" };

/** A report in words, for Scan settings: "On the GPU (onnxruntime-web-webgpu), 4.1 ms; the CPU kept as fallback." */
export function accelLine(r: AccelReport | null | undefined): string | undefined {
  if (!r) return undefined;
  const ran = r.tried.find((t) => t.ok && t.tier === r.active && t.engine === r.engine);
  const head = `On ${TIER_WORDS[r.active]} (${r.engine}${r.vendor ? `, ${r.vendor}` : ""})${ran?.ms != null ? `, ${ran.ms} ms a warm run` : ""}.`;
  const not = r.tried.filter((t) => !t.ok).map((t) => `${TIER_WORDS[t.tier]}: ${t.reason ?? "no"}`);
  return not.length ? `${head} Not ${not.join("; ")}.` : head;
}

/** Whether a report is one this file or the app wrote (the bridge's answer, or a worker's). */
export function isAccelReport(v: unknown): v is AccelReport {
  if (!v || typeof v !== "object") return false;
  const r = v as Record<string, unknown>;
  return (r.active === "npu" || r.active === "gpu" || r.active === "cpu") && typeof r.engine === "string" && Array.isArray(r.tried);
}
