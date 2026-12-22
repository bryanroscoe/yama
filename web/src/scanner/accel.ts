// Where the scanner's models run, and the GPU tier in the browser (docs/plans/scanner-hardware-accel.md).
//
// The web scanner runs its models with onnxruntime-web's WASM build on one thread: built into Yama,
// nothing more to download, and the same answer everywhere. When a device opts in ("Try the GPU
// in the browser" in Scan settings, Models), wherever the browser exposes a real hardware WebGPU
// adapter (not a software fallback such as SwiftShader) the card finder, the art model and the look
// model also get a WebGPU session (gpuRuntime.ts: onnxruntime-web's WebGPU build, its runtime
// fetched once, pinned by SHA-256, on a device made from that verified adapter). Nothing is trusted
// because it compiled: each GPU session runs a warm-up on a made-up input beside the WASM one and
// runs only when every output is a number, agrees with the CPU's (cosine >= PARITY_FLOAT/INT8 or
// card finder geometry within tolerances), and is actually faster than the CPU (especially for
// partial `webgpu+cpu` sessions, which pay dynamic-shape and readback overhead on real frames). A
// GPU session that later fails (the device lost, even mid-run, out of memory on iOS Safari's
// WebKit) or gives anything but numbers hands that run and every later one back to WASM, which stays
// loaded for that, and the worker says so at once. Every tensor made for or got from the GPU session
// is disposed, on every path, including a run's late outputs after the device's loss ended the wait
// for them. A session WebGPU took only part of is kept only if its warm-up, with the device to
// itself, gave the GPU work (`computePasses`); otherwise it isn't a GPU session.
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

/**
 * This device's choice of where the scanner's models run: CPU by default, or `"on"` when the device
 * opted in to trying WebGPU in Scan settings.
 */
export const GPU_KEY = "yama.scan.gpu";
const GPU_ON = "on";

/** Whether this device opted in to trying the GPU (off by default). */
export function savedGpu(): boolean {
  try {
    return localStorage.getItem(GPU_KEY) === GPU_ON;
  } catch {
    return false;
  }
}

/** Try the GPU (`true`), or run on the CPU only (`false`, the default). */
export function saveGpu(on: boolean) {
  try {
    if (on) localStorage.setItem(GPU_KEY, GPU_ON);
    else localStorage.removeItem(GPU_KEY);
  } catch {
    /* storage off: the default stands */
  }
}

/** Why the GPU wasn't tried on a device where WebGPU isn't enabled. */
export const GPU_OFF_REASON = "off in Scan settings";

