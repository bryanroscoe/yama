import { describe, expect, it } from "vitest";
import { sameCard } from "./fuse";
import { rectQuad } from "./image";
import { meanEmbedding, sameTrack, VIEW_MAX, VIEW_MIN, ViewMemory, viewsAgree, type ArtView } from "./views";

const view = (x: number, vector: number[], names: string[] = ["Sol Ring"], rows = 1): ArtView => ({
  quad: rectQuad(x, 100, 300, 419),
  vector: Float32Array.from(vector),
  rows,
  dim: vector.length / rows,
  names,
});

describe("several views of one card (views.ts)", () => {
  it("averages L2-normalised rows, skipping a cut a view left empty, and normalises the mean", () => {
    // Two rows of two: the second view left its second row empty (a cut it didn't embed).
    const mean = meanEmbedding([view(0, [3, 0, 0, 2], [], 2), view(0, [0, 5, 0, 0], [], 2)]);
    expect(mean[0]).toBeCloseTo(Math.SQRT1_2, 5);
    expect(mean[1]).toBeCloseTo(Math.SQRT1_2, 5);
    // The second row is the first view's alone, normalised.
    expect(mean[2]).toBeCloseTo(0, 5);
    expect(mean[3]).toBeCloseTo(1, 5);
    // Empty in every view: stays empty, no NaN.
    const empty = meanEmbedding([view(0, [0, 0], [], 1), view(0, [0, 0], [], 1)]);
    expect([...empty]).toEqual([0, 0]);
  });

  it("gives views to average only from VIEW_MIN failed views of one outline track, the latest VIEW_MAX", () => {
    const m = new ViewMemory();
    for (let i = 1; i < VIEW_MIN; i += 1) expect(m.add(view(i * 5, [1, 0]))).toBeNull();
    expect(m.add(view(VIEW_MIN * 5, [1, 0]))?.length).toBe(VIEW_MIN);
    for (let i = VIEW_MIN + 1; i <= VIEW_MAX + 2; i += 1) expect(m.add(view(i * 5, [1, 0]))!.length).toBeLessThanOrEqual(VIEW_MAX);
    expect(m.size).toBe(VIEW_MAX);
    // Another card laid elsewhere (another track) starts again.
    expect(m.add(view(900, [1, 0]))).toBeNull();
    expect(m.size).toBe(1);
    // A frame that settled by itself, or the card gone, clears it.
    m.clear();
    expect(m.size).toBe(0);
    // The same card read the other way up (matchAt's half turn): another view, not averaged with these.
    m.clear();
    const q = rectQuad(0, 100, 300, 419);
    m.add({ ...view(0, [1, 0]), quad: q });
    m.add({ ...view(0, [1, 0]), quad: [q[2], q[3], q[0], q[1]] });
    expect(m.size).toBe(1);
    // Another embedding shape (another art model) starts again too.
    m.clear();
    m.add(view(0, [1, 0]));
    m.add(view(0, [1, 0, 0, 0], ["Sol Ring"], 2));
    expect(m.size).toBe(1);
  });

  it("follows one card as it tilts and moves a little, not a card laid beside it", () => {
    const a = rectQuad(100, 100, 300, 419);
    expect(sameTrack(a, rectQuad(130, 110, 290, 400))).toBe(true);
    // Tilted: one edge foreshortened.
    expect(sameTrack(a, [[110, 120], [390, 100], [400, 519], [100, 500]])).toBe(true);
    expect(sameTrack(a, rectQuad(450, 100, 300, 419))).toBe(false);
    expect(sameTrack(a, rectQuad(100, 100, 150, 210))).toBe(false);
  });

  it("takes the mean's card only when every view's own matches name it (wrong-card guard)", () => {
    const views = [view(0, [1, 0], ["Sol Ring", "Mind Stone"]), view(0, [1, 0], ["Mind Stone", "Sol Ring"]), view(0, [1, 0], ["Sol Ring", "Arcane Signet"])];
    expect(viewsAgree("Sol Ring", views, sameCard)).toBe(true);
    // Mind Stone is missing from the third view: the views don't agree on it.
    expect(viewsAgree("Mind Stone", views, sameCard)).toBe(false);
    // Either face of a two-faced card is that card.
    expect(viewsAgree("Westvale Abbey // Ormendahl, Profane Prince", [view(0, [1], ["Westvale Abbey"]), view(0, [1], ["Ormendahl, Profane Prince"])], sameCard)).toBe(true);
    expect(viewsAgree("Sol Ring", [], sameCard)).toBe(false);
  });
});
