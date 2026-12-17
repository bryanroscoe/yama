import { afterEach, describe, expect, it, vi } from "vitest";
import { createRecognizer, parseArts, type ArtMatch, type OrtLike } from "./recognizer";
import { distinctArt, GLOBAL_MPC_INDEX, MPC_INDEX, mpcBackOf, mpcBackWins, mpcMatches, mpcModel, followPersonalMpc, parseMpc, personalMpc, regularTop } from "./mpc";
import { readMpcGallery } from "./mpcGallery";
import { buildYmpcFixture } from "./mpcGallery.fixture";
import type { RgbaImage } from "./types";

// MPC proxies known by their art (mpc.ts): a person's own MPC faces merge with the gallery by score
// and file as the printing the server named; card backs are read as `mpcBack` only when sure. The
// ONNX stand-in is the cascade test's: its modern cut embeds as [1,0,0,0] and its old cut as [0,1,0,0].

function varint(n: number): number[] {
  const out: number[] = [];
  while (n > 127) {
    out.push((n & 127) | 128);
    n = Math.floor(n / 128);
  }
  out.push(n);
  return out;
}
const field = (f: number, bytes: number[]) => [...varint(f * 8 + 2), ...varint(bytes.length), ...bytes];
const num = (f: number, v: number) => [...varint(f * 8), ...varint(v)];
const tensor = (name: string, dims: number[], dataType: number, raw: Uint8Array) => [
  ...dims.flatMap((d) => num(1, d)),
  ...num(2, dataType),
  ...field(8, [...new TextEncoder().encode(name)]),
  ...field(9, [...raw]),
];
function floatToHalf(v: number): number {
  const i = new Uint32Array(new Float32Array([v]).buffer)[0]!;
  const e = ((i >>> 23) & 0xff) - 127 + 15;
  return e <= 0 ? (i >>> 16) & 0x8000 : ((i >>> 16) & 0x8000) | (e << 10) | ((i >>> 13) & 0x3ff);
}

const D = 4;
/** Three frame cuts, so the first stage is cuts 0 and 1 and the second cut 2. */
const constants = { scene: 640, det_input: 256, rotations: 4, refine_fill: 0.6, refine_min_side: 64, card_aspect: 88 / 63, frame_names: ["modern", "old", "extended"] };
// A search graph the set lock can read: Sol Ring (modern), Island (old), Forest (extended).
const searchGraph = new Uint8Array(
  field(7, [
    ...field(5, tensor("gallery", [3, D], 10, new Uint8Array(new Uint16Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0].map(floatToHalf)).buffer))),
    ...field(5, tensor("frames", [3, 1], 7, new Uint8Array(new BigInt64Array([0n, 1n, 2n]).buffer))),
    ...field(5, tensor("penalties", [3], 1, new Uint8Array(new Float32Array([0, 0, 0]).buffer))),
  ]),
);
const arts = parseArts([
  { id: "a", name: "Sol Ring", set: "ecc", collector_number: "57", illustration_id: "ill-a" },
  { id: "b", name: "Island", set: "fdn", collector_number: "272", illustration_id: "ill-b" },
  { id: "c", name: "Forest", set: "fdn", collector_number: "281", illustration_id: "ill-c" },
]);

class Tensor {
  constructor(
    readonly type: string,
    readonly data: Uint8Array | Float32Array | BigInt64Array,
    readonly dims: readonly number[],
  ) {}
}

type Top = [number, number][];

/**
 * A stand-in ONNX Runtime: a card in the middle of the frame; the embed graph fills only the rows of
 * the cuts it's given; the search answers `first` while cut 2's row is empty, `all` once it isn't.
 */
