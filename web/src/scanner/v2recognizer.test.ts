import { describe, expect, it } from "vitest";
import { createRecognizer, parseArts, type ArtSpace, type OrtLike } from "./recognizer";
import { readGalleryV2 } from "./galleryV2";
import { ygv2 } from "./galleryV2.fixture";
import type { RgbaImage } from "./types";

// Scanner v2 in the recognizer (docs/scanner.md, "Scanner v2"): an art model that takes `card` (the
// whole card at 224 × 224, warped here) searches its own gallery, and asks the accurate tier about a
// frame it doesn't settle.

const constants = { scene: 640, det_input: 256, rotations: 4, refine_fill: 0.6, refine_min_side: 64, card_aspect: 88 / 63, frame_names: ["modern"] };
// The bundle's side: one artwork, never matched while a v2 model runs.
const bundleArts = parseArts([{ id: "z", name: "Bundle Card", set: "zzz", collector_number: "1", illustration_id: "ill-z" }]);
const gallery = readGalleryV2(
  ygv2(
    [
      ["a", "Sol Ring", "ecc", "57", "ill-a", "normal", 30],
      ["b", "Island", "fdn", "272", "ill-b", "normal", 400],
      ["c", "Forest", "fdn", "281", "ill-c", "normal", 400],
    ],
    [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]],
    [0, 0, 0],
  ),
);

class Tensor {
  constructor(
    readonly type: string,
    readonly data: Float32Array | Uint8Array,
    readonly dims: readonly number[],
  ) {}
}

/** Model bytes: 1 the finder, 3 the bundle's search graph, 4 the fast v2 model, 5 the accurate one. */
function fakeOrt(fast: number[], accurate: number[], onRun?: (kind: number) => void) {
  const fed: { model: number; dims: readonly number[] }[] = [];
  const ort: OrtLike = {
    Tensor: Tensor as unknown as OrtLike["Tensor"],
    InferenceSession: {
      async create(model) {
        const kind = model.length > 1 ? 3 : model[0]!;
        return {
          inputNames: kind === 1 ? ["window"] : kind === 3 ? ["embeddings"] : ["card"],
          async run(feeds: Record<string, unknown>): Promise<Record<string, { data: unknown }>> {
            if (kind === 1) {
              return {
                quad: { data: Float32Array.from([68, 44, 188, 44, 188, 212, 68, 212]) },
                up: { data: Float32Array.from([4, 0]) },
                centre: { data: Float32Array.from([128, 128]) },
                short: { data: Float32Array.from([120]) },
              };
            }
            if (kind === 3) throw new Error("The bundle's search graph ran for a v2 model");
            onRun?.(kind);
            const card = feeds.card as Tensor;
            fed.push({ model: kind, dims: card.dims });
            const v = kind === 4 ? fast : accurate;
            return { embeddings: new Tensor("float32", Float32Array.from(v), [1, 4]) };
          },
        };
      },
    },
  };
  return { ort, fed };
}

function frame(): RgbaImage {
  const data = new Uint8ClampedArray(640 * 640 * 4);
  for (let y = 0; y < 640; y += 1)
    for (let x = 0; x < 640; x += 1) {
      const v = (Math.floor(x / 16) + Math.floor(y / 16)) % 2 ? 230 : 20;
      data.set([v, v, v, 255], (y * 640 + x) * 4);
    }
  return { width: 640, height: 640, data };
}

const graphs = { detector: Uint8Array.of(1), embed: Uint8Array.of(4), search: Uint8Array.of(3, 3) };
const unit = (v: number[]) => {
  const n = Math.hypot(...v);
  return v.map((x) => x / n);
};

async function scan(fast: number[], accurate: number[], space: Partial<ArtSpace> = {}) {
  const fake = fakeOrt(fast, accurate);
  const sp: ArtSpace = { gallery, calibration: [1, 0], escalate: { graph: Uint8Array.of(5), calibration: [1, 0] }, ...space };
  const recognizer = await createRecognizer(fake.ort, graphs, constants, bundleArts, null, { space: sp });
  fake.fed.length = 0;
  const r = await recognizer.identify(frame());
  return { r, fed: fake.fed, recognizer, fake };
}

