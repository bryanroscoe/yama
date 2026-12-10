"""The parity fixture for the app's own card warp (web/android/.../CardWarp.java,
docs/plans/scanner-hardware-accel.md): what `models/front.onnx` (the art graph's warp and 17 frame cuts,
split.py) gives on two made-up scenes, and what the whole-card 224 x 224 crop for v2 models gives by
its definition below. The scenes are a formula (`scene`), written the same way in CardWarpTest, so the
fixture carries only sampled pixels, each cut's mean, and a few normalised values.

python <lab>/warp_fixture.py OUT.json   (run from a lab directory with models/front.onnx)
"""
import json
import sys

import numpy as np
import onnx
import onnxruntime as ort

ROUNDED = "/Concat_22_output_0"  # the 17 cuts, rounded to whole 0..255 values, before normalising
SAMPLES = 48
WHOLE = 224
MEAN = np.array([0.485, 0.456, 0.406])
STD = np.array([0.229, 0.224, 0.225])

SCENES = [
    # An upright card well inside a portrait frame.
    {"width": 360, "height": 480, "quad": [[40, 50], [320, 60], [330, 430], [30, 420]]},
    # A card turned on its side, one corner past the frame's right edge (zero padding).
    {"width": 480, "height": 360, "quad": [[500, 30], [470, 340], [80, 350], [60, 10]]},
]


def scene(width, height):
    """RGBA, height x width x 4: CardWarpTest.scene writes the same formula."""
    y, x = np.mgrid[0:height, 0:width].astype(np.int64)
    rgba = np.empty((height, width, 4), np.uint8)
    rgba[..., 0] = (3 * x + 2 * y) % 256
    rgba[..., 1] = ((x * y) >> 4) % 256
    rgba[..., 2] = np.mod(200 - 2 * x + 3 * y, 256)
    rgba[..., 3] = 255
    return rgba


def homography(quad):
    (x0, y0), (x1, y1), (x2, y2), (x3, y3) = np.asarray(quad, np.float64)
    dx1, dx2, dx3 = x1 - x2, x3 - x2, x0 - x1 + x2 - x3
    dy1, dy2, dy3 = y1 - y2, y3 - y2, y0 - y1 + y2 - y3
    den = dx1 * dy2 - dx2 * dy1
    g = (dx3 * dy2 - dx2 * dy3) / den
    h = (dx1 * dy3 - dx3 * dy1) / den
    return np.array([[x1 - x0 + g * x1, x3 - x0 + h * x3, x0], [y1 - y0 + g * y1, y3 - y0 + h * y3, y0], [g, h, 1.0]])


def whole(rgba, quad, side=WHOLE):
    """The v2 whole-card crop: the card corner to corner, stretched to side x side, each output pixel
    sampled at its centre ((j + 0.5) / side), bilinear, zeros outside the frame, rounded half to even."""
    m = homography(quad)
    j, i = np.meshgrid(np.arange(side, dtype=np.float64), np.arange(side, dtype=np.float64))
    u, v = (j + 0.5) / side, (i + 0.5) / side
    z = m[2, 0] * u + m[2, 1] * v + m[2, 2]
    px = (m[0, 0] * u + m[0, 1] * v + m[0, 2]) / z
    py = (m[1, 0] * u + m[1, 1] * v + m[1, 2]) / z
    rgb = rgba[..., :3].astype(np.float64)
    h, w = rgb.shape[:2]
    x0 = np.floor(px).astype(np.int64)
    y0 = np.floor(py).astype(np.int64)
    fx, fy = px - x0, py - y0
    out = np.zeros((side, side, 3))
    for oy, ox, wt in ((0, 0, (1 - fx) * (1 - fy)), (0, 1, fx * (1 - fy)), (1, 0, (1 - fx) * fy), (1, 1, fx * fy)):
        xs, ys = x0 + ox, y0 + oy
        inside = (xs >= 0) & (xs < w) & (ys >= 0) & (ys < h)
        vals = np.zeros((side, side, 3))
        vals[inside] = rgb[ys[inside], xs[inside]]
        out += vals * wt[..., None]
    out = np.clip(np.rint(out), 0, 255)
    return out.transpose(2, 0, 1)  # 3 x side x side


def main(dst):
    src = onnx.load("models/front.onnx")
    rounded = onnx.utils.Extractor(src).extract_model(["scene", "quad"], [ROUNDED])
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = 1
    crops_rounded = ort.InferenceSession(rounded.SerializeToString(), opts, providers=["CPUExecutionProvider"])
    crops_normal = ort.InferenceSession("models/front.onnx", opts, providers=["CPUExecutionProvider"])
    rng = np.random.default_rng(20261210)
    out = {"note": "scanner-lab/warp_fixture.py: front.onnx's 17 cuts and the whole-card 224 crop on two made-up scenes", "scenes": []}
    for s in SCENES:
        rgba = scene(s["width"], s["height"])
        feeds = {"scene": rgba, "quad": np.asarray(s["quad"], np.float32)}
        r = crops_rounded.run(None, feeds)[0]  # 17 x 3 x 128 x 128, whole numbers
        n = crops_normal.run(None, feeds)[0]
        cuts = []
        for k in range(r.shape[0]):
            pos = np.stack([rng.integers(0, 3, SAMPLES), rng.integers(0, 128, SAMPLES), rng.integers(0, 128, SAMPLES)], 1)
            cuts.append({
                "mean": float(r[k].mean()),
                "samples": [[int(c), int(i), int(j), int(r[k, c, i, j])] for c, i, j in pos],
                "normalised": [[int(c), int(i), int(j), float(n[k, c, i, j])] for c, i, j in pos[:4]],
            })
        wc = whole(rgba, s["quad"])
        pos = np.stack([rng.integers(0, 3, SAMPLES), rng.integers(0, WHOLE, SAMPLES), rng.integers(0, WHOLE, SAMPLES)], 1)
        out["scenes"].append({
            **s,
            "cuts": cuts,
            "whole": {"side": WHOLE, "mean": float(wc.mean()), "samples": [[int(c), int(i), int(j), int(wc[c, i, j])] for c, i, j in pos]},
        })
    with open(dst, "w") as f:
        json.dump(out, f, separators=(",", ":"))
        f.write("\n")


if __name__ == "__main__":
    main(sys.argv[1])
