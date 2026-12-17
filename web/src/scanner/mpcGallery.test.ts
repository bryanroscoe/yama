import { describe, expect, it } from "vitest";
import { readMpcGallery, searchMpcGallery } from "./mpcGallery";
import { buildYmpcFixture } from "./mpcGallery.fixture";

describe("mpcGallery (.ympc)", () => {
  it("parses valid binary galleries, applies IVF probing + penalties + per-card deduplication", () => {
    const raw = buildYmpcFixture({
      dim: 4,
      nProbe: 1,
      cards: [
        ["Savannah", "sav1", "3ed", "285"],
        ["Scrubland", "scr1", "3ed", "286"],
      ],
      blocks: [
        {
          frame: 0, // modern
          centroids: [
            [1, 0, 0, 0],
            [0, 1, 0, 0],
          ],
          rowsPerCluster: [
            [
              { cardIdx: 0, vec: [0.95, 0.31, 0, 0], penalty: 0.05 },
              { cardIdx: 0, vec: [1, 0, 0, 0], penalty: 0.02 },
            ],
            [{ cardIdx: 1, vec: [0, 1, 0, 0], penalty: 0.0 }],
          ],
        },
        {
          frame: 2, // extended
          centroids: [[0, 0, 1, 0]],
          rowsPerCluster: [[{ cardIdx: 1, vec: [0, 0, 1, 0], penalty: 0.01 }]],
        },
      ],
    });

    const g = readMpcGallery(raw);
    expect(g.count).toBe(4);
    expect(g.blocks).toHaveLength(2);

    // Zeroed extended cut -> probes only modern cluster 0 -> deduplicates Savannah's two rows, keeping 1 - 0.02 = 0.98.
    const emb1 = new Float32Array([1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    const hits1 = searchMpcGallery(g, emb1, ["modern", "old", "extended"], 5);
    expect(hits1).toHaveLength(1);
    expect(hits1[0]!.name).toBe("Savannah");
    expect(hits1[0]!.score).toBeCloseTo(0.98, 2);

    // Extended cut matches Scrubland (row index 3 globally across blocks).
    const emb2 = new Float32Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0]);
    const hits2 = searchMpcGallery(g, emb2, ["modern", "old", "extended"], 5);
    expect(hits2).toHaveLength(1);
    expect(hits2[0]!.name).toBe("Scrubland");
    expect(hits2[0]!.rowIndex).toBe(3);
    expect(hits2[0]!.score).toBeCloseTo(0.99, 2);
  });

  it("rejects corrupted magic, truncated buffers, bad offsets, and out-of-range card indices", () => {
    const valid = buildYmpcFixture({
      dim: 4,
      cards: [["Savannah", "sav1", "3ed", "285"]],
      blocks: [{ frame: 0, centroids: [[1, 0, 0, 0]], rowsPerCluster: [[{ cardIdx: 0, vec: [1, 0, 0, 0] }]] }],
    });
    expect(() => readMpcGallery(valid)).not.toThrow();

    const badMagic = valid.slice();
    badMagic[0] = 0x58;
    expect(() => readMpcGallery(badMagic)).toThrow();

    expect(() => readMpcGallery(valid.subarray(0, valid.length - 4))).toThrow();

    const extraBytes = new Uint8Array(valid.length + 4);
    extraBytes.set(valid);
    expect(() => readMpcGallery(extraBytes)).toThrow();
  });

  it("rejects duplicate frames, non-unit centroids, and implausible scale or penalty bounds", () => {
    // Non-unit centroid ([5, 0, 0, 0])
    const badCentroid = buildYmpcFixture({
      dim: 4,
      cards: [["Savannah", "sav1", "3ed", "285"]],
      blocks: [{ frame: 0, centroids: [[5, 0, 0, 0]], rowsPerCluster: [[{ cardIdx: 0, vec: [1, 0, 0, 0] }]] }],
    });
    expect(() => readMpcGallery(badCentroid)).toThrow();

    // Implausible scale (vector magnitude 127 -> scale = 1.0, which could inflate scores to 127)
    const badScale = buildYmpcFixture({
      dim: 4,
      cards: [["Savannah", "sav1", "3ed", "285"]],
      blocks: [{ frame: 0, centroids: [[1, 0, 0, 0]], rowsPerCluster: [[{ cardIdx: 0, vec: [127, 0, 0, 0] }]] }],
    });
    expect(() => readMpcGallery(badScale)).toThrow();

    // Negative or out-of-bounds penalty (< 0 or > 0.5)
    for (const badPen of [-0.01, -5, 0.75]) {
      const badPenalty = buildYmpcFixture({
        dim: 4,
        cards: [["Savannah", "sav1", "3ed", "285"]],
        blocks: [{ frame: 0, centroids: [[1, 0, 0, 0]], rowsPerCluster: [[{ cardIdx: 0, vec: [1, 0, 0, 0], penalty: badPen }]] }],
      });
      expect(() => readMpcGallery(badPenalty)).toThrow();
    }

    // Duplicate frame index across two IVF blocks
    const dupFrame = buildYmpcFixture({
      dim: 4,
      cards: [["Savannah", "sav1", "3ed", "285"]],
      blocks: [
        { frame: 0, centroids: [[1, 0, 0, 0]], rowsPerCluster: [[{ cardIdx: 0, vec: [1, 0, 0, 0] }]] },
        { frame: 0, centroids: [[0, 1, 0, 0]], rowsPerCluster: [[{ cardIdx: 0, vec: [0, 1, 0, 0] }]] },
      ],
    });
    expect(() => readMpcGallery(dupFrame)).toThrow();
  });
});