function fakeOrt(first: Top, all: Top, takesCuts = true) {
  const cutsFed: (number[] | null)[] = [];
  const searched: Float32Array[] = [];
  const ort: OrtLike = {
    Tensor: Tensor as unknown as OrtLike["Tensor"],
    InferenceSession: {
      async create(model) {
        const kind = model.length > 1 ? 3 : model[0];
        return {
          inputNames: kind === 2 ? (takesCuts ? ["scene", "quad", "cuts"] : ["scene", "quad"]) : kind === 3 ? ["embeddings"] : ["window"],
          async run(feeds: Record<string, unknown>): Promise<Record<string, { data: unknown }>> {
            if (kind === 1) {
              return {
                quad: { data: Float32Array.from([68, 44, 188, 44, 188, 212, 68, 212]) },
                up: { data: Float32Array.from([4, 0]) },
                centre: { data: Float32Array.from([128, 128]) },
                short: { data: Float32Array.from([120]) },
              };
            }
            if (kind === 2) {
              const cuts = feeds.cuts ? Array.from((feeds.cuts as Tensor).data as BigInt64Array, Number) : null;
              cutsFed.push(cuts);
              const e = new Float32Array(3 * D);
              for (const c of cuts ?? [0, 1, 2]) e[c * D + c] = 1;
              return { embeddings: new Tensor("float32", e, [3, D]) };
            }
            const e = (feeds.embeddings as Tensor).data as Float32Array;
            searched.push(Float32Array.from(e));
            const top = e[2 * D + 2] ? all : first;
            return { indices: { data: BigInt64Array.from(top.map(([i]) => BigInt(i))) }, scores: { data: Float32Array.from(top.map(([, s]) => s)) } };
          },
        };
      },
    },
  };
  return { ort, cutsFed, searched };
}

const graphs = { detector: Uint8Array.of(1), embed: Uint8Array.of(2), search: searchGraph };

/** A 640 px frame with print on it (a checkerboard), so the found card isn't a blank surface. */
function frame(): RgbaImage {
  const data = new Uint8ClampedArray(640 * 640 * 4);
  for (let y = 0; y < 640; y += 1)
    for (let x = 0; x < 640; x += 1) {
      const v = (Math.floor(x / 16) + Math.floor(y / 16)) % 2 ? 230 : 20;
      data.set([v, v, v, 255], (y * 640 + x) * 4);
    }
  return { width: 640, height: 640, data };
}


const frameNames = constants.frame_names;

/** fp16 vectors as the server sends them: base64. */
function vectors(rows: number[][]): string {
  const half = new Uint16Array(rows.flat().map(floatToHalf));
  const bytes = new Uint8Array(half.buffer);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

/** The person's MPC supplement (GET /api/scan/mpc-supplement). */
const supplement = (rows: { vec: number[]; frame?: string; kind?: "card" | "back"; id?: string; name?: string }[]) => ({
  model: "test/embed",
  dim: D,
  columns: ["drive_id", "name", "source", "tags", "kind", "id", "set", "number"],
  rows: rows.map((r, i) => [`drive${i}`, r.name ?? "Sol Ring", "Chilli", ["Extended Art"], r.kind ?? "card", r.id ?? (r.kind === "back" ? "" : "print-sol"), r.kind === "back" ? "" : "c21", r.kind === "back" ? "" : "263"]),
  frames: rows.map((r) => r.frame ?? "modern"),
  vectors: vectors(rows.map((r) => r.vec)),
  pending: 0,
});

/** MPC Autofill's card backs (GET /api/scan/mpc-backs): no kind column, every row a back. */
const backs = (rows: { vec: number[]; frame?: string }[]) => ({
  model: "test/embed",
  dim: D,
  columns: ["drive_id", "name", "source"],
  rows: rows.map((_, i) => [`back${i}`, `Back ${i}`, "MPC Autofill"]),
  frames: rows.map((r) => r.frame ?? "modern"),
  vectors: vectors(rows.map((r) => r.vec)),
});

describe("parsing the MPC answers", () => {
  it("keeps a supplement's faces as printings of their card, and its backs apart", () => {
    const json = supplement([{ vec: [1, 0, 0, 0] }, { vec: [0, 1, 0, 0], kind: "back" }, { vec: [0, 0, 1, 0], id: "" }]);
    const faces = parseMpc(json, frameNames, "card")!;
    expect(faces.arts).toHaveLength(1);
    expect(faces.arts[0]).toMatchObject({ id: "print-sol", name: "Sol Ring", set: "c21", number: "263", mpc: { driveId: "drive0", kind: "card", source: "Chilli", tags: ["Extended Art"] } });
    const back = parseMpc(json, frameNames, "back")!;
    expect(back.arts.map((a) => [a.name, a.mpc.driveId])).toEqual([["MPC card back", "drive1"]]);
  });

  it("reads the card backs' answer as backs only, and a frame the bundle doesn't cut as modern", () => {
    const json = backs([{ vec: [1, 0, 0, 0], frame: "showcase" }]);
    expect(parseMpc(json, frameNames, "card")).toBeNull();
    const set = parseMpc(json, frameNames, "back")!;
    expect(mpcMatches(set, Float32Array.from([1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), 1)[0]).toMatchObject({ index: MPC_INDEX, score: 1 });
  });

  it("refuses an answer that isn't one, or whose vectors don't fit its rows", () => {
    expect(parseMpc(null, frameNames, "card")).toBeNull();
    expect(parseMpc({ ...supplement([{ vec: [1, 0, 0, 0] }]), vectors: vectors([[1, 0]]) }, frameNames, "card")).toBeNull();
    expect(parseMpc({ ...supplement([]) }, frameNames, "card")).toBeNull();
  });

  it("asks for the person's own MPC images quietly: none signed out or offline", async () => {
    expect(await personalMpc(async () => Promise.reject(new Error("401")))).toBeNull();
  });
});

describe("a card back known by its art", () => {
  const set = parseMpc(backs([{ vec: [0, 1, 0, 0], frame: "old" }]), frameNames, "back");
  const view = Float32Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0]);

  it("is said when it scores high and leads the card art", () => {
    expect(mpcBackOf([set], view, 0.5)).toMatchObject({ driveId: "back0", name: "Back 0", score: 1 });
  });

  it("is not said when the card art scores about as well, or the back scores low", () => {
    expect(mpcBackOf([set], view, 0.97)).toBeNull();
    expect(mpcBackOf([set], Float32Array.from([1, 0, 0, 0, 0.8, 0.6, 0, 0, 0, 0, 0, 0]), 0.2)).toBeNull();
    expect(mpcBackOf([null], view, 0)).toBeNull();
  });
});