/** The parts of WebGPU's adapter this reads (browsers differ in which they have). */
export interface AdapterLike {
  info?: { vendor?: string; architecture?: string; description?: string; device?: string; isFallbackAdapter?: boolean };
  isFallbackAdapter?: boolean;
  requestAdapterInfo?: () => Promise<{ vendor?: string; architecture?: string; description?: string; device?: string }>;
  limits?: Record<string, number>;
  features?: { has(name: string): boolean };
  requestDevice?: (descriptor?: { requiredLimits?: Record<string, number>; requiredFeatures?: string[] }) => Promise<unknown>;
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
export async function hardwareAdapter(
  gpu: GpuLike | undefined = (globalThis.navigator as { gpu?: GpuLike } | undefined)?.gpu,
): Promise<{ ok: true; vendor: string | null; adapter: AdapterLike } | { ok: false; reason: string }> {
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
  return { ok: true, vendor: info?.vendor || null, adapter };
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

/**
 * The worst cosine between the rows of two outputs shaped `dims`. An art embedding is a row per frame
 * cut, each searched on its own: over all of it at once, sixteen right rows hide a wrong one.
 */
function worstRow(want: ArrayLike<number>, got: ArrayLike<number>, dims?: readonly number[]): number {
  const width = dims?.length === 2 && dims[0]! > 1 ? dims[1]! : want.length;
  let worst = 1;
  for (let at = 0; at < want.length; at += width) {
    const row = (v: ArrayLike<number>) => Array.prototype.slice.call(v, at, at + width) as number[];
    worst = Math.min(worst, cosine(row(want), row(got)));
  }
  return worst;
}

/** Whether every value of every output is 0: what a GPU that did no work gives, and no model here ever does. */
export const onlyZeros = (outs: readonly ArrayLike<number>[]): boolean => outs.length > 0 && outs.every((o) => Array.prototype.every.call(o, (v: number) => v === 0));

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

/**
 * How far a geometry output (the card finder's corners, direction, centre and size) may be from the
 * CPU's: `GEOMETRY_ABS` plus a share of the output's own scale (its largest value from the CPU),
 * `GEOMETRY_REL` for a float model, `GEOMETRY_REL_INT8` for an INT8 one. A cosine can't judge these:
 * corners scaled up, or a size of 100 where the CPU says 10, point the same way.
 */
export const GEOMETRY_ABS = 0.05;
export const GEOMETRY_REL = 0.02;
export const GEOMETRY_REL_INT8 = 0.05;

/** Why geometry output `i` (`got`) isn't the CPU's (`want`) within the tolerances, or null. */
function geometryOff(i: number, want: ArrayLike<number>, got: ArrayLike<number>, floor: number): string | null {
  let scale = 0;
  for (let j = 0; j < want.length; j += 1) scale = Math.max(scale, Math.abs(want[j]!));
  const tol = GEOMETRY_ABS + (floor >= PARITY_FLOAT ? GEOMETRY_REL : GEOMETRY_REL_INT8) * scale;
  for (let j = 0; j < want.length; j += 1) {
    const d = Math.abs(got[j]! - want[j]!);
    if (!(d <= tol)) return `output ${i}'s value ${j} is ${round4(got[j]!)}, the CPU's ${round4(want[j]!)}: more than ${round4(tol)} apart`;
  }
  return null;
}
const round4 = (v: number) => Math.round(v * 1e4) / 1e4;

/**
 * Why `got` isn't `want` within `floor` (null when it is): outputs, values, numbers, then each
 * output's cosine, row by row where `dims` say it has rows, or, with `geometry` (the card finder's
 * outputs), each value within the geometry tolerances of the CPU's.
 */
export function disagreement(want: readonly ArrayLike<number>[], got: readonly ArrayLike<number>[], floor: number, geometry = false, dims: readonly (readonly number[])[] = []): string | null {
  if (got.length !== want.length) return `gave ${got.length} outputs, not ${want.length}`;
  const bad = notNumbers(got);
  if (bad) return `gave ${bad}`;
  for (let i = 0; i < want.length; i += 1) {
    if (got[i]!.length !== want[i]!.length) return `output ${i} has ${got[i]!.length} values, not ${want[i]!.length}`;
    if (geometry) {
      const off = geometryOff(i, want[i]!, got[i]!, floor);
      if (off) return off;
      continue;
    }
    const c = worstRow(want[i]!, got[i]!, dims[i]);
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

/** A GPU session; `partOnCpu`: WebGPU couldn't take all of the graph, so onnxruntime-web runs some on its CPU. */
export interface GpuSession extends SessionLike {
  readonly partOnCpu?: boolean;
}

/** onnxruntime-web's WebGPU build, loaded (gpuRuntime.ts). */
export interface GpuOrt {
  /** Compile a graph for the GPU. */
  create(graph: Uint8Array): Promise<GpuSession>;
  Tensor: TensorCtor;
  vendor: string | null;
  /** Hear once if the GPU device is lost; told at once when it already has been. */
  onLost(listener: (why: string) => void): void;
  /**
   * How many compute passes the GPU device has been given so far (gpuRuntime.ts counts them): how a
   * session WebGPU took only part of is checked to run any of it on the GPU at all.
   */
  computePasses?(): number;
}

/** The engine of a GPU session that runs part of its graph on onnxruntime-web's CPU. */
export const ENGINE_WEBGPU_PART = "onnxruntime-web-webgpu+cpu";
const PART_ON_CPU = "WebGPU can't run all of this model, so part of it runs on the CPU";
/** A session compiled with the CPU fallback on whose warm-up gave the GPU no work: it isn't a GPU session at all. */
export const NONE_ON_GPU = "WebGPU took none of this model: all of it would run on onnxruntime-web's CPU";
/** A session compiled with the CPU fallback on, where nothing counts what the GPU was given. */
export const UNCHECKED_PART = "where this model's parts run can't be checked";

/**
 * GPU runs under way in this worker (every session shares its one device), and the warm-up that has
 * the device to itself while it counts what its own session gave the GPU (`alone`).
 */
const gpuRuns = new Set<Promise<unknown>>();
let gpuAlone: Promise<void> | null = null;

/** Run `fn` with no other GPU run under way in this worker: those running finish (or the device's loss ends the wait), and new ones wait. */
async function alone<T>(fn: () => Promise<T>, wait: <U>(p: Promise<U>) => Promise<U>): Promise<T> {
  while (gpuAlone) await gpuAlone;
  let done!: () => void;
  gpuAlone = new Promise<void>((r) => (done = r));
  try {
    await wait(Promise.allSettled([...gpuRuns]));
    return await fn();
  } finally {
    gpuAlone = null;
    done();
  }
}

/** The GPU device was lost (gpuRuntime.ts says when). */
class GpuLost extends Error {}

/** A GPU run that hasn't answered in this long never will: well past the slowest first run at a new input size. */
export const GPU_RUN_MS = 10_000;
/** The same for a compile, which a slow phone takes longer over. */
export const GPU_COMPILE_MS = 30_000;
/** A timer this late fired in a page that had been frozen, maybe before an answer already waiting. */
const FROZEN_MS = 1000;
class GpuSilent extends Error {
  constructor(ms: number) {
    super(`gave no answer in ${ms / 1000} s`);
  }
}

/**
 * The call each GPU build never answered, and who else to tell. A second call beside a stuck one can
 * wait for ever too (the build suspends one call at a time), so it's given nothing more: every session
 * on it goes to the CPU, and none is released before the stuck call ends, if it ever does.
 */
const silences = new WeakMap<GpuOrt, { stuck: { why: GpuSilent; ended: Promise<unknown> } | null; listeners: Set<(why: GpuSilent) => void> }>();
function silenceOf(gpu: GpuOrt) {
  let s = silences.get(gpu);
  if (!s) silences.set(gpu, (s = { stuck: null, listeners: new Set() }));
  return s;
}

/** `call`'s answer, until the device is lost, or GpuSilent once `ms` has gone by without one. */
function answered<T>(gpu: GpuOrt, call: Promise<T>, lost: Promise<never>, ms = GPU_RUN_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const silent = new Promise<never>((_, reject) => {
    const wait = () => {
      const due = Date.now() + ms;
      timer = setTimeout(() => {
        if (Date.now() - due > FROZEN_MS) return wait();
        const why = new GpuSilent(ms);
        const s = silenceOf(gpu);
        s.stuck ??= { why, ended: call.catch(() => undefined) };
        reject(why);
        for (const tell of s.listeners) tell(why);
        s.listeners.clear();
      }, ms);
    };
    wait();
  });
  return Promise.race([call, lost, silent]).finally(() => clearTimeout(timer));
}

/** Release a GPU session: now, or once the call its build is stuck in ends (not waited for). */
async function letGo(gpu: GpuOrt, session: SessionLike) {
  const release = () => session.release?.().catch(() => undefined);
  const { stuck } = silenceOf(gpu);
  if (stuck) void stuck.ended.then(release);
  else await release();
}

/** The device's loss, or its build going silent, as a promise that rejects with why (and is never left unhandled), and why once it has come. */
function lostSignal(gpu: GpuOrt): { signal: Promise<never>; why: () => Error | null } {
  let why: Error | null = null;
  const signal = new Promise<never>((_, reject) => {
    const tell = (w: Error) => {
      why ??= w;
      reject(w);
    };
    gpu.onLost((w) => tell(new GpuLost(w)));
    silenceOf(gpu).listeners.add(tell);
  });
  signal.catch(() => undefined);
  return { signal, why: () => why };
}

const lostWords = (e: unknown) => (e instanceof GpuLost ? `the GPU device was lost (${e.message})` : `the GPU ${messageOf(e)}`);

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

/** Let every tensor of `ts` go, each once, whatever one of them throws. */
function disposeAll(ts: Record<string, TensorLike> | null | undefined) {
  if (!ts) return;
  for (const t of Object.values(ts)) {
    try {
      t?.dispose?.();
    } catch {
      /* already gone */
    }
  }
}

/** A session that runs on the GPU while it can, and on the CPU's session from the first failure on. */
class Accelerated implements SessionLike {
  readonly inputNames: readonly string[];
  readonly outputNames?: readonly string[];
  private gpu: SessionLike | null;
  private inFlight = 0;
  private pendingRelease: SessionLike | null = null;

  constructor(
    private readonly cpu: SessionLike,
    gpu: SessionLike,
    private readonly gpuOrt: GpuOrt,
    private readonly cpuTensor: TensorCtor,
    readonly report: AccelReport,
    private readonly lost: Promise<never>,
    private readonly onChange?: (report: AccelReport) => void,
  ) {
    this.gpu = gpu;
    this.inputNames = cpu.inputNames;
    this.outputNames = cpu.outputNames;
    // Lost before now (between the check and here) or later: the CPU from then on.
    lost.catch((e: unknown) => this.demote(lostWords(e)));
  }

  private finishFlight(g: SessionLike) {
    this.inFlight = Math.max(0, this.inFlight - 1);
    if (this.inFlight === 0 && this.pendingRelease === g) {
      this.pendingRelease = null;
      void letGo(this.gpuOrt, g);
    }
  }

  async run(feeds: Record<string, unknown>): Promise<Record<string, TensorLike>> {
    const g = this.gpu;
    if (g) {
      let why: string;
      let handed: Record<string, TensorLike> | null = null;
      let out: Record<string, TensorLike> | null = null;
      let running: Promise<Record<string, TensorLike>> | null = null;
      let race: Promise<Record<string, TensorLike>> | null = null;
      let detached = false;
      this.inFlight += 1;
      try {
        // A warm-up counting what its session gives the GPU has the device to itself.
        while (gpuAlone) await Promise.race([gpuAlone, this.lost]);
        handed = toGpu(feeds, this.gpuOrt.Tensor);
        running = g.run(handed);
        // A device lost mid-run may never answer: the loss, or the time, ends the wait.
        race = answered(this.gpuOrt, running, this.lost);
        gpuRuns.add(race);
        out = await race;
        const back: Record<string, TensorLike> = {};
        let bad: string | null = onlyZeros(Object.values(out).map(valuesOf)) ? "only zeros" : null;
        for (const [name, t] of Object.entries(out)) {
          const data = copyOf(t.data);
          if (!bad && (data instanceof Float32Array || data instanceof Float64Array)) bad = notNumbers([data]);
          back[name] = new this.cpuTensor(t.type as never, data as never, t.dims) as TensorLike;
        }
        if (!bad) return back;
        why = `gave ${bad} while running`;
      } catch (e) {
        why = e instanceof GpuLost ? lostWords(e) : `failed while running: ${messageOf(e)}`;
        // What a run cut short hands back later still goes, and release waits until it settles.
        if ((e instanceof GpuLost || e instanceof GpuSilent) && running) {
          detached = true;
          running.then(disposeAll, () => undefined).finally(() => this.finishFlight(g));
        }
      } finally {
        if (race) gpuRuns.delete(race);
        disposeAll(handed);
        disposeAll(out);
        if (!detached) this.finishFlight(g);
      }
      this.demote(why);
    }
    return this.cpu.run(feeds);
  }

  /** Hand every later run to the CPU, for good, and say why. Defer release if a run is still in flight. */
  demote(why: string) {
    const g = this.gpu;
    if (!g) return;
    this.gpu = null;
    this.report.tried.push({ tier: "gpu", engine: this.report.engine, ok: false, reason: why });
    this.report.active = "cpu";
    this.report.engine = ENGINE_WASM;
    if (this.inFlight === 0) void letGo(this.gpuOrt, g);
    else this.pendingRelease = g;
    try {
      this.onChange?.(this.report);
    } catch {
      /* a listener's failure isn't the run's */
    }
  }

  async release() {
    const g = this.gpu;
    this.gpu = null;
    if (g) {
      if (this.inFlight === 0) await letGo(this.gpuOrt, g);
      else this.pendingRelease = g;
    }
    await this.cpu.release?.();
  }
}

/** The same feeds as the GPU build's own tensors (the two builds don't take each other's); those made go again if one can't be. */
function toGpu(feeds: Record<string, unknown>, Tensor: TensorCtor): Record<string, TensorLike> {
  const out: Record<string, TensorLike> = {};
  try {
    for (const [name, t] of Object.entries(feeds)) {
      const f = t as TensorLike;
      out[name] = new Tensor(f.type as never, f.data as never, f.dims) as TensorLike;
    }
  } catch (e) {
    disposeAll(out);
    throw e;
  }
  return out;
}

const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

/**
 * Run twice and time the second (the first sets up the kernels); every output's values, copied, and
 * every output let go, including those of a run whose wait `wait` cut short (the device lost): they
 * go when that run hands them back.
 */
async function warmRun(
  session: SessionLike,
  feeds: Record<string, unknown>,
  clock: () => number,
  wait: <T>(p: Promise<T>) => Promise<T> = (p) => p,
): Promise<{ values: ArrayLike<number>[]; dims: (readonly number[])[]; ms: number }> {
  let first: Record<string, TensorLike> | null = null;
  let out: Record<string, TensorLike> | null = null;
  /** The run being waited for, until its outputs are here. */
  let pending: Promise<Record<string, TensorLike>> | null = null;
  try {
    pending = session.run(feeds);
    first = await wait(pending);
    pending = null;
    disposeAll(first);
    first = null;
    const t0 = clock();
    pending = session.run(feeds);
    out = await wait(pending);
    pending = null;
    const ms = clock() - t0;
    const tensors = ordered(out, session.outputNames);
    return { values: tensors.map((t) => Array.from(valuesOf(t))), dims: tensors.map((t) => t.dims), ms };
  } finally {
    pending?.then(disposeAll, () => undefined);
    disposeAll(first);
    disposeAll(out);
  }
}

/** One run's values, copied, and its outputs let go (those of a run cut short when they come). */
async function oneRun(session: SessionLike, feeds: Record<string, unknown>, wait: <T>(p: Promise<T>) => Promise<T> = (p) => p): Promise<{ values: ArrayLike<number>[]; dims: (readonly number[])[] }> {
  const running = session.run(feeds);
  try {
    const tensors = ordered(await wait(running), session.outputNames);
    return { values: tensors.map((t) => Array.from(valuesOf(t))), dims: tensors.map((t) => t.dims) };
  } finally {
    running.then(disposeAll, () => undefined);
  }
}

const round1 = (ms: number) => Math.round(ms * 10) / 10;

const SPEED_FLOOR_MS = 1;
const PART_SPEEDUP = 0.8;

/**
 * Why an accelerated warm run shouldn't replace the CPU, or null when it's fast enough: any
 * session slower than CPU is rejected, and partial `webgpu+cpu` sessions must beat CPU by at least
 * 20% to pay for their dynamic-shape and CPU↔GPU readback overhead on real frames.
 */
export function slowerThanCpu(cpuMs: number, accMs: number, partOnCpu = false): string | null {
  if (cpuMs < SPEED_FLOOR_MS) return null;
  if (accMs > cpuMs) return `slower than the CPU (${round1(accMs)} ms vs ${round1(cpuMs)} ms)`;
  if (partOnCpu && accMs > cpuMs * PART_SPEEDUP) return `barely faster than the CPU (${round1(accMs)} ms vs ${round1(cpuMs)} ms) while running partly on the CPU`;
  return null;
}

/**
 * The session a model of the web scanner runs with, and where it runs. With no GPU (`gpu` null:
 * off in Scan settings, or no hardware adapter, or its runtime didn't load: `skipped` says which)
 * the CPU's session as it is, at no cost. With one, the graph compiled for the GPU too, both
 * warmed on `warm`, and the GPU's kept only if it agrees with the CPU (within `floor` or `geometry`)
 * and isn't slower than the CPU. `checks`: the other inputs frames run it with (an art model's other
 * frame cuts, made only when it gets that far), each of which has to agree too. `onChange` hears the report each time it changes later.
 */
export async function accelerate(opts: {
  cpu: SessionLike;
  cpuTensor: TensorCtor;
  gpu: GpuOrt | null;
  skipped?: string;
  graph: Uint8Array;
  warm: Record<string, unknown>;
  checks?: () => readonly Record<string, unknown>[];
  floor?: number;
  geometry?: boolean;
  clock?: () => number;
  onChange?: (report: AccelReport) => void;
}): Promise<{ session: SessionLike; report: AccelReport }> {
  const { cpu, gpu } = opts;
  const clock = opts.clock ?? now;
  const report: AccelReport = { active: "cpu", engine: ENGINE_WASM, vendor: gpu?.vendor ?? null, tried: [] };
  const stuck = gpu && silenceOf(gpu).stuck;
  if (!gpu || stuck) {
    report.tried.push({ tier: "gpu", engine: ENGINE_WEBGPU, ok: false, reason: stuck ? lostWords(stuck.why) : (opts.skipped ?? GPU_OFF_REASON) }, { tier: "cpu", engine: ENGINE_WASM, ok: true });
    return { session: cpu, report };
  }
  const want = await warmRun(cpu, opts.warm, clock);
  const cpuTry: AccelTry = { tier: "cpu", engine: ENGINE_WASM, ok: true, ms: round1(want.ms) };
  const lost = lostSignal(gpu);
  const wait = <T>(p: Promise<T>): Promise<T> => Promise.race([p, lost.signal]);
  const waitRun = <T>(p: Promise<T>): Promise<T> => answered(gpu, p, lost.signal);
  const floor = opts.floor ?? PARITY_FLOAT;
  const differs = (a: { values: ArrayLike<number>[]; dims: (readonly number[])[] }, b: { values: ArrayLike<number>[] }) => disagreement(a.values, b.values, floor, opts.geometry === true, a.dims);
  let g: GpuSession | null = null;
  let warmFeeds: Record<string, TensorLike> | null = null;
  let creating: Promise<GpuSession> | null = null;
  try {
    creating = gpu.create(opts.graph);
    g = await answered(gpu, creating, lost.signal, GPU_COMPILE_MS);
    const engine = g.partOnCpu ? ENGINE_WEBGPU_PART : ENGINE_WEBGPU;
    warmFeeds = toGpu(opts.warm, gpu.Tensor);
    const feeds = warmFeeds;
    const session = g;
    // A session WebGPU took only part of may have been given none of it: its warm-up, with the device
    // to itself, has to give the GPU work, or it isn't a GPU session (nor labelled one).
    const given: { passes: number | null } = { passes: null };
    const got = g.partOnCpu
      ? await alone(async () => {
          const before = gpu.computePasses?.();
          const r = await warmRun(session, feeds, clock, waitRun);
          const after = gpu.computePasses?.();
          given.passes = before == null || after == null ? null : after - before;
          return r;
        }, wait)
      : await warmRun(g, warmFeeds, clock, waitRun);
    const passes = given.passes;
    // A device already lost (before anything listened) can still finish a run: it isn't used.
    const gone = lost.why();
    if (gone) throw gone;
    let why =
      g.partOnCpu && passes == null
        ? UNCHECKED_PART
        : g.partOnCpu && passes === 0
          ? NONE_ON_GPU
          : (differs(want, got) ?? slowerThanCpu(want.ms, got.ms, !!g.partOnCpu));
    for (const feed of why ? [] : (opts.checks?.() ?? [])) {
      const handed = toGpu(feed, gpu.Tensor);
      try {
        why = differs(await oneRun(cpu, feed), await oneRun(g, handed, waitRun));
      } finally {
        disposeAll(handed);
      }
      if (why) break;
    }
    if (why) {
      report.tried.push({ tier: "gpu", engine, ok: false, ms: round1(got.ms), reason: why });
    } else {
      report.tried.push({ tier: "gpu", engine, ok: true, ms: round1(got.ms), ...(g.partOnCpu ? { reason: PART_ON_CPU } : {}) }, { ...cpuTry, reason: "kept as the reference and fallback" });
      report.active = "gpu";
      report.engine = engine;
      const s = new Accelerated(cpu, g, gpu, opts.cpuTensor, report, lost.signal, opts.onChange);
      return { session: s, report };
    }
  } catch (e) {
    report.tried.push({ tier: "gpu", engine: ENGINE_WEBGPU, ok: false, reason: e instanceof GpuLost ? lostWords(e) : `didn't start: ${messageOf(e)}` });
    // A compile cut short: its session goes when it comes.
    if (!g) creating?.then((late) => letGo(gpu, late), () => undefined);
  } finally {
    disposeAll(warmFeeds);
  }
  if (g) await letGo(gpu, g);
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
