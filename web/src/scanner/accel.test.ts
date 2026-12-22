import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  accelerate,
  accelLine,
  cosine,
  disagreement,
  ENGINE_WASM,
  ENGINE_WEBGPU,
  ENGINE_WEBGPU_PART,
  GPU_COMPILE_MS,
  GPU_KEY,
  GPU_OFF_REASON,
  GPU_RUN_MS,
  NONE_ON_GPU,
  UNCHECKED_PART,
  hardwareAdapter,
  isAccelReport,
  notNumbers,
  PARITY_FLOAT,
  PARITY_INT8,
  saveGpu,
  savedGpu,
  slowerThanCpu,
  textured,
  type AccelReport,
  type GpuOrt,
  type GpuSession,
  type SessionLike,
  type TensorLike,
} from "./accel";
import { bundleCan } from "./artClient";

/** A tensor as either onnxruntime-web build makes one, counting its disposals. */
class FakeTensor implements TensorLike {
  static disposed = 0;
  constructor(
    readonly type: string,
    readonly data: unknown,
    readonly dims: readonly number[],
  ) {}
  dispose() {
    FakeTensor.disposed += 1;
  }
}

/** A session whose one output is `answer(feeds)`; `fail` makes its runs throw from that run on. */
function session(answer: () => number[], opts: { failFrom?: number } = {}): SessionLike & { runs: number; released: boolean } {
  const s = {
    inputNames: ["x"],
    outputNames: ["y"],
    runs: 0,
    released: false,
    async run(): Promise<Record<string, TensorLike>> {
      s.runs += 1;
      if (opts.failFrom != null && s.runs >= opts.failFrom) throw new Error("device lost");
      return { y: new FakeTensor("float32", Float32Array.from(answer()), [answer().length]) };
    },
    async release() {
      s.released = true;
    },
  };
  return s;
}

const cpuAnswer = () => [1, 2, 3, 4];
const warm = { x: new FakeTensor("float32", new Float32Array(4), [4]) };

function gpuOf(s: SessionLike | Error): GpuOrt & { lost: ((why: string) => void)[] } {
  const g = {
    vendor: "qualcomm",
    Tensor: FakeTensor as never,
    lost: [] as ((why: string) => void)[],
    async create() {
      if (s instanceof Error) throw s;
      return s;
    },
    onLost(l: (why: string) => void) {
      g.lost.push(l);
    },
  };
  return g;
}

const clock = () => {
  let t = 0;
  return () => (t += 2);
};