async function recognise(first: Top, mpc: { cards?: unknown; backs?: unknown }) {
  const fake = fakeOrt(first, first);
  const recognizer = await createRecognizer(fake.ort, graphs, constants, arts, null, { mpcModel: "test/embed" });
  recognizer.setMpc({
    ...(mpc.cards ? { cards: parseMpc(mpc.cards, frameNames, "card") } : {}),
    ...(mpc.backs ? { backs: [parseMpc(mpc.backs, frameNames, "back")] } : {}),
  });
  return recognizer.identify(frame());
}

describe("the recognizer with MPC images", () => {
  it("puts a person's own MPC face first when it scores best, filed as the printing the server named", async () => {
    const r = await recognise([[1, 0.8], [0, 0.6]], { cards: supplement([{ vec: [1, 0, 0, 0] }]) });
    expect(r.matches[0]).toMatchObject({ id: "print-sol", name: "Sol Ring", index: MPC_INDEX, score: 1, mpc: { driveId: "drive0", kind: "card" } });
    expect(r.matches[1]).toMatchObject({ name: "Island", score: expect.closeTo(0.8, 5) });
    expect(r.matches[1]!.mpc).toBeUndefined();
  });

  it("leaves the gallery's match first when the MPC face scores lower", async () => {
    const r = await recognise([[1, 0.95], [0, 0.6]], { cards: supplement([{ vec: [0.8, 0, 0.6, 0] }]) });
    expect(r.matches[0]).toMatchObject({ name: "Island", score: expect.closeTo(0.95, 5) });
    expect(r.matches.find((m) => m.mpc)?.score).toBeCloseTo(0.8, 2);
  });

  it("says when the card in view is an MPC card back", async () => {
    const r = await recognise([[0, 0.4], [1, 0.3]], { backs: backs([{ vec: [0, 1, 0, 0], frame: "old" }]) });
    expect(r.mpcBack).toMatchObject({ driveId: "back0", source: "MPC Autofill" });
    const card = await recognise([[0, 0.97], [1, 0.3]], { backs: backs([{ vec: [0, 1, 0, 0], frame: "old" }]) });
    expect(card.mpcBack).toBeUndefined();
  });

  it("knows no MPC images until it's given them", async () => {
    const r = await recognise([[0, 0.9], [1, 0.3]], {});
    expect(r.matches.some((m) => m.mpc)).toBe(false);
    expect(r.mpcBack).toBeUndefined();
  });

  it("embeds an extended-art MPC face in stage 1 even when a modern gallery match would settle stage 1", async () => {
    // Stage 1 alone returns Forest? No — `first` gives Island [1] at 0.85 (>= FIRST_FLOOR 0.70, lead 0.35 >= 0.08),
    // which would normally stop the cascade before cut 2 ("extended") ran. With an extended-art MPC face loaded,
    // cut 2 runs in stage 1 so the MPC face still competes and wins.
    const fake = fakeOrt(
      [
        [1, 0.85],
        [0, 0.5],
      ],
      [
        [1, 0.85],
        [0, 0.5],
      ],
    );
    const recognizer = await createRecognizer(fake.ort, graphs, constants, arts, null, { mpcModel: "test/embed" });
    recognizer.setMpc({ cards: parseMpc(supplement([{ vec: [0, 0, 1, 0], frame: "extended", name: "Sol Ring" }]), frameNames, "card") });
    const r = await recognizer.identify(frame());
    expect(r.matches[0]).toMatchObject({ name: "Sol Ring", index: MPC_INDEX, score: 1, mpc: { driveId: "drive0", kind: "card" } });
    // First real identify run (index 1 after warmup's cut [0, 1]) embedded cut 2 alongside stage 1 in a single pass.
    expect(fake.cutsFed.slice(1)).toHaveLength(1);
  });
});

