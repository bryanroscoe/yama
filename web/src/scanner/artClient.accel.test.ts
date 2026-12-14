// @vitest-environment jsdom
// Where the scanner's models run, through artClient.ts (accel.ts): asked of both workers, kept up to
// date as the workers say a GPU session handed back to the CPU, and never left waiting when the
// scanner closes.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadArtRecognizer, type ArtWorkerReply, type ArtWorkerRequest, type BundleInfo } from "./artClient";
import type { LookWorkerReply, LookWorkerRequest } from "./look";
import { ENGINE_WASM, ENGINE_WEBGPU, type AccelReport, type WebAccel } from "./accel";

const V = "gallery-20261106T183001884398Z";
const info: BundleInfo = {
  version: V,
  ready: true,
  error: null,
  files: { detector: "d", embed: `/scan-bundle/${V}/embed.onnx`, search: "s", arts: "a" },
  bytes: { detector: 1, embed: 1, search: 1, arts: 1 },
  constants: { scene: 640 },
};
const look = { id: "look-v1", label: "Look", note: "", file: `/scan-bundle/${V}/look-1.onnx`, bytes: 9 };

const on = (active: "gpu" | "cpu"): AccelReport => ({ active, engine: active === "gpu" ? ENGINE_WEBGPU : ENGINE_WASM, vendor: "apple", tried: [] });

const workers: FakeWorker[] = [];
/** Whether the art worker answers `accel` (off: the answer never comes, as from a worker busy loading). */
let answerAccel = true;
/** Whether the look worker fails its next model load instead of becoming ready. */
let failNextLookModel = false;
class FakeWorker {
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: ErrorEvent) => void) | null = null;
  readonly asked: (ArtWorkerRequest | LookWorkerRequest)[] = [];
  readonly look: boolean;
  /** The look model's report as this worker holds it. */
  lookAccel: AccelReport = on("gpu");
  /** Look `accel` asks held back (answered by `answerHeld`), as from a worker busy comparing printings. */
  hold = false;
  held: number[] = [];
  answerHeld(accel: AccelReport = this.lookAccel) {
    for (const id of this.held.splice(0)) this.say({ type: "accel", id, accel });
  }
  constructor(url: URL) {
    this.look = String(url).includes("look.worker");
    workers.push(this);
  }
  say(m: ArtWorkerReply | LookWorkerReply) {
    setTimeout(() => this.onmessage?.({ data: m } as MessageEvent), 1);
  }
  postMessage(m: ArtWorkerRequest | LookWorkerRequest) {
    this.asked.push(m);
    if (!this.look) {
      if (m.type === "load") this.say({ type: "ready", ms: 1, arts: 3, accel: { detector: on("gpu"), embed: on("gpu") } });
      if (m.type === "accel" && answerAccel) this.say({ type: "accel", id: m.id, accel: { detector: on("gpu"), embed: on("cpu") } });
      return;
    }
    if (m.type === "model") {
      if (failNextLookModel) {
        failNextLookModel = false;
        this.say({ type: "ready", id: m.id, error: "Corrupt look graph" });
      } else {
        this.say({ type: "ready", id: m.id, error: null, accel: on("gpu") });
      }
    }
    if (m.type === "accel") {
      if (this.hold) this.held.push(m.id);
      else this.say({ type: "accel", id: m.id, accel: this.lookAccel });
    }
  }
  terminate() {}
}

const settle = () => new Promise((r) => setTimeout(r, 5));

beforeEach(() => {
  vi.stubGlobal("Worker", FakeWorker);
  workers.length = 0;
  answerAccel = true;
  failNextLookModel = false;
});
afterEach(() => vi.unstubAllGlobals());

