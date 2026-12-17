import { describe, expect, it } from "vitest";
import { clientToVideoPoint, cropQuadToDispNorm, planClickCrop, videoNormToTilePercent } from "./coords";

describe("tabletop video coordinates", () => {
  it("maps center click in matching aspect ratio with and without 180deg rotation", () => {
    const rect = { left: 100, top: 50, width: 640, height: 360 };
    const normal = clientToVideoPoint(420, 230, rect, 1280, 720, false, "cover");
    expect(normal).not.toBeNull();
    expect(normal!.dispX).toBeCloseTo(0.5, 5);
    expect(normal!.dispY).toBeCloseTo(0.5, 5);
    expect(normal!.rawX).toBeCloseTo(0.5, 5);

    const offCenter = clientToVideoPoint(260, 140, rect, 1280, 720, true, "cover");
    expect(offCenter!.dispX).toBeCloseTo(0.25, 5);
    expect(offCenter!.dispY).toBeCloseTo(0.25, 5);
    expect(offCenter!.rawX).toBeCloseTo(0.75, 5);
    expect(offCenter!.rawY).toBeCloseTo(0.75, 5);
  });

  it("handles cover cropping when container is narrower than 16:9 stream", () => {
    const rect = { left: 0, top: 0, width: 400, height: 400 };
    const pt = clientToVideoPoint(200, 200, rect, 1600, 800, false, "cover");
    expect(pt!.dispX).toBeCloseTo(0.5, 5);
    expect(pt!.dispY).toBeCloseTo(0.5, 5);
    // Left edge of square container sits at x = 0.25 of the 2:1 video.
    const leftEdge = clientToVideoPoint(0, 200, rect, 1600, 800, false, "cover");
    expect(leftEdge!.dispX).toBeCloseTo(0.25, 5);
  });

  it("rejects clicks on letterboxed bands in contain mode", () => {
    const rect = { left: 0, top: 0, width: 400, height: 400 };
    expect(clientToVideoPoint(200, 10, rect, 1600, 800, false, "contain")).toBeNull();
    const inside = clientToVideoPoint(200, 200, rect, 1600, 800, false, "contain");
    expect(inside!.dispX).toBeCloseTo(0.5, 5);
    expect(inside!.dispY).toBeCloseTo(0.5, 5);
  });

  it("maps crop quads back to display coordinates accurately for both rotated and unrotated mats", () => {
    const cropNormal = planClickCrop(1000, 1000, 0.3, 0.4, { rotated: false, boxFraction: 0.4, outSize: 400 });
    expect(cropNormal.sw).toBe(400);
    // Center of crop canvas (200, 200) -> back to (0.3, 0.4).
    const mappedNormal = cropQuadToDispNorm(
      [
        [200, 200],
        [300, 200],
        [300, 300],
        [200, 300],
      ],
      cropNormal,
    );
    expect(mappedNormal[0]![0]).toBeCloseTo(0.3, 4);
    expect(mappedNormal[0]![1]).toBeCloseTo(0.4, 4);

    // Rotated 180deg: clicking at display (0.2, 0.3) -> raw center (0.8, 0.7), mapping back gives display (0.2, 0.3).
    const cropRot = planClickCrop(1000, 1000, 0.2, 0.3, { rotated: true, boxFraction: 0.4, outSize: 400 });
    const mappedRot = cropQuadToDispNorm(
      [
        [200, 200],
        [200, 200],
        [200, 200],
        [200, 200],
      ],
      cropRot,
    );
    expect(mappedRot[0]![0]).toBeCloseTo(0.2, 4);
    expect(mappedRot[0]![1]).toBeCloseTo(0.3, 4);
  });

  it("projects normalized video coordinates to overlay tile percent", () => {
    expect(videoNormToTilePercent(0.5, 0.5, 400, 400, 1600, 800, "cover")).toEqual([50, 50]);
    const [pctX, pctY] = videoNormToTilePercent(0.25, 0.5, 400, 400, 1600, 800, "cover");
    expect(pctX).toBeCloseTo(0, 5);
    expect(pctY).toBeCloseTo(50, 5);
  });

  it("accepts exact-top cover edge clicks with floating-point tolerance", () => {
    const rect = { left: 10, top: 20, width: 300, height: 185 };
    const topEdge = clientToVideoPoint(160, 20, rect, 1280, 720, false, "cover");
    expect(topEdge).not.toBeNull();
    expect(topEdge!.dispY).toBe(0);
    const botEdge = clientToVideoPoint(160, 205, rect, 1280, 720, false, "cover");
    expect(botEdge).not.toBeNull();
    expect(botEdge!.dispY).toBe(1);
  });
});