describe("an MPC answer for another gallery (review of #285)", () => {
  it("is refused when it's for another embedding model than the bundle's", () => {
    const json = supplement([{ vec: [1, 0, 0, 0] }]);
    expect(mpcModel("test")).toBe("test/embed");
    expect(parseMpc(json, frameNames, "card", { model: "test/embed", dim: D })).not.toBeNull();
    expect(parseMpc(json, frameNames, "card", { model: "gallery-older/embed", dim: D })).toBeNull();
    expect(parseMpc({ ...json, model: undefined }, frameNames, "card", { model: "test/embed" })).toBeNull();
    expect(parseMpc(backs([{ vec: [1, 0, 0, 0] }]), frameNames, "back", { model: "other/embed" })).toBeNull();
  });

  it("is refused when its vectors are another size than the gallery's", () => {
    const wide = { ...supplement([]), dim: 8, rows: supplement([{ vec: [1, 0, 0, 0] }]).rows, frames: ["modern"], vectors: vectors([[1, 0, 0, 0, 0, 0, 0, 0]]) };
    expect(parseMpc(wide, frameNames, "card")).not.toBeNull();
    expect(parseMpc(wide, frameNames, "card", { model: "test/embed", dim: D })).toBeNull();
    expect(parseMpc({ ...backs([{ vec: [1, 0, 0, 0] }]), dim: 0 }, frameNames, "back")).toBeNull();
  });

  it("is dropped by the recognizer when its vectors don't fit the gallery, whoever parsed it", async () => {
    const fake = fakeOrt([[1, 0.8]], [[1, 0.8]]);
    const recognizer = await createRecognizer(fake.ort, graphs, constants, arts, null, { mpcModel: "test/embed" });
    expect(recognizer.galleryDim).toBe(D);
    const wide = { ...supplement([]), dim: 8, rows: supplement([{ vec: [1, 0, 0, 0] }]).rows, frames: ["modern"], vectors: vectors([[1, 0, 0, 0, 0, 0, 0, 0]]) };
    recognizer.setMpc({ cards: parseMpc(wide, frameNames, "card"), backs: [parseMpc({ ...backs([]), dim: 8, rows: [["b", "B", "S"]], frames: ["modern"], vectors: vectors([[0, 1, 0, 0, 0, 0, 0, 0]]) }, frameNames, "back")] });
    const r = await recognizer.identify(frame());
    expect(r.matches.some((m) => m.mpc)).toBe(false);
    expect(r.mpcBack).toBeUndefined();
  });
});