describe("where the models run", () => {
  it("asks the look's worker for its live report, not the one from when it loaded", async () => {
    const art = (await loadArtRecognizer(undefined, { info, gpu: true }))!;
    expect(art.accelNow!()).toEqual({ detector: on("gpu"), embed: on("gpu"), look: null });
    await art.useLook(look);
    const lookWorker = workers[1]!;
    // The look model went back to the CPU since it loaded.
    lookWorker.lookAccel = on("cpu");
    const a = await art.accel!();
    expect(a.look?.active).toBe("cpu");
    expect(a.embed?.active).toBe("cpu");
    expect(lookWorker.asked).toContainEqual(expect.objectContaining({ type: "accel" }));
    // The device's choice of the GPU went to the look's worker too.
    expect(lookWorker.asked[0]).toMatchObject({ type: "model", gpu: true });
    art.dispose();
  });

  it("hears at once when either worker's GPU session hands back to the CPU", async () => {
    const art = (await loadArtRecognizer(undefined, { info }))!;
    await art.useLook(look);
    const heard: WebAccel[] = [];
    art.onAccel!((a) => heard.push(a));
    const [artWorker, lookWorker] = workers;
    artWorker!.say({ type: "accel-changed", accel: { detector: on("cpu"), embed: on("gpu") } });
    await settle();
    expect(heard.at(-1)).toMatchObject({ detector: { active: "cpu" }, embed: { active: "gpu" }, look: { active: "gpu" } });
    lookWorker!.say({ type: "accel-changed", accel: on("cpu") });
    await settle();
    expect(heard.at(-1)!.look?.active).toBe("cpu");
    // The timing record's snapshot, read at once.
    expect(art.accelNow!()).toMatchObject({ detector: { active: "cpu" }, look: { active: "cpu" } });
    art.dispose();
  });

  it("keeps a hand-back the art worker pushed while the look's answer was on its way", async () => {
    const art = (await loadArtRecognizer(undefined, { info }))!;
    await art.useLook(look);
    const [artWorker, lookWorker] = workers;
    lookWorker!.hold = true;
    const asking = art.accel!();
    // The art worker answers (card finder on the GPU), then its card finder hands back to the CPU.
    await settle();
    artWorker!.say({ type: "accel-changed", accel: { detector: on("cpu"), embed: on("cpu") } });
    await settle();
    lookWorker!.answerHeld();
    const a = await asking;
    expect(a.detector?.active).toBe("cpu");
    expect(a.look?.active).toBe("gpu");
    expect(art.accelNow!().detector?.active).toBe("cpu");
    art.dispose();
  });

  it("never takes a replaced look worker's answer for the look running now", async () => {
    const art = (await loadArtRecognizer(undefined, { info }))!;
    await art.useLook(look);
    const old = workers[1]!;
    old.hold = true;
    const asking = art.accel!();
    await settle();
    // The look switched off and on again: a new worker, its model on the GPU.
    await art.useLook(null);
    await art.useLook(look);
    const now = workers[2]!;
    expect(now).not.toBe(old);
    // The old worker's answer comes late, from a model no longer running.
    old.answerHeld(on("cpu"));
    await settle();
    await asking;
    expect(art.accelNow!().look?.active).toBe("gpu");
    await expect(art.accel!()).resolves.toMatchObject({ look: { active: "gpu" } });
    art.dispose();
  });

  it("answers an ask still waiting when the scanner closes (a speed test cancelled meanwhile)", async () => {
    const art = (await loadArtRecognizer(undefined, { info }))!;
    await art.useLook(look);
    answerAccel = false;
    const asking = art.accel!();
    await settle();
    art.dispose();
    await expect(asking).resolves.toEqual({ detector: null, embed: null, look: null });
    // And after it closed, at once.
    await expect(art.accel!()).resolves.toEqual({ detector: null, embed: null, look: null });
  });

  it("settles pending accel asks when replacing the look model fails", async () => {
    const art = (await loadArtRecognizer(undefined, { info }))!;
    await art.useLook(look);
    const lookWorker = workers[1]!;
    lookWorker.hold = true;
    const asking = art.accel!();
    await settle();
    failNextLookModel = true;
    const replacement = { id: "look-v2", label: "Look v2", note: "", file: `/scan-bundle/${V}/look-2.onnx`, bytes: 9 };
    await expect(art.useLook(replacement)).rejects.toThrow("Corrupt look graph");
    await expect(asking).resolves.toMatchObject({ look: null });
    expect(art.accelNow!().look).toBeNull();
    art.dispose();
  });

  it("settles pooling and subsequent accel, sample, and setPool calls when the art worker crashes", async () => {
    const art = (await loadArtRecognizer(undefined, { info }))!;
    const artWorker = workers[0]!;
    answerAccel = false;
    const inFlightPool = art.setPool!({ illustrations: ["a", "b"], ids: [] });
    const inFlightAccel = art.accel!();
    const inFlightSample = art.sample!(3);
    await settle();

    artWorker.onerror!(new ErrorEvent("error", { message: "worker crashed" }));

    await expect(inFlightPool).resolves.toBe(-1);
    await expect(inFlightSample).resolves.toEqual([]);
    await expect(inFlightAccel).resolves.toEqual({ detector: null, embed: null, look: null });

    // Subsequent calls after worker crash resolve immediately instead of hanging.
    await expect(art.setPool!({ illustrations: ["c"], ids: [] })).resolves.toBe(-1);
    await expect(art.sample!(2)).resolves.toEqual([]);
    await expect(art.accel!()).resolves.toEqual({ detector: null, embed: null, look: null });
    art.dispose();
  });
});
