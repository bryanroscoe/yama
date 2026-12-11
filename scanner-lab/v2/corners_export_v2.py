"""Export a card finder checkpoint (corners_train.py) for every runtime the app has, and check each:
- `.onnx`: corners_export.py's graph (uint8 `window` [256, 256, 4], as OrtDetector and recognizer.ts feed it);
- `-fp16.tflite` and `-int8.tflite`: float32 `window` [1, 256, 256, 4] holding 0..255 RGBA (LiteRtDetector),
  the same four outputs `quad` [4, 2], `up` [2], `centre` [2], `short` [1].

    python <lab>/v2/corners_export_v2.py CKPT.pt OUT_PREFIX DATA_DIR   (DATA_DIR/val: held-out windows; the
    INT8 file is calibrated on DATA_DIR/train windows)

Geometry parity, as AcceleratorChain checks it on the phone: every corner within 0.05 px + 2% (FP16) or 5%
(INT8) of the card's short side of the PyTorch answer. Writes OUT_PREFIX.parity.json. Runs in the export venv.
"""
from __future__ import annotations

import glob
import json
import os
import subprocess
import sys
import tempfile

import cv2
import numpy as np
import torch
import torch.nn as nn

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from corners_export import Exported  # noqa: E402
from corners_train import Corners  # noqa: E402


class Batched(nn.Module):
    """LiteRT's input: float32 [1, 256, 256, 4], values 0..255."""

    def __init__(self, inner):
        super().__init__()
        self.inner = inner

    def forward(self, window):
        x = window[0, :, :, :3].permute(2, 0, 1).unsqueeze(0) / 255
        corners, _, plog = self.inner.model((x - self.inner.mean) / self.inner.std)
        q = corners[0]
        p = torch.sigmoid(plog)
        e = (torch.roll(q, -1, 0) - q).norm(dim=-1)
        a, b = e[0] + e[2], e[1] + e[3]
        short = (torch.minimum(a, b) / 2 + torch.maximum(a, b) / 2 / 1.3968253968253967) / 2
        up = torch.stack([torch.zeros_like(p[0]), -4 * p[0]])
        return {"quad": q, "up": up, "centre": q.mean(0), "short": short.reshape(1)}


def windows(d, n, seed):
    """Windows with a card in them (a window without one has no geometry to agree on)."""
    files = sorted(f"{d}/{r['file']}" for f in glob.glob(f"{d}/labels_*.json") for r in json.load(open(f)) if r["present"] and r.get("quad"))
    rng = np.random.default_rng(seed)
    out = []
    for f in rng.choice(files, min(n, len(files)), replace=False):
        rgb = cv2.cvtColor(cv2.imread(f), cv2.COLOR_BGR2RGB)
        out.append(np.dstack([rgb, np.full(rgb.shape[:2], 255, np.uint8)]))
    return np.stack(out)


def tflite_out(path, w):
    from ai_edge_litert.interpreter import Interpreter
    run = Interpreter(model_path=path, num_threads=4).get_signature_runner()
    return np.stack([run(window=x.astype(np.float32)[None])["quad"].reshape(4, 2) for x in w])


def check(ref, got, rel):
    short = np.minimum(np.linalg.norm(ref[:, 1] - ref[:, 0], axis=1), np.linalg.norm(ref[:, 2] - ref[:, 1], axis=1))
    d = np.linalg.norm(got - ref, axis=2).max(1)
    ok = d <= 0.05 + rel * short
    return {"max_px": round(float(d.max()), 3), "worst_over_short": round(float((d / short).max()), 4), "pass_share": round(float(ok.mean()), 4), "pass": bool(ok.all())}


def check_parity_exit(report):
    failed = [k for k in ("onnx", "tflite_fp16", "tflite_int8") if not report.get(k, {}).get("pass")]
    if failed:
        print(f"Parity check failed: {', '.join(failed)}", file=sys.stderr, flush=True)
        sys.exit(1)


def main():
    ckpt, out, data = sys.argv[1:4]
    import litert_torch
    m = Corners(pretrained=False)
    m.load_state_dict(torch.load(ckpt, map_location="cpu"))
    m.eval()
    ex = Exported(m).eval()
    net = Batched(ex).eval()
    val = windows(f"{data}/val", 64, 3)
    with torch.no_grad():
        ref = np.stack([net(torch.from_numpy(x.astype(np.float32))[None])["quad"].numpy() for x in val])
    report = {}
    # The ONNX graph, from the lab's own exporter.
    subprocess.run([sys.executable, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "corners_export.py"), ckpt, out + ".onnx"], check=True)
    import onnxruntime as ort
    s = ort.InferenceSession(out + ".onnx", providers=["CPUExecutionProvider"])
    got = np.stack([np.asarray(s.run(None, {"window": x})[0]).reshape(4, 2) for x in val])
    report["onnx"] = {"file": os.path.basename(out + ".onnx"), "bytes": os.path.getsize(out + ".onnx"), **check(ref, got, 0.02)}
    x0 = {"window": torch.zeros(1, 256, 256, 4)}
    from litert_torch.generative.quantize import quant_recipes
    litert_torch.convert(net, sample_args=(), sample_kwargs=x0, quant_config=quant_recipes.full_fp16_recipe()).export(out + "-fp16.tflite")
    report["tflite_fp16"] = {"file": os.path.basename(out + "-fp16.tflite"), "bytes": os.path.getsize(out + "-fp16.tflite"), **check(ref, tflite_out(out + "-fp16.tflite", val), 0.02)}
    from ai_edge_litert.interpreter import Interpreter
    from ai_edge_quantizer import quantizer, recipe
    calib = windows(f"{data}/train", 200, 7)
    with tempfile.TemporaryDirectory(dir=os.environ.get("TMPDIR")) as td:
        f32 = os.path.join(td, "f32.tflite")
        litert_torch.convert(net, sample_args=(), sample_kwargs=x0).export(f32)
        sig = Interpreter(model_path=f32).get_signature_list()
        key = next(iter(sig))
        name = sig[key]["inputs"][0]
        # Int8 convolutions and dense layers (where an NPU's time goes); the corner vote (softmax,
        # offsets, rolls, norms) and the input and outputs stay float, as LiteRtDetector reads them.
        int8 = recipe.static_wi8_ai8()[0]
        keep = {"algorithm_key": "no_quantize", "op_config": {"compute_precision": "FLOAT", "explicit_dequantize": False}}
        rec = [{"regex": ".*", "operation": "*", **keep}]
        if os.environ.get("CORNERS_INT8", "weights") == "weights":  # int8 weights, float compute
            int8 = recipe.weight_only_wi8_afp32()[0]
        for op in ("CONV_2D", "DEPTHWISE_CONV_2D", "FULLY_CONNECTED"):
            rec.append({**int8, "operation": op})
        report["int8_recipe"] = os.environ.get("CORNERS_INT8", "weights")
        qt = quantizer.Quantizer(f32, rec)
        res = qt.calibrate({key: [{name: x.astype(np.float32)[None]} for x in calib]})
        qt.quantize(res).export_model(out + "-int8.tflite", overwrite=True)
    report["tflite_int8"] = {"file": os.path.basename(out + "-int8.tflite"), "bytes": os.path.getsize(out + "-int8.tflite"), **check(ref, tflite_out(out + "-int8.tflite", val), 0.05)}
    json.dump(report, open(out + ".parity.json", "w"), indent=1)
    print(json.dumps(report, indent=1))
    check_parity_exit(report)


if __name__ == "__main__":
    main()