describe("an MPC set the recognizer is given (review of #285)", () => {
  it("keeps the model its vectors were made with", () => {
    expect(parseMpc(supplement([{ vec: [1, 0, 0, 0] }]), frameNames, "card")!.model).toBe("test/embed");
    expect(parseMpc({ ...supplement([{ vec: [1, 0, 0, 0] }]), model: undefined }, frameNames, "card")).toBeNull();
  });

  it("is taken only when both its model and its vector size are the loaded gallery's", async () => {
    const run = async (mpcModel: string | undefined, json: unknown) => {
      const fake = fakeOrt([[1, 0.8]], [[1, 0.8]]);
      const recognizer = await createRecognizer(fake.ort, graphs, constants, arts, null, mpcModel ? { mpcModel } : {});
      recognizer.setMpc({ cards: parseMpc(json, frameNames, "card"), backs: [parseMpc(backs([{ vec: [0, 1, 0, 0], frame: "old" }]), frameNames, "back")] });
      return recognizer.identify(frame());
    };
    const ok = await run("test/embed", supplement([{ vec: [1, 0, 0, 0] }]));
    expect(ok.matches.some((m) => m.mpc)).toBe(true);
    // Same size, another model: dropped.
    const other = await run("test/embed", { ...supplement([{ vec: [1, 0, 0, 0] }]), model: "gallery-older/embed" });
    expect(other.matches.some((m) => m.mpc)).toBe(false);
    // The gallery's model not known here: every set dropped (fails closed).
    const unknown = await run(undefined, supplement([{ vec: [1, 0, 0, 0] }]));
    expect(unknown.matches.some((m) => m.mpc)).toBe(false);
    expect(unknown.mpcBack).toBeUndefined();
  });

  it("is dropped when the gallery's vector size isn't known", async () => {
    // A search graph the set lock can't read: no gallery, so no size to check against.
    const fake = fakeOrt([[1, 0.8]], [[1, 0.8]]);
    const recognizer = await createRecognizer(fake.ort, { ...graphs, search: Uint8Array.of(3) }, constants, arts, null, { mpcModel: "test/embed" });
    expect(recognizer.galleryDim).toBeNull();
    recognizer.setMpc({ cards: parseMpc(supplement([{ vec: [1, 0, 0, 0] }]), frameNames, "card") });
    const r = await recognizer.identify(frame());
    expect(r.matches.some((m) => m.mpc)).toBe(false);
  });
});

describe("which back wins when both back readings fire (review of #285)", () => {
  const back = { driveId: "d", name: "Proxy back", source: "JuxT", score: 0.95 };
  it("is the MPC back known by its art, over the standard back's colour test", () => {
    expect(mpcBackWins({ mpcBack: back, back: true, quad: [] })).toBe(true);
    expect(mpcBackWins({ mpcBack: back, quad: [] })).toBe(true);
    expect(mpcBackWins({ back: true, quad: [] })).toBe(false);
    expect(mpcBackWins({ mpcBack: back })).toBe(false);
  });
});