describe("accelerate", () => {
  it("costs nothing with no GPU: the CPU's session as it is, and the report says why not", async () => {
    const cpu = session(cpuAnswer);
    const { session: s, report } = await accelerate({ cpu, cpuTensor: FakeTensor as never, gpu: null, skipped: "this browser has no WebGPU", graph: new Uint8Array(), warm });
    expect(s).toBe(cpu);
    expect(cpu.runs).toBe(0);
    expect(report).toEqual({
      active: "cpu",
      engine: ENGINE_WASM,
      vendor: null,
      tried: [
        { tier: "gpu", engine: ENGINE_WEBGPU, ok: false, reason: "this browser has no WebGPU" },
        { tier: "cpu", engine: ENGINE_WASM, ok: true },
      ],
    });
  });

  it("runs on a GPU that agrees with the CPU, timing both warm runs", async () => {
    const cpu = session(cpuAnswer);
    const gpu = session(() => [1, 2, 3, 4.001]);
    const { session: s, report } = await accelerate({ cpu, cpuTensor: FakeTensor as never, gpu: gpuOf(gpu), graph: new Uint8Array(), warm, clock: clock() });
    expect(report.active).toBe("gpu");
    expect(report.engine).toBe(ENGINE_WEBGPU);
    expect(report.vendor).toBe("qualcomm");
    expect(report.tried).toEqual([
      { tier: "gpu", engine: ENGINE_WEBGPU, ok: true, ms: 2 },
      { tier: "cpu", engine: ENGINE_WASM, ok: true, ms: 2, reason: "kept as the reference and fallback" },
    ]);
    const before = gpu.runs;
    const out = await s.run(warm);
    expect(gpu.runs).toBe(before + 1);
    expect(Array.from(out.y!.data as Float32Array)).toEqual([1, 2, 3, 4.001].map(Math.fround));
  });

  it("keeps the CPU when the GPU disagrees, and lets the GPU session go", async () => {
    const cpu = session(cpuAnswer);
    const gpu = session(() => [4, 3, 2, 1]);
    const { session: s, report } = await accelerate({ cpu, cpuTensor: FakeTensor as never, gpu: gpuOf(gpu), graph: new Uint8Array(), warm });
    expect(s).toBe(cpu);
    expect(report.active).toBe("cpu");
    expect(report.tried[0]!.ok).toBe(false);
    expect(report.tried[0]!.reason).toMatch(/cosine with the CPU's is 0\.6667, under 0\.99/);
    expect(gpu.released).toBe(true);
  });

  it("an INT8 model's floor lets through what a float model's doesn't", async () => {
    const near = () => [1.6, 1.4, 3.3, 4];
    const f = await accelerate({ cpu: session(cpuAnswer), cpuTensor: FakeTensor as never, gpu: gpuOf(session(near)), graph: new Uint8Array(), warm });
    const q = await accelerate({ cpu: session(cpuAnswer), cpuTensor: FakeTensor as never, gpu: gpuOf(session(near)), graph: new Uint8Array(), warm, floor: PARITY_INT8 });
    expect(f.report.active).toBe("cpu");
    expect(q.report.active).toBe("gpu");
  });

  it("never trusts a GPU that gives NaN", async () => {
    const { report } = await accelerate({ cpu: session(cpuAnswer), cpuTensor: FakeTensor as never, gpu: gpuOf(session(() => [1, NaN, 3, 4])), graph: new Uint8Array(), warm });
    expect(report.active).toBe("cpu");
    expect(report.tried[0]!.reason).toBe("gave NaN");
  });

  it("says so when the GPU won't compile the graph", async () => {
    const { report } = await accelerate({ cpu: session(cpuAnswer), cpuTensor: FakeTensor as never, gpu: gpuOf(new Error("unsupported op GridSample")), graph: new Uint8Array(), warm });
    expect(report.active).toBe("cpu");
    expect(report.tried[0]).toEqual({ tier: "gpu", engine: ENGINE_WEBGPU, ok: false, reason: "didn't start: unsupported op GridSample" });
  });

  it("hands a run that fails, and every later one, to the CPU, disposing what it gave the GPU", async () => {
    const cpu = session(cpuAnswer);
    // Two warm runs, then the first real one fails.
    const gpu = session(cpuAnswer, { failFrom: 3 });
    const { session: s, report } = await accelerate({ cpu, cpuTensor: FakeTensor as never, gpu: gpuOf(gpu), graph: new Uint8Array(), warm });
    expect(report.active).toBe("gpu");
    const cpuRuns = cpu.runs;
    const disposed = FakeTensor.disposed;
    const out = await s.run(warm);
    expect(Array.from(out.y!.data as Float32Array)).toEqual(cpuAnswer());
    expect(FakeTensor.disposed).toBeGreaterThan(disposed);
    expect(report.active).toBe("cpu");
    expect(report.engine).toBe(ENGINE_WASM);
    expect(report.tried.at(-1)).toEqual({ tier: "gpu", engine: ENGINE_WEBGPU, ok: false, reason: "failed while running: device lost" });
    await s.run(warm);
    expect(gpu.runs).toBe(3);
    expect(cpu.runs).toBe(cpuRuns + 2);
    expect(gpu.released).toBe(true);
  });

  it("goes to the CPU when a run gives only zeros: a GPU that did nothing", async () => {
    let answer = cpuAnswer;
    const { session: s, report } = await accelerate({ cpu: session(cpuAnswer), cpuTensor: FakeTensor as never, gpu: gpuOf(session(() => answer())), graph: new Uint8Array(), warm });
    expect(report.active).toBe("gpu");
    answer = () => [0, 0, 0, 0];
    expect(Array.from((await s.run(warm)).y!.data as Float32Array)).toEqual([1, 2, 3, 4]);
    expect(report.active).toBe("cpu");
    expect(report.tried.at(-1)!.reason).toBe("gave only zeros while running");
  });

  it("goes to the CPU when the GPU device is lost", async () => {
    const cpu = session(cpuAnswer);
    const gpu = session(cpuAnswer);
    const g = gpuOf(gpu);
    const { session: s, report } = await accelerate({ cpu, cpuTensor: FakeTensor as never, gpu: g, graph: new Uint8Array(), warm });
    g.lost.forEach((l) => l("out of memory"));
    await settle();
    expect(report.active).toBe("cpu");
    expect(report.tried.at(-1)!.reason).toBe("the GPU device was lost (out of memory)");
    const runs = gpu.runs;
    await s.run(warm);
    expect(gpu.runs).toBe(runs);
  });
});

describe("hardwareAdapter", () => {
  it("refuses no WebGPU, no adapter, a fallback adapter and a software renderer", async () => {
    expect(await hardwareAdapter(undefined)).toEqual({ ok: false, reason: "this browser has no WebGPU" });
    expect(await hardwareAdapter({ requestAdapter: async () => null })).toEqual({ ok: false, reason: "WebGPU has no adapter here" });
    expect(await hardwareAdapter({ requestAdapter: async () => ({ isFallbackAdapter: true, info: {} }) })).toEqual({ ok: false, reason: "the WebGPU adapter is a software fallback" });
    expect(await hardwareAdapter({ requestAdapter: async () => ({ info: { vendor: "google", architecture: "swiftshader" } }) })).toMatchObject({ ok: false });
    const apple = { info: { vendor: "apple", architecture: "common-3" } };
    // The very adapter checked comes back, for the GPU device to be made from (gpuRuntime.ts).
    expect(await hardwareAdapter({ requestAdapter: async () => apple })).toEqual({ ok: true, vendor: "apple", adapter: apple });
  });
});

describe("the parity helpers", () => {
  it("compares as the app's AcceleratorChain does", () => {
    expect(cosine([0, 0], [0, 0])).toBe(1);
    expect(cosine([0, 0], [1, 0])).toBe(0);
    expect(cosine([1, 2], [2, 4])).toBeCloseTo(1, 12);
    expect(notNumbers([[1, Infinity]])).toBe("infinity");
    expect(disagreement([[1, 2]], [[1, 2], [3]], 0.99)).toBe("gave 2 outputs, not 1");
    expect(disagreement([[1, 2]], [[1, 2, 3]], 0.99)).toBe("output 0 has 3 values, not 2");
    expect(disagreement([[1, 2]], [[1, 2]], 0.99)).toBeNull();
  });

  it("judges an art embedding row by row: sixteen right rows don't hide a wrong one", () => {
    const rows = 17;
    const want: number[] = Array.from({ length: rows * 2 }, (_, i) => (i % 2 ? 0 : 1));
    const got = [...want];
    got[10] = 0.84;
    got[11] = Math.sqrt(1 - 0.84 ** 2);
    expect(cosine(want, got)).toBeGreaterThan(PARITY_FLOAT);
    expect(disagreement([want], [got], PARITY_FLOAT, false, [[rows, 2]])).toBe("output 0's cosine with the CPU's is 0.8400, under 0.99");
    expect(disagreement([want], [want], PARITY_FLOAT, false, [[rows, 2]])).toBeNull();
  });

  it("makes the same textured warm-up every time", () => {
    expect(Array.from(textured(6))).toEqual(Array.from(textured(6)));
    expect(new Set(textured(512)).size).toBeGreaterThan(100);
  });

  it("puts a report in words, and knows one", () => {
    const r = {
      active: "gpu" as const,
      engine: ENGINE_WEBGPU,
      vendor: "apple",
      tried: [
        { tier: "gpu" as const, engine: ENGINE_WEBGPU, ok: true, ms: 4.1 },
        { tier: "cpu" as const, engine: ENGINE_WASM, ok: true, ms: 12, reason: "kept as the reference and fallback" },
      ],
    };
    expect(accelLine(r)).toBe("On the GPU (onnxruntime-web-webgpu, apple), 4.1 ms a warm run.");
    expect(accelLine({ ...r, active: "cpu", engine: ENGINE_WASM, tried: [{ tier: "npu", engine: "litert-npu", ok: false, reason: "Error 16" }, ...r.tried.slice(1)] })).toBe(
      "On the CPU (onnxruntime-web-wasm, apple), 12 ms a warm run. Not the NPU: Error 16.",
    );
    expect(isAccelReport(r)).toBe(true);
    expect(isAccelReport({ active: "tpu", engine: "x", tried: [] })).toBe(false);
    expect(accelLine(null)).toBeUndefined();
  });
});

describe("bundleCan", () => {
  it("says only what this device runs", () => {
    expect(bundleCan({ webgpu: false, native: null })).toEqual(["cuts", "settle", "whole224"]);
    expect(bundleCan({ webgpu: true, native: null })).toEqual(["cuts", "settle", "whole224", "webgpu"]);
    expect(bundleCan({ webgpu: false, native: { litert: true, available: ["cpu", "gpu", "npu"] } })).toEqual(["cuts", "settle", "whole224", "tflite", "litert-npu", "litert-gpu"]);
    expect(bundleCan({ webgpu: false, native: { litert: false, available: ["gpu"] } })).toEqual(["cuts", "settle", "whole224"]);
  });
});

describe("withWebAccel", () => {
  it("says webgpu where the GPU ran a model, and keeps the reports", async () => {
    const { withWebAccel, SPEED_RUNTIME, SPEED_WEBGPU } = await import("./speed");
    const on = (active: "gpu" | "cpu") => ({ active, engine: active === "gpu" ? ENGINE_WEBGPU : ENGINE_WASM, vendor: null, tried: [] });
    const c = { runtime: SPEED_RUNTIME } as Parameters<typeof withWebAccel>[0];
    withWebAccel(c, { detector: on("cpu"), embed: on("cpu") });
    expect(c.runtime).toBe(SPEED_RUNTIME);
    expect(c.runtimes).toBeUndefined();
    expect(c.accel?.art?.active).toBe("cpu");
    withWebAccel(c, { detector: on("cpu"), embed: on("gpu") });
    expect(c.runtime).toBe(SPEED_WEBGPU);
    expect(c.runtimes).toEqual({ detector: SPEED_RUNTIME, art: SPEED_WEBGPU });
  });
});

const settle = () => new Promise((r) => setTimeout(r, 0));

/** The GPU build's own tensors, each one made and each one let go counted, to prove none is left. */
class GpuTensor implements TensorLike {
  static live = new Set<GpuTensor>();
  static made = 0;
  /** Throw when the `failAt`th tensor (counting from now) is made: a feed that can't be built. */
  static failAt: number | null = null;
  constructor(
    readonly type: string,
    readonly data: unknown,
    readonly dims: readonly number[],
  ) {
    if (GpuTensor.failAt != null && (GpuTensor.failAt -= 1) === 0) throw new Error("out of GPU memory");
    GpuTensor.made += 1;
    GpuTensor.live.add(this);
  }
  dispose() {
    GpuTensor.live.delete(this);
  }
}

/** A GPU session whose outputs are GpuTensors; `bad`: the second output's data can't be read on its `bad`th run. */
function gpuSession(answer: () => number[][], opts: { badAt?: number; hangAt?: number } = {}): GpuSession & { runs: number } {
  const s = {
    inputNames: ["x", "z"],
    outputNames: ["a", "b", "c"],
    runs: 0,
    async run(): Promise<Record<string, TensorLike>> {
      s.runs += 1;
      if (opts.hangAt === s.runs) return new Promise(() => undefined);
      const [a, b, c] = answer();
      const out: Record<string, TensorLike> = { a: new GpuTensor("float32", Float32Array.from(a!), [a!.length]), b: new GpuTensor("float32", Float32Array.from(b!), [b!.length]), c: new GpuTensor("float32", Float32Array.from(c!), [c!.length]) };
      if (opts.badAt === s.runs) {
        Object.defineProperty(out.b, "data", {
          get() {
            throw new Error("buffer mapping failed");
          },
        });
      }
      return out;
    },
    async release() {},
  };
  return s;
}

/** A CPU session of the same three outputs (its tensors are the caller's, not counted). */
function cpuSession(answer: () => number[][]): SessionLike & { runs: number } {
  const s = {
    inputNames: ["x", "z"],
    outputNames: ["a", "b", "c"],
    runs: 0,
    async run(): Promise<Record<string, TensorLike>> {
      s.runs += 1;
      const [a, b, c] = answer();
      return { a: new FakeTensor("float32", Float32Array.from(a!), [a!.length]), b: new FakeTensor("float32", Float32Array.from(b!), [b!.length]), c: new FakeTensor("float32", Float32Array.from(c!), [c!.length]) };
    },
  };
  return s;
}

/** The compute passes a fake GPU device has been given (gpuBuild's `computePasses`). */
const device = { passes: 0 };

function gpuBuild(s: GpuSession, opts: { lostAlready?: string; counted?: boolean } = {}): GpuOrt & { lose(why: string): void } {
  const listeners: ((why: string) => void)[] = [];
  let lost: string | null = opts.lostAlready ?? null;
  return {
    vendor: "apple",
    Tensor: GpuTensor as never,
    ...(opts.counted === false ? {} : { computePasses: () => device.passes }),
    async create() {
      return s;
    },
    onLost(l) {
      if (lost != null) {
        const why = lost;
        queueMicrotask(() => l(why));
      } else listeners.push(l);
    },
    lose(why) {
      lost = why;
      listeners.splice(0).forEach((l) => l(why));
    },
  };
}

const three = () => [
  [1, 2, 3, 4],
  [0.5, 0.5],
  [7, 8],
];
const warm2 = { x: new FakeTensor("float32", new Float32Array(4), [4]), z: new FakeTensor("float32", new Float32Array(2), [2]) };

describe("the GPU's tensors", () => {
  it("are every one let go: the warm-up's feeds and outputs, a run's, and a run whose output can't be read", async () => {
    GpuTensor.live.clear();
    GpuTensor.made = 0;
    const g = gpuSession(three, { badAt: 4 });
    const { session: s, report } = await accelerate({ cpu: cpuSession(three), cpuTensor: FakeTensor as never, gpu: gpuBuild(g), graph: new Uint8Array(), warm: warm2 });
    expect(report.active).toBe("gpu");
    // Two warm runs' outputs and the warm feeds, all gone.
    expect(GpuTensor.made).toBe(2 + 3 + 3);
    expect(GpuTensor.live.size).toBe(0);
    await s.run(warm2);
    expect(GpuTensor.live.size).toBe(0);
    // The fourth run's second output throws when read: the first and third still go, and the CPU answers.
    const out = await s.run(warm2);
    expect(Array.from(out.a!.data as Float32Array)).toEqual([1, 2, 3, 4]);
    expect(report.active).toBe("cpu");
    expect(report.tried.at(-1)!.reason).toBe("failed while running: buffer mapping failed");
    expect(GpuTensor.live.size).toBe(0);
  });

  it("a feed that can't be made lets go of those that were, and the CPU answers", async () => {
    GpuTensor.live.clear();
    const { session: s, report } = await accelerate({ cpu: cpuSession(three), cpuTensor: FakeTensor as never, gpu: gpuBuild(gpuSession(three)), graph: new Uint8Array(), warm: warm2 });
    expect(report.active).toBe("gpu");
    // The second feed of the next run can't be made.
    GpuTensor.failAt = 2;
    const out = await s.run(warm2);
    GpuTensor.failAt = null;
    expect(Array.from(out.c!.data as Float32Array)).toEqual([7, 8]);
    expect(report.active).toBe("cpu");
    expect(report.tried.at(-1)!.reason).toBe("failed while running: out of GPU memory");
    expect(GpuTensor.live.size).toBe(0);
  });
});

describe("a lost GPU device", () => {
  it("lets the outputs of a warm-up run the loss cut short go when they come", async () => {
    for (const at of [1, 2]) {
      GpuTensor.live.clear();
      const g = gpuSession(three);
      const build = gpuBuild(g);
      let late!: () => void;
      const run = g.run.bind(g);
      // The warm-up's run `at` answers only after the device is lost.
      g.run = async (f) => {
        if (g.runs + 1 === at) {
          await new Promise<void>((r) => (late = r));
        }
        return run(f);
      };
      const checking = accelerate({ cpu: cpuSession(three), cpuTensor: FakeTensor as never, gpu: build, graph: new Uint8Array(), warm: warm2 });
      await settle();
      build.lose("out of memory");
      const { report } = await checking;
      expect(report.active).toBe("cpu");
      expect(report.tried[0]!.reason).toBe("the GPU device was lost (out of memory)");
      // The run answers after all: its outputs are let go, as are the warm-up's feeds.
      late();
      await settle();
      await settle();
      expect(GpuTensor.live.size).toBe(0);
    }
  });

  it("ends a run under way that would never answer, and the CPU answers it", async () => {
    const g = gpuSession(three, { hangAt: 3 });
    const build = gpuBuild(g);
    const cpu = cpuSession(three);
    const changes: AccelReport[] = [];
    const { session: s, report } = await accelerate({ cpu, cpuTensor: FakeTensor as never, gpu: build, graph: new Uint8Array(), warm: warm2, onChange: (r) => changes.push(structuredClone(r)) });
    expect(report.active).toBe("gpu");
    const running = s.run(warm2);
    await settle();
    build.lose("out of memory");
    const out = await running;
    expect(Array.from(out.a!.data as Float32Array)).toEqual([1, 2, 3, 4]);
    expect(report.active).toBe("cpu");
    expect(report.tried.filter((t) => !t.ok).map((t) => t.reason)).toEqual(["the GPU device was lost (out of memory)"]);
    // The worker heard once, so the page can say so.
    expect(changes).toHaveLength(1);
    expect(changes[0]!.active).toBe("cpu");
  });

  it("waits to release the GPU session until an in-flight run cut short by device loss settles", async () => {
    GpuTensor.live.clear();
    const g = Object.assign(gpuSession(three), {
      released: false,
      async release() {
        this.released = true;
      },
    });
    const build = gpuBuild(g);
    let resolveLate!: (out: Record<string, TensorLike>) => void;
    const baseRun = g.run.bind(g);
    g.run = async (f) => {
      if (g.runs + 1 === 3) {
        g.runs += 1;
        return new Promise<Record<string, TensorLike>>((resolve) => {
          resolveLate = resolve;
        });
      }
      return baseRun(f);
    };
    const { session: s, report } = await accelerate({ cpu: cpuSession(three), cpuTensor: FakeTensor as never, gpu: build, graph: new Uint8Array(), warm: warm2 });
    expect(report.active).toBe("gpu");
    const running = s.run(warm2);
    await settle();
    build.lose("device lost mid-run");
    const out = await running;
    expect(Array.from(out.a!.data as Float32Array)).toEqual([1, 2, 3, 4]);
    expect(report.active).toBe("cpu");
    // Must not release while run #3 is still executing.
    expect(g.released).toBe(false);
    // Once the in-flight run settles, late outputs are disposed and release runs.
    const lateTensor = new GpuTensor("float32", Float32Array.from([9]), [1]);
    resolveLate({ a: lateTensor });
    await settle();
    await settle();
    expect(g.released).toBe(true);
    expect(GpuTensor.live.size).toBe(0);
  });

  it("counts a loss that came before anything listened: the GPU isn't used", async () => {
    const { session: s, report } = await accelerate({ cpu: cpuSession(three), cpuTensor: FakeTensor as never, gpu: gpuBuild(gpuSession(three), { lostAlready: "device destroyed" }), graph: new Uint8Array(), warm: warm2 });
    expect(report.active).toBe("cpu");
    expect(report.tried[0]).toEqual({ tier: "gpu", engine: ENGINE_WEBGPU, ok: false, reason: "the GPU device was lost (device destroyed)" });
    expect(s.outputNames).toEqual(["a", "b", "c"]);
  });

  it("counts a loss that came after the check but before the session was handed over", async () => {
    const g = gpuSession(three);
    const build = gpuBuild(g);
    // Lost as soon as the warm-up's second run is done: the check passed, then the device went.
    const run = g.run.bind(g);
    g.run = async (f) => {
      const out = await run(f);
      if (g.runs === 2) build.lose("removed");
      return out;
    };
    const { session: s, report } = await accelerate({ cpu: cpuSession(three), cpuTensor: FakeTensor as never, gpu: build, graph: new Uint8Array(), warm: warm2 });
    await settle();
    expect(report.active).toBe("cpu");
    await s.run(warm2);
    expect(g.runs).toBe(2);
  });
});

describe("a GPU that never answers", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("hands the run to the CPU after GPU_RUN_MS, and every later one", async () => {
    const cpu = cpuSession(three);
    const { session: s, report } = await accelerate({ cpu, cpuTensor: FakeTensor as never, gpu: gpuBuild(gpuSession(three, { hangAt: 3 })), graph: new Uint8Array(), warm: warm2 });
    expect(report.active).toBe("gpu");
    const running = s.run(warm2);
    await vi.advanceTimersByTimeAsync(GPU_RUN_MS);
    expect(Array.from((await running).a!.data as Float32Array)).toEqual([1, 2, 3, 4]);
    expect(report.active).toBe("cpu");
    expect(report.tried.at(-1)!.reason).toBe("the GPU gave no answer in 10 s");
    const before = cpu.runs;
    await s.run(warm2);
    expect(cpu.runs).toBe(before + 1);
  });

  it("isn't used when it's the warm-up that never ends", async () => {
    const cpu = cpuSession(three);
    const starting = accelerate({ cpu, cpuTensor: FakeTensor as never, gpu: gpuBuild(gpuSession(three, { hangAt: 1 })), graph: new Uint8Array(), warm: warm2 });
    await vi.advanceTimersByTimeAsync(GPU_RUN_MS);
    const { session: s, report } = await starting;
    expect(s).toBe(cpu);
    expect(report.tried[0]!.reason).toBe("didn't start: gave no answer in 10 s");
  });

  it("is given nothing more: its other sessions and later models go to the CPU", async () => {
    // One build, as in the worker, whose compiles never end beside a stuck run.
    const graphs = [gpuSession(three), gpuSession(three, { hangAt: 3 })];
    const build = gpuBuild(graphs[0]!);
    let compiles = 0;
    build.create = () => (compiles < 2 ? Promise.resolve(graphs[compiles++]!) : new Promise(() => (compiles += 1)));
    const start = () => accelerate({ cpu: cpuSession(three), cpuTensor: FakeTensor as never, gpu: build, graph: new Uint8Array(), warm: warm2 });
    const good = await start();
    const stuck = await start();
    expect([good.report.active, stuck.report.active]).toEqual(["gpu", "gpu"]);
    const running = stuck.session.run(warm2);
    await vi.advanceTimersByTimeAsync(GPU_RUN_MS);
    await running;
    expect(good.report.active).toBe("cpu");
    expect(good.report.tried.at(-1)!.reason).toBe("the GPU gave no answer in 10 s");
    const next = await start();
    expect(next.report.tried[0]!.reason).toBe("the GPU gave no answer in 10 s");
    expect(compiles).toBe(2);
  });

  it("isn't waited for past GPU_COMPILE_MS when it's the compile that never ends", async () => {
    const cpu = cpuSession(three);
    const build = gpuBuild(gpuSession(three));
    build.create = () => new Promise(() => undefined);
    const starting = accelerate({ cpu, cpuTensor: FakeTensor as never, gpu: build, graph: new Uint8Array(), warm: warm2 });
    await vi.advanceTimersByTimeAsync(GPU_COMPILE_MS);
    const { session: s, report } = await starting;
    expect(s).toBe(cpu);
    expect(report.tried[0]!.reason).toBe("didn't start: gave no answer in 30 s");
  });

  it("releases its session once a warm-up given up on answers after all", async () => {
    const g = Object.assign(gpuSession(three), { release: vi.fn(async () => undefined) });
    const run = g.run.bind(g);
    g.run = async (f) => {
      await new Promise((r) => setTimeout(r, GPU_RUN_MS + 2000));
      return run(f);
    };
    const starting = accelerate({ cpu: cpuSession(three), cpuTensor: FakeTensor as never, gpu: gpuBuild(g), graph: new Uint8Array(), warm: warm2 });
    await vi.advanceTimersByTimeAsync(GPU_RUN_MS);
    expect((await starting).report.active).toBe("cpu");
    expect(g.release).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2000);
    expect(g.release).toHaveBeenCalledOnce();
  });

  it("isn't given up on by a timer that came due while the page was frozen", async () => {
    const g = gpuSession(three);
    const { session: s, report } = await accelerate({ cpu: cpuSession(three), cpuTensor: FakeTensor as never, gpu: gpuBuild(g), graph: new Uint8Array(), warm: warm2 });
    const run = g.run.bind(g);
    let answer!: () => void;
    g.run = async (f) => {
      await new Promise<void>((r) => (answer = r));
      return run(f);
    };
    const running = s.run(warm2);
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(Date.now() + 60_000);
    await vi.advanceTimersByTimeAsync(GPU_RUN_MS);
    answer();
    await running;
    expect(report.active).toBe("gpu");
  });
});

