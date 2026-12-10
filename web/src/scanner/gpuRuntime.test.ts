// The scanner's GPU tier's runtime (gpuRuntime.ts): every session is given the checked adapter's
// device in its WebGPU options (onnxruntime-web 1.31 takes a custom device only there), strict
// first and with the CPU fallback after, and the device's compute passes are counted for accel.ts.
import { beforeEach, describe, expect, it, vi } from "vitest";

const created: { graph: Uint8Array; options: Record<string, unknown> }[] = [];
let strictFails = false;

vi.mock("yama-ort-webgpu", () => ({
  env: { wasm: {}, webgpu: {} },
  Tensor: class {},
  InferenceSession: {
    async create(graph: Uint8Array, options: Record<string, unknown>) {
      created.push({ graph, options });
      const strict = !!(options.extra as { session?: Record<string, string> } | undefined)?.session?.disable_cpu_ep_fallback;
      if (strict && strictFails) throw new Error("node Foo has no WebGPU kernel");
      return { inputNames: ["x"], outputNames: ["y"], async run() {
        return {};
      } };
    },
  },
}));

vi.mock("../ortWebgpu", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ortWebgpu")>()),
  fetchPinned: async () => new Uint8Array([1, 2, 3]),
}));

/** A WebGPU device whose command encoders' compute passes can be begun. */
function fakeDevice() {
  return {
    lost: new Promise<never>(() => undefined),
    createCommandEncoder() {
      return {
        beginComputePass() {
          return { end() {} };
        },
      };
    },
  };
}

let device = fakeDevice();
vi.mock("./accel", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./accel")>()),
  hardwareAdapter: async () => ({ ok: true, vendor: "apple", adapter: { requestDevice: async () => device, limits: {}, features: new Set<string>() } }),
}));

beforeEach(() => {
  created.length = 0;
  strictFails = false;
  device = fakeDevice();
  vi.resetModules();
});

describe("the GPU tier's sessions", () => {
  it("are given the checked adapter's device in their WebGPU options, the strict compile first", async () => {
    const { loadGpuOrt } = await import("./gpuRuntime");
    const gpu = await loadGpuOrt();
    const s = await gpu.create(new Uint8Array([9]));
    expect(s.partOnCpu).toBeUndefined();
    expect(created).toHaveLength(1);
    expect(created[0]!.options.executionProviders).toEqual([{ name: "webgpu", device }]);
    expect(created[0]!.options.extra).toEqual({ session: { disable_cpu_ep_fallback: "1" } });
  });

  it("give the same device to the compile with the CPU fallback on, and say part runs on the CPU", async () => {
    strictFails = true;
    const { loadGpuOrt } = await import("./gpuRuntime");
    const gpu = await loadGpuOrt();
    const s = await gpu.create(new Uint8Array([9]));
    expect(s.partOnCpu).toBe(true);
    expect(created).toHaveLength(2);
    for (const c of created) expect((c.options.executionProviders as { device: unknown }[])[0]!.device).toBe(device);
    expect(created[1]!.options.extra).toBeUndefined();
  });

  it("count the compute passes the device is given, for accel.ts's check of where a model runs", async () => {
    const { loadGpuOrt } = await import("./gpuRuntime");
    const gpu = await loadGpuOrt();
    expect(gpu.computePasses?.()).toBe(0);
    // As onnxruntime-web dispatches kernels: an encoder made on the device, passes begun on it.
    const encoder = device.createCommandEncoder();
    encoder.beginComputePass();
    encoder.beginComputePass();
    device.createCommandEncoder();
    expect(gpu.computePasses?.()).toBe(2);
  });
});

describe("passCounter", () => {
  it("counts nothing it can't wrap", async () => {
    const { passCounter } = await import("./gpuRuntime");
    expect(passCounter({})).toBeNull();
  });
});