describe("a real card with the same art as a person's MPC face (review of #285)", () => {
  const face = (score: number, genuine?: number): ArtMatch =>
    ({ index: MPC_INDEX, id: "print-sol", name: "Sol Ring", set: "c21", number: "263", illustrationId: null, layout: "normal", printings: 1, score, ...(genuine !== undefined ? { genuine } : {}), mpc: { driveId: "d", kind: "card", name: "Sol Ring", source: "Chilli", tags: [] } });
  const real = (score: number): ArtMatch => ({ index: 0, id: "a", name: "Sol Ring", set: "ecc", number: "57", illustrationId: "ill-a", layout: "normal", printings: 1, score });

  it("tells same art from art no printing has", () => {
    expect(distinctArt(0.95, 0.93)).toBe(false);
    expect(distinctArt(0.9, 0.7)).toBe(false);
    expect(distinctArt(0.7, 0.62)).toBe(false);
    expect(distinctArt(0.9, 0.4)).toBe(true);
    expect(distinctArt(0.9, undefined)).toBe(true);
  });

  it("names the real card with the finish at Regular, and the MPC face only when its art is its own or the finish is Proxy", () => {
    expect(regularTop(face(0.95, 0.93), [face(0.95, 0.93), real(0.93)], false)).toMatchObject({ id: "a", index: 0 });
    expect(regularTop(face(0.95, 0.93), [face(0.95, 0.93), real(0.93)], false).mpc).toBeUndefined();
    expect(regularTop(face(0.95, 0.93), [face(0.95, 0.93), real(0.93)], true).mpc).toBeDefined();
    expect(regularTop(face(0.9, 0.4), [face(0.9, 0.4), real(0.4)], false).mpc).toBeDefined();
    // Its genuine rival not listed: the same match, as a real card's (not a proxy).
    const bare = regularTop(face(0.95, 0.9), [face(0.95, 0.9)], false);
    expect(bare.mpc).toBeUndefined();
    expect(bare.genuine).toBeUndefined();
  });

  it("keeps the card a title read confirmed: never another card's close art, its own real printing if listed", () => {
    // Title confirmed Sol Ring (A); the best genuine art is Mind Stone (B) at 0.66: too close to call the face a proxy.
    const other = { ...real(0.66), index: 7, id: "q1", name: "Mind Stone", illustrationId: "ill-stone" };
    const kept = regularTop(face(0.7, 0.66), [face(0.7, 0.66), other], false, true);
    expect(kept).toMatchObject({ id: "print-sol", name: "Sol Ring", index: MPC_INDEX });
    expect(kept.mpc).toBeUndefined();
    // Its own real printing listed below the other card: that's the one.
    expect(regularTop(face(0.7, 0.66), [face(0.7, 0.66), other, real(0.6)], false, true)).toMatchObject({ id: "a", name: "Sol Ring", index: 0 });
    // Not confirmed by a title: the best genuine match, as before.
    expect(regularTop(face(0.7, 0.66), [face(0.7, 0.66), other], false)).toMatchObject({ name: "Mind Stone" });
    // Global MPC gallery hits never keep proxy metadata outside Proxy finish, even if art looks distinct.
    const globalFace: ArtMatch = { ...face(0.92, 0.3), mpc: { driveId: "", kind: "card", name: "Sol Ring", source: "", tags: [], global: true } };
    expect(regularTop(globalFace, [globalFace, real(0.3)], false).mpc).toBeUndefined();
    expect(regularTop(globalFace, [globalFace], false).mpc).toBeUndefined();
    expect(regularTop(globalFace, [globalFace], true).mpc).toBeDefined();
  });

  it("is what the recognizer gives each MPC face: the best genuine score of the same read", async () => {
    const r = await recognise([[1, 0.8], [0, 0.6]], { cards: supplement([{ vec: [1, 0, 0, 0] }]) });
    expect(r.matches[0]!.genuine).toBeCloseTo(0.8, 5);
  });
});