describe("the card finder's geometry", () => {
  const detector = (corners: number[], short: number) => () => [corners, [0, -1], [128, 128], [short]];
  const corners = [10, 10, 246, 10, 246, 246, 10, 246];
  it("is checked value by value: corners scaled up, or a size of 100 for 10, fail where a cosine passes", () => {
    const want = detector(corners, 10)();
    expect(disagreement(want, detector(corners.map((v) => v * 2), 10)(), PARITY_FLOAT)).toBeNull();
    expect(disagreement(want, detector(corners.map((v) => v * 2), 10)(), PARITY_FLOAT, true)).toMatch(/^output 0's value 0 is 20, the CPU's 10: more than/);
    expect(disagreement(want, detector(corners, 100)(), PARITY_FLOAT)).toBeNull();
    expect(disagreement(want, detector(corners, 100)(), PARITY_FLOAT, true)).toMatch(/^output 3's value 0 is 100, the CPU's 10/);
    // A GPU's rounding passes: a quarter of a pixel on a 256 px window, a hair on the direction.
    expect(disagreement(want, [corners.map((v) => v + 0.25), [0.004, -0.999], [128.3, 127.8], [10.1]], PARITY_FLOAT, true)).toBeNull();
    // An INT8 model is allowed more.
    const looser = [corners.map((v) => v + 4), [0, -1], [128, 128], [10.4]];
    expect(disagreement(want, looser, PARITY_FLOAT, true)).not.toBeNull();
    expect(disagreement(want, looser, PARITY_INT8, true)).toBeNull();
  });

  it("keeps the CPU when a GPU card finder's corners are off by a scale", async () => {
    const cpu = cpuSession(() => [corners, [0, -1], [128]]);
    const gpu = gpuSession(() => [corners.map((v) => v * 2), [0, -1], [128]]);
    const { report } = await accelerate({ cpu, cpuTensor: FakeTensor as never, gpu: gpuBuild(gpu), graph: new Uint8Array(), warm: warm2, geometry: true });
    expect(report.active).toBe("cpu");
    expect(report.tried[0]!.reason).toMatch(/^output 0's value 0 is 20/);
  });
});

describe("where the GPU runs", () => {
  /** A session WebGPU took part of, giving the GPU `passes` compute passes a run. */
  const partly = (passes: number) => {
    const g = Object.assign(gpuSession(three), { partOnCpu: true, released: false });
    const run = g.run.bind(g);
    g.run = async (f) => {
      device.passes += passes;
      return run(f);
    };
    g.release = async () => {
      g.released = true;
    };
    return g;
  };

  it("says so when WebGPU could take only part of the graph, and its warm-up gave the GPU work", async () => {
    const { report } = await accelerate({ cpu: cpuSession(three), cpuTensor: FakeTensor as never, gpu: gpuBuild(partly(3)), graph: new Uint8Array(), warm: warm2 });
    expect(report.active).toBe("gpu");
    expect(report.engine).toBe(ENGINE_WEBGPU_PART);
    expect(report.tried[0]).toMatchObject({ engine: ENGINE_WEBGPU_PART, ok: true, reason: expect.stringContaining("part of it runs on the CPU") });
  });

  it("keeps the WASM build, not a GPU label, for a session WebGPU took none of", async () => {
    const g = partly(0);
    const { session: s, report } = await accelerate({ cpu: cpuSession(three), cpuTensor: FakeTensor as never, gpu: gpuBuild(g), graph: new Uint8Array(), warm: warm2 });
    expect(report.active).toBe("cpu");
    expect(report.engine).toBe(ENGINE_WASM);
    expect(report.tried[0]).toMatchObject({ tier: "gpu", engine: ENGINE_WEBGPU_PART, ok: false, reason: NONE_ON_GPU });
    expect(report.tried.at(-1)).toMatchObject({ tier: "cpu", engine: ENGINE_WASM, ok: true });
    expect(s.outputNames).toEqual(["a", "b", "c"]);
    expect(g.released).toBe(true);
  });

  it("keeps the WASM build where nothing counts what the GPU was given", async () => {
    const { report } = await accelerate({ cpu: cpuSession(three), cpuTensor: FakeTensor as never, gpu: gpuBuild(partly(3), { counted: false }), graph: new Uint8Array(), warm: warm2 });
    expect(report.active).toBe("cpu");
    expect(report.tried[0]).toMatchObject({ ok: false, reason: UNCHECKED_PART });
  });

  it("counts only its own warm-up: another session's run under way finishes first", async () => {
    // A session already on the GPU, with a run under way that gives the GPU work when it finishes.
    const busy = gpuSession(three);
    const { session: other } = await accelerate({ cpu: cpuSession(three), cpuTensor: FakeTensor as never, gpu: gpuBuild(busy), graph: new Uint8Array(), warm: warm2 });
    let finish!: () => void;
    const run = busy.run.bind(busy);
    busy.run = async (f) => {
      await new Promise<void>((r) => (finish = r));
      device.passes += 5;
      return run(f);
    };
    const running = other.run(warm2);
    await settle();
    // A session WebGPU took none of starts its check meanwhile: the other run's passes aren't its own.
    const checking = accelerate({ cpu: cpuSession(three), cpuTensor: FakeTensor as never, gpu: gpuBuild(partly(0)), graph: new Uint8Array(), warm: warm2 });
    await settle();
    finish();
    await running;
    const { report } = await checking;
    expect(report.active).toBe("cpu");
    expect(report.tried[0]!.reason).toBe(NONE_ON_GPU);
  });

  it("is off by default, and opting in remembers it on this device", () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) });
    try {
      expect(savedGpu()).toBe(false);
      // Legacy "cpu" or any non-"on" value stays off.
      store.set(GPU_KEY, "cpu");
      expect(savedGpu()).toBe(false);
      saveGpu(true);
      expect(store.get(GPU_KEY)).toBe("on");
      expect(savedGpu()).toBe(true);
      saveGpu(false);
      expect(store.has(GPU_KEY)).toBe(false);
      expect(savedGpu()).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("says off in Scan settings when that's the device's choice", async () => {
    const { report } = await accelerate({ cpu: cpuSession(three), cpuTensor: FakeTensor as never, gpu: null, graph: new Uint8Array(), warm: warm2 });
    expect(report.tried[0]!.reason).toBe(GPU_OFF_REASON);
  });

  it("rejects WebGPU when its warm run is slower than the CPU, or partial webgpu+cpu is barely faster", async () => {
    expect(slowerThanCpu(20, 45, false)).toBe("slower than the CPU (45 ms vs 20 ms)");
    expect(slowerThanCpu(20, 18, true)).toBe("barely faster than the CPU (18 ms vs 20 ms) while running partly on the CPU");
    expect(slowerThanCpu(20, 12, true)).toBeNull();
    expect(slowerThanCpu(0.5, 5, false)).toBeNull();

    const stampClock = (stamps: number[]) => {
      let i = 0;
      return () => stamps[i++]!;
    };

    const slowGpu = Object.assign(gpuSession(three), { released: false, async release() { this.released = true; } });
    const slowRes = await accelerate({
      cpu: cpuSession(three),
      cpuTensor: FakeTensor as never,
      gpu: gpuBuild(slowGpu),
      graph: new Uint8Array(),
      warm: warm2,
      clock: stampClock([0, 20, 100, 145]),
    });
    expect(slowRes.report.active).toBe("cpu");
    expect(slowRes.report.tried[0]).toMatchObject({ tier: "gpu", engine: ENGINE_WEBGPU, ok: false, ms: 45, reason: "slower than the CPU (45 ms vs 20 ms)" });
    expect(slowGpu.released).toBe(true);

    const marginalPart = partly(3);
    const marginalRes = await accelerate({
      cpu: cpuSession(three),
      cpuTensor: FakeTensor as never,
      gpu: gpuBuild(marginalPart),
      graph: new Uint8Array(),
      warm: warm2,
      clock: stampClock([0, 20, 100, 118]),
    });
    expect(marginalRes.report.active).toBe("cpu");
    expect(marginalRes.report.tried[0]).toMatchObject({
      tier: "gpu",
      engine: ENGINE_WEBGPU_PART,
      ok: false,
      ms: 18,
      reason: "barely faster than the CPU (18 ms vs 20 ms) while running partly on the CPU",
    });
    expect(marginalPart.released).toBe(true);

    const fastPart = partly(3);
    const fastRes = await accelerate({
      cpu: cpuSession(three),
      cpuTensor: FakeTensor as never,
      gpu: gpuBuild(fastPart),
      graph: new Uint8Array(),
      warm: warm2,
      clock: stampClock([0, 20, 100, 110]),
    });
    expect(fastRes.report.active).toBe("gpu");
    expect(fastRes.report.engine).toBe(ENGINE_WEBGPU_PART);
  });
});
