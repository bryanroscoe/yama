import { describe, expect, it } from "vitest";
import { accelerate, accelLine, cosine, disagreement, ENGINE_WASM, ENGINE_WEBGPU, hardwareAdapter, isAccelReport, notNumbers, PARITY_INT8, textured, type GpuOrt, type SessionLike, type TensorLike } from "./accel";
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

  it("goes to the CPU when the GPU device is lost", async () => {
    const cpu = session(cpuAnswer);
    const gpu = session(cpuAnswer);
    const g = gpuOf(gpu);
    const { session: s, report } = await accelerate({ cpu, cpuTensor: FakeTensor as never, gpu: g, graph: new Uint8Array(), warm });
    g.lost.forEach((l) => l("out of memory"));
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
    expect(await hardwareAdapter({ requestAdapter: async () => ({ info: { vendor: "apple", architecture: "common-3" } }) })).toEqual({ ok: true, vendor: "apple" });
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
    expect(bundleCan({ webgpu: false, native: null })).toEqual(["cuts", "settle"]);
    expect(bundleCan({ webgpu: true, native: null })).toEqual(["cuts", "settle", "webgpu"]);
    expect(bundleCan({ webgpu: false, native: { litert: true, available: ["cpu", "gpu", "npu"] } })).toEqual(["cuts", "settle", "litert-npu", "litert-gpu"]);
    expect(bundleCan({ webgpu: false, native: { litert: false, available: ["gpu"] } })).toEqual(["cuts", "settle"]);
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