describe("following the person's MPC images while the server makes them", () => {
  afterEach(() => vi.useRealTimers());
  const flush = async () => {
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  };

  it("asks again while some are pending and hands on each new answer, stopping once none are", async () => {
    vi.useFakeTimers();
    const answers: unknown[] = [{ rows: [], pending: 2 }, new Error("offline a moment"), { rows: [], pending: 2 }, { rows: [["a"]], pending: 1 }, { rows: [["a"], ["b"]], pending: 0 }];
    const asked: string[] = [];
    const got: unknown[] = [];
    followPersonalMpc(
      async (path) => {
        asked.push(path);
        const a = answers.shift();
        if (a instanceof Error) throw a;
        return a;
      },
      (p) => got.push(p),
      [3000, 5000, 8000, 12000, 15000, 15000],
    );
    await flush();
    expect(got).toEqual([{ rows: [], pending: 2 }]);
    await vi.advanceTimersByTimeAsync(3000); // the failed ask: nothing handed on, still asking
    expect(asked).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(5000); // the same answer again: not handed on twice
    expect(got).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(8000);
    await vi.advanceTimersByTimeAsync(12000);
    expect(got).toEqual([{ rows: [], pending: 2 }, { rows: [["a"]], pending: 1 }, { rows: [["a"], ["b"]], pending: 0 }]);
    // None pending: no more asks.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(asked).toHaveLength(5);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives up once its waits run out, and never asks again after the first fails (signed out)", async () => {
    vi.useFakeTimers();
    let n = 0;
    followPersonalMpc(async () => ((n += 1), { rows: [], pending: 1 }), () => undefined, [1000, 1000]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(n).toBe(3);
    let m = 0;
    followPersonalMpc(async () => ((m += 1), Promise.reject(new Error("401"))), () => undefined, [1000]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(m).toBe(1);
  });

  it("stops at once: the next ask is cancelled and an answer already on its way is dropped", async () => {
    vi.useFakeTimers();
    const got: unknown[] = [];
    let n = 0;
    const stop = followPersonalMpc(async () => ((n += 1), { rows: [], pending: 3 }), (p) => got.push(p), [3000]);
    await flush();
    expect(vi.getTimerCount()).toBe(1);
    stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(n).toBe(1);
    // In flight when stopped: never handed on.
    let answer: (v: unknown) => void = () => undefined;
    const late: unknown[] = [];
    const stop2 = followPersonalMpc(() => new Promise((r) => (answer = r)), (p) => late.push(p), [3000]);
    stop2();
    answer({ rows: [], pending: 1 });
    await flush();
    expect(late).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("global MPC Fill fallback gallery in recognizer", () => {
  it("runs only as fallback after primary stage-2 fails to settle, never adding stage-1 cuts or slowing real cards", async () => {
    const { ort, cutsFed } = fakeOrt([[0, 0.9], [1, 0.2]], [[0, 0.9], [1, 0.2]]);
    const r = await createRecognizer(ort, graphs, constants, arts, null, { mpcModel: "test/embed" });
    const ympc = readMpcGallery(
      buildYmpcFixture({
        model: "test/embed",
        dim: D,
        cards: [["Savannah", "sav1", "3ed", "285"]],
        blocks: [{ frame: 2, centroids: [[0, 0, 1, 0]], rowsPerCluster: [[{ cardIdx: 0, vec: [0, 0, 1, 0], penalty: 0 }]] }],
      }),
    );
    r.setMpc({ global: ympc });

    // Real card settles on stage 1 (modern+old only) without running stage 2 (extended) or global fallback.
    const settled = await r.identify(frame());
    expect(cutsFed.at(-1)).toEqual([0, 1]);
    expect(settled.matches[0]?.name).toBe("Sol Ring");
    expect(settled.matches[0]?.mpc).toBeUndefined();

    // Unknown real card (weak score 0.45): cascade falls through to stage 2 (extended),
    // and global .ympc fallback identifies the extended-art Savanna proxy!
    const weak = fakeOrt([[0, 0.45]], [[0, 0.45], [1, 0.4]]);
    const r2 = await createRecognizer(weak.ort, graphs, constants, arts, null, { mpcModel: "test/embed" });
    r2.setMpc({ global: ympc });
    const proxyRes = await r2.identify(frame());
    expect(weak.cutsFed.slice(-2)).toEqual([[0, 1], [2]]);
    expect(proxyRes.matches[0]).toMatchObject({
      name: "Savannah",
      set: "3ed",
      number: "285",
      index: GLOBAL_MPC_INDEX,
      mpc: { driveId: "", kind: "card", name: "Savannah", global: true },
    });
    expect(proxyRes.matches[0]!.score).toBeCloseTo(1, 1);

    // Mismatched model version is rejected (fails closed).
    const wrongModel = readMpcGallery(
      buildYmpcFixture({
        model: "other/embed",
        dim: D,
        cards: [["Savannah", "sav1", "3ed", "285"]],
        blocks: [{ frame: 2, centroids: [[0, 0, 1, 0]], rowsPerCluster: [[{ cardIdx: 0, vec: [0, 0, 1, 0] }]] }],
      }),
    );
    r2.setMpc({ global: wrongModel });
    const rejected = await r2.identify(frame());
    expect(rejected.matches[0]?.name).toBe("Sol Ring");
    expect(rejected.matches[0]?.mpc).toBeUndefined();
  });
});
