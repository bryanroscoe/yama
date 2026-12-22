// The look worker gives the GPU one call at a time: a model switch compiles and warms its session in
// turn with the looks under way. Two calls at once can leave onnxruntime-web's WebGPU build waiting
// for ever, and with it every later look.
import { afterEach, expect, it, vi } from "vitest";
import type { LookWorkerReply, LookWorkerRequest } from "./look";

class Tensor {
  constructor(
    readonly type: string,
    readonly data: unknown,
    readonly dims: readonly number[],
  ) {}
  dispose() {}
}

/** GPU calls under way, and the most at once. */
const gpu = { active: 0, most: 0, calls: 0 };
async function gpuCall<T>(answer: T): Promise<T> {
  gpu.calls += 1;
  gpu.active += 1;
  gpu.most = Math.max(gpu.most, gpu.active);
  await new Promise((r) => setTimeout(r, 10));
  gpu.active -= 1;
  return answer;
}
const embedding = () => ({ symbol: new Tensor("float32", Float32Array.from([1, 0, 0, 0]), [1, 4]), card: new Tensor("float32", Float32Array.from([1, 0, 0, 0]), [1, 4]) });
const names = { inputNames: ["scene", "quad"], outputNames: ["symbol", "card"] };

vi.mock("onnxruntime-web/wasm", () => ({ env: { wasm: {} }, Tensor, InferenceSession: { create: async () => ({ ...names, run: async () => embedding(), release: async () => undefined }) } }));
vi.mock("onnxruntime-web/ort-wasm-simd-threaded.wasm?url", () => ({ default: "/ort.wasm" }));
vi.mock("./scanCache", () => ({ cachedFile: async (url: string) => new TextEncoder().encode(url) }));
vi.mock("./gpuRuntime", () => ({
  loadGpuOrt: async () => ({ vendor: null, Tensor, onLost: () => undefined, create: () => gpuCall({ ...names, run: () => gpuCall(embedding()), release: async () => undefined }) }),
}));

afterEach(() => void vi.unstubAllGlobals());

it("switches the look model without a second GPU call beside a look's", async () => {
  const said: LookWorkerReply[] = [];
  const worker: { onmessage?: (e: { data: LookWorkerRequest }) => Promise<void>; postMessage: (m: LookWorkerReply) => void; location: { href: string; origin: string } } = {
    postMessage: (m) => void said.push(m),
    location: { href: "http://yama.test/", origin: "http://yama.test" },
  };
  vi.stubGlobal("self", worker);
  vi.stubGlobal("OffscreenCanvas", class {});
  vi.stubGlobal("createImageBitmap", async () => ({}));
  vi.stubGlobal("caches", { open: async () => Promise.reject(new Error("no cache here")) });
  await import("./look.worker");
  const send = (m: unknown) => worker.onmessage!({ data: m as LookWorkerRequest });
  await send({ type: "model", id: 1, url: "http://yama.test/a.onnx", bytes: 1, gpu: true });
  expect(said.at(-1)).toMatchObject({ type: "ready", id: 1, error: null, accel: { active: "gpu" } });
  const before = gpu.calls;
  const frame = () => ({ width: 260, height: 360, buffer: new Uint8ClampedArray(260 * 360 * 4).buffer, quad: [[5, 5], [255, 5], [255, 355], [5, 355]] });
  void send({ type: "look", id: 2, frames: Array.from({ length: 6 }, frame), candidates: [] });
  // The look's first run is under way when the switch comes.
  await vi.waitFor(() => expect(gpu.calls).toBeGreaterThan(before));
  await send({ type: "model", id: 3, url: "http://yama.test/b.onnx", bytes: 1, gpu: true });
  await vi.waitFor(() => expect(said.some((m) => m.type === "done")).toBe(true));
  expect(said.filter((m) => m.type === "ready")).toHaveLength(2);
  expect(gpu.most).toBe(1);
});
