"""Card finders head to head on held-out windows: corner error over the card's short side (the order as
printed counts) and presence, per validation folder, for `.onnx` (uint8 [256, 256, 4] `window`, as
OrtDetector feeds it) and `.tflite` (float32 [1, 256, 256, 4], as LiteRtDetector feeds it) files.

    python <lab>/v2/corners_bench.py OUT.json DATA_DIR VAL[,VAL...] LABEL=MODEL [LABEL=MODEL ...]
"""
from __future__ import annotations

import glob
import json
import os
import sys

import cv2
import numpy as np


def runner(path):
    if path.endswith(".tflite"):
        from ai_edge_litert.interpreter import Interpreter
        sig = Interpreter(model_path=path, num_threads=4).get_signature_runner()

        def run(rgba):
            got = sig(window=rgba.astype(np.float32)[None])
            return got["quad"].reshape(4, 2), got["up"].reshape(2)
        return run
    import onnxruntime as ort
    o = ort.SessionOptions()
    o.intra_op_num_threads = 4
    s = ort.InferenceSession(path, o, providers=["CPUExecutionProvider"])

    def run(rgba):
        q, up, _, _ = s.run(None, {"window": rgba})
        return np.asarray(q).reshape(4, 2), np.asarray(up).reshape(2)
    return run


def err(q, truth):
    side = min(np.linalg.norm(truth[1] - truth[0]), np.linalg.norm(truth[2] - truth[1]))
    return float(np.linalg.norm(q - truth, axis=1).mean() / side)


def main():
    out, data, vals = sys.argv[1], sys.argv[2], sys.argv[3].split(",")
    models = [a.split("=", 1) for a in sys.argv[4:]]
    runs = {label: runner(path) for label, path in models}
    res = {}
    for v in vals:
        rows = [r for f in sorted(glob.glob(f"{data}/{v}/labels_*.json")) for r in json.load(open(f))]
        acc = {label: {"e": [], "ef": [], "pres": 0} for label in runs}
        for r in rows:
            win = cv2.cvtColor(cv2.imread(f"{data}/{v}/{r['file']}"), cv2.COLOR_BGR2RGB)
            rgba = np.ascontiguousarray(np.dstack([win, np.full(win.shape[:2], 255, np.uint8)]))
            for label, run in runs.items():
                q, up = run(rgba)
                acc[label]["pres"] += (float(np.hypot(*up)) / 4 >= 0.5) == bool(r["present"])
                if r["present"] and r.get("quad") is not None:
                    acc[label]["ef" if r.get("fingers") else "e"].append(err(q, np.float32(r["quad"])))
        res[v] = {}
        for label, a in acc.items():
            e = np.array(a["e"] + a["ef"])
            res[v][label] = {"n": len(rows), "median": round(float(np.median(e)), 4), "p90": round(float(np.percentile(e, 90)), 4),
                             "over25": round(float(np.mean(e > 0.25)), 4), "presence": round(a["pres"] / max(len(rows), 1), 4),
                             "fingers_median": round(float(np.median(a["ef"])), 4) if a["ef"] else None}
            print(v, label, res[v][label], flush=True)
    json.dump(res, open(out, "w"), indent=1)


if __name__ == "__main__":
    main()