describe("a v2 art model", () => {
  it("feeds the whole card and searches its own gallery", async () => {
    const { r, fed } = await scan([0, 1, 0, 0], [1, 0, 0, 0]);
    expect(fed).toEqual([{ model: 4, dims: [1, 3, 224, 224] }]);
    expect(r.matches.map((m) => m.name)).toEqual(["Island", "Sol Ring", "Forest"]);
    expect(r.matches[0]!.score).toBeCloseTo(1, 2);
    expect(r.timings.cuts).toBe(1);
    expect(r.timings.escalated).toBeUndefined();
  });

  it("asks the accurate tier about a frame the fast one doesn't settle, and keeps its answer", async () => {
    // Fast: Island 0.71, Sol Ring 0.70 (no lead). Accurate: Sol Ring alone.
    const { r, fed } = await scan(unit([0.70, 0.71, 0, 0]), [1, 0, 0, 0]);
    expect(fed.map((f) => f.model)).toEqual([4, 5]);
    expect(r.matches[0]!.name).toBe("Sol Ring");
    expect(r.timings.escalated).toBe(true);
  });

  it("puts scores on the lock rule's scale with its calibration", async () => {
    const { r } = await scan([0, 1, 0, 0], [1, 0, 0, 0], { calibration: [0.5, 0.2], escalate: null });
    expect(r.matches[0]!.score).toBeCloseTo(0.7, 2);
    expect(r.matches[1]!.score).toBeCloseTo(0.2, 2);
  });

  it("pools the set lock's artworks from its own gallery", async () => {
    const fake = fakeOrt([0, 1, 0, 0], [1, 0, 0, 0]);
    const recognizer = await createRecognizer(fake.ort, graphs, constants, bundleArts, null, { space: { gallery, calibration: [1, 0] } });
    expect(recognizer.setPool([0, 2])).toBe(true);
    const r = await recognizer.identify(frame());
    expect(r.pool?.map((m) => m.name)).toEqual(["Sol Ring", "Forest"]);
  });

  it("won't switch to a v2 graph without its gallery, nor a bundle graph with one", async () => {
    const { recognizer } = await scan([0, 1, 0, 0], [1, 0, 0, 0]);
    await expect(recognizer.setEmbed(Uint8Array.of(4), null)).rejects.toThrow(/needs its gallery/);
  });

  it("accelerates the escalation tier under the distinct escalate role so embed state isn't overwritten", async () => {
    const roles: string[] = [];
    const fake = fakeOrt([0, 1, 0, 0], [1, 0, 0, 0]);
    await createRecognizer(fake.ort, graphs, constants, bundleArts, null, {
      space: { gallery, calibration: [1, 0], escalate: { graph: Uint8Array.of(5), calibration: [1, 0] } },
      accelerate: async (role, cpu) => {
        roles.push(role);
        return cpu;
      },
    });
    expect(roles).toEqual(["detector", "embed", "escalate"]);
  });

  it("keeps the primary read if optional escalation fails after startup", async () => {
    let throws = false;
    const fake = fakeOrt(unit([0.7, 0.71, 0, 0]), [1, 0, 0, 0], (kind) => {
      if (kind === 5 && throws) throw new Error("accurate session lost");
    });
    const recognizer = await createRecognizer(fake.ort, graphs, constants, bundleArts, null, {
      space: { gallery, calibration: [1, 0], escalate: { graph: Uint8Array.of(5), calibration: [1, 0] } },
    });
    fake.fed.length = 0;
    throws = true;
    const r = await recognizer.identify(frame());
    expect(r.matches[0]!.name).toBe("Island");
    expect(r.timings.escalated).toBeUndefined();
  });

  it("escalates by the calibrated lock rule (>= 0.82 outright, or >= 0.65 with >= 0.10 lead)", async () => {
    // Score 0.832 with tiny lead 0.010 settles via ART_SURE and skips escalation.
    const vSureClose = [0.71, 0.70, 0, Math.sqrt(Math.max(0, 1 - 0.71 * 0.71 - 0.70 * 0.70))];
    // scores before cal: [0.70, 0.71, 0]; calibration [1, 0.122] -> top=0.832, second=0.822 (lead 0.010 >= 0.82 sure).
    const s1 = await scan(vSureClose, [1, 0, 0, 0], { calibration: [1, 0.122] });
    expect(s1.r.matches[0]!.score).toBeCloseTo(0.832, 2);
    expect(s1.r.matches[1]!.score).toBeCloseTo(0.822, 2);
    expect(s1.fed.map((f) => f.model)).toEqual([4]);
    expect(s1.r.timings.escalated).toBeUndefined();

    // Score 0.66 with lead 0.12 settles via LEAD_FLOOR/LEAD_MARGIN and skips escalation.
    const vLead = unit([0.54, 0.66, 0, 0]);
    const scaleLead = 0.66 / vLead[1]!;
    const s2 = await scan(vLead, [1, 0, 0, 0], { calibration: [scaleLead, 0] });
    expect(s2.r.matches[0]!.score).toBeCloseTo(0.66, 2);
    expect(s2.r.matches[0]!.score - s2.r.matches[1]!.score).toBeCloseTo(0.12, 2);
    expect(s2.fed.map((f) => f.model)).toEqual([4]);

    // Score 0.66 with lead 0.05 fails both ART_SURE and LEAD_MARGIN and escalates.
    const vWeak = unit([0.61, 0.66, 0, 0]);
    const scaleWeak = 0.66 / vWeak[1]!;
    const s3 = await scan(vWeak, [1, 0, 0, 0], { calibration: [scaleWeak, 0] });
    expect(s3.fed.map((f) => f.model)).toEqual([4, 5]);
    expect(s3.r.matches[0]!.name).toBe("Sol Ring");
    expect(s3.r.timings.escalated).toBe(true);
  });

  it("keeps the primary read when optional escalation resolves an invalid embedding", async () => {
    for (const bad of [[0, 0, 0, 0], [Number.NaN, 0, 0, 0]]) {
      const { r, fed } = await scan(unit([0.7, 0.71, 0, 0]), bad);
      expect(fed.map((f) => f.model)).toEqual([4, 5]);
      expect(r.matches[0]!.name).toBe("Island");
      expect(r.timings.escalated).toBeUndefined();
    }
  });
});
