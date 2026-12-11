"""Export a v2 art model as the app runs it: `.onnx` (web view, and the app's ONNX Runtime) and `.tflite`
(the app's LiteRT: FP16 for its GPU, and INT8, `int8` in the name, for an NPU), then check each against the
PyTorch model on the CPU before anything is timed or shipped.

    python <lab>/v2/export.py CKPT.pt OUT_PREFIX [--tflite] [--int8]

Every file takes `card` float32 [1, 3, 224, 224] (the whole card, ImageNet-normalised, NCHW: warp.ts and
CardWarp.whole cut it outside the graph) and gives `embeddings` float32 [1, 256], L2-normalised. Only plain
operators: the graph is checked for GridSample, NonZero, TopK, loops, Gather/Slice and int64 or string
tensors, and refused if it has any.

Parity (docs/plans/scanner-hardware-accel.md, the app's own warm-up check): over 64 simulated captures,
the cosine with the PyTorch model's embedding must be at least 0.99 (ONNX, FP16) or 0.97 (INT8). INT8 is
calibrated on simulated captures of training cards only (never a scan photo). Writes OUT_PREFIX.parity.json.
`.tflite` export runs in the separate export venv (litert-torch), so the training venv stays as it is.
"""
from __future__ import annotations

import argparse
import json
import os
import sys

import numpy as np
import torch

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import V2, gallery_rows, load_net, normalise, synth_holdout  # noqa: E402

FORBIDDEN_OPS = {"GridSample", "NonZero", "TopK", "Loop", "If", "Scan", "Gather", "GatherND", "GatherElements", "Slice", "Where", "Range", "Unique"}


def excluded_mask(rows, path=None):
    ex_ill, ex_name = set(), set()
    if path:
        with open(path) as f:
            ex = json.load(f)
        ex_ill, ex_name = set(ex.get("illustration_ids", [])), set(ex.get("names", []))
    return [synth_holdout(r) or r["illustration_id"] in ex_ill or r["name"].split(" // ")[0] in ex_name for r in rows]


def samples(n=64, seed=5, train=True, exclude=None):
    """Simulated captures (aug.quick_item) of training cards (excluding holdouts) or synthetic hold-out ones, 224 x 224 uint8."""
    import aug
    all_rows = gallery_rows()
    if train:
        ex = excluded_mask(all_rows, exclude)
        rows = [r for r, skip in zip(all_rows, ex) if not skip]
    else:
        rows = [r for r in all_rows if synth_holdout(r)]
    rng = np.random.default_rng(seed)
    out = []
    for k in rng.choice(len(rows), n, replace=False):
        out.append(aug.quick_item(aug.read_rgb(rows[int(k)]["image"]), rng, None))
    return np.stack(out)


def export_onnx(net, path):
    import onnx
    x = torch.zeros(1, 3, 224, 224)
    torch.onnx.export(net, x, path, input_names=["card"], output_names=["embeddings"], opset_version=17, do_constant_folding=True, dynamo=False)
    m = onnx.load(path)
    ops = {n.op_type for n in m.graph.node}
    bad = ops & FORBIDDEN_OPS
    types = {i.type.tensor_type.elem_type for i in list(m.graph.input) + list(m.graph.output)}
    if bad or types != {onnx.TensorProto.FLOAT}:
        raise SystemExit(f"{path}: forbidden ops {sorted(bad)} or non-float io {types}")
    dims = [d.dim_value for d in m.graph.input[0].type.tensor_type.shape.dim]
    assert dims == [1, 3, 224, 224], dims
    return sorted(ops)


class Named(torch.nn.Module):
    """The tensor names the app's LiteRT looks up (LiteRtEmbedder: `card` in, `embeddings` out)."""

    def __init__(self, net):
        super().__init__()
        self.net = net

    def forward(self, card):
        return {"embeddings": self.net(card)}


def export_tflite(net, path, int8=False, calib=None, how="ai8"):
    import litert_torch
    net = Named(net).eval()
    kw = {"card": torch.zeros(1, 3, 224, 224)}
    if not int8:
        # FP16 weights: LiteRT's GPU runs half precision natively.
        from litert_torch.generative.quantize import quant_recipes  # type: ignore
        from litert_torch.quantize.quant_config import QuantConfig  # type: ignore
        edge = litert_torch.convert(net, sample_args=(), sample_kwargs=kw, quant_config=quant_recipes.full_fp16_recipe())
    else:
        # Full integer (int8 weights and activations) through the LiteRT
        # quantizer on the float model, calibrated on training-card captures.
        import tempfile
        from ai_edge_litert.interpreter import Interpreter  # type: ignore
        from ai_edge_quantizer import quantizer, recipe  # type: ignore
        edge = litert_torch.convert(net, sample_args=(), sample_kwargs=kw)
        with tempfile.TemporaryDirectory(dir=os.environ.get("TMPDIR")) as td:
            f32 = os.path.join(td, "f32.tflite")
            edge.export(f32)
            sig = Interpreter(model_path=f32).get_signature_list()
            key = next(iter(sig))
            name = sig[key]["inputs"][0]
            # The app feeds and reads float tensors, so the graph's input
            # layout op and the L2-norm tail stay float; everything between
            # runs int8 with quantize/dequantize at the joins.
            rec = {"ai8": recipe.static_wi8_ai8, "ai16": recipe.static_wi8_ai16, "weights": recipe.weight_only_wi8_afp32}[how]()
            keep = {"algorithm_key": "no_quantize", "op_config": {"compute_precision": "FLOAT", "explicit_dequantize": False}}
            for op in ("INPUT", "OUTPUT", "TRANSPOSE"):
                rec.append({"regex": ".*", "operation": op, **keep})
            # The pooled features and the 256-wide head stay float too: int8 there cost the deep
            # model its 0.97 floor (min cosine 0.968, 10 Dec 2026) for a sliver of the work.
            for op in ("MEAN", "FULLY_CONNECTED"):
                rec.append({"regex": ".*", "operation": op, **keep})
            for op in ("MUL", "SUM", "ADD", "SQRT", "DIV"):
                rec.append({"regex": r"Embedder(_net)?;\d|serving_default_.*output", "operation": op, **keep})
            qt = quantizer.Quantizer(f32, rec)
            data = {key: [{name: normalise(calib[k:k + 1])} for k in range(len(calib))]}
            res = qt.calibrate(data)
            qt.quantize(res).export_model(path, overwrite=True)
        return
    edge.export(path)


def parity(net, path, crops, floor):
    from embedders import load_embedder
    with torch.no_grad():
        ref = net(torch.from_numpy(normalise(crops))).numpy()
    got = load_embedder(path)(crops)
    norms = np.linalg.norm(got, axis=1)
    max_norm_err = float(np.max(np.abs(norms - 1.0)))
    cos = (ref * got).sum(1) / np.maximum(norms * np.linalg.norm(ref, axis=1), 1e-12)
    return {"file": os.path.basename(path), "bytes": os.path.getsize(path), "min_cosine": round(float(cos.min()), 5),
            "mean_cosine": round(float(cos.mean()), 5), "max_norm_err": round(max_norm_err, 5),
            "floor": floor, "pass": bool(cos.min() >= floor and max_norm_err <= 0.01)}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("ckpt")
    ap.add_argument("out")
    ap.add_argument("--tflite", action="store_true")
    ap.add_argument("--int8", action="store_true")
    ap.add_argument("--onnx", action="store_true")
    ap.add_argument("--exclude", default=None)
    a = ap.parse_args()
    default_exclude = f"{V2}/corpus/meta/exclude.json"
    if a.exclude is not None:
        if not os.path.isfile(a.exclude):
            ap.error(f"exclude file not found: {a.exclude}")
        exclude = a.exclude
    else:
        exclude = default_exclude if os.path.isfile(default_exclude) else None
    torch.set_num_threads(4)
    net = load_net(a.ckpt, "cpu")
    crops = samples(64, seed=5, train=False)  # hold-out cards: the check is on cards never trained on
    report = json.load(open(a.out + ".parity.json")) if os.path.exists(a.out + ".parity.json") else {}
    if a.onnx:
        report["onnx_ops"] = export_onnx(net, a.out + ".onnx")
        report["onnx"] = parity(net, a.out + ".onnx", crops, 0.99)
    if a.tflite:
        export_tflite(net, a.out + "-fp16.tflite")
        report["tflite_fp16"] = parity(net, a.out + "-fp16.tflite", crops, 0.99)
    if a.int8:
        # The most integer recipe that keeps the 0.97 floor: int8 activations, else int16 activations
        # with int8 weights, else int8 weights alone (float compute: smaller, but no NPU gain).
        calib = samples(256, seed=9, train=True, exclude=exclude)
        tried = []
        for how in ("ai8", "ai16", "weights"):
            export_tflite(net, a.out + "-int8.tflite", int8=True, calib=calib, how=how)
            got = parity(net, a.out + "-int8.tflite", crops, 0.97)
            tried.append({"recipe": how, "min_cosine": got["min_cosine"], "max_norm_err": got["max_norm_err"], "pass": got["pass"]})
            if got["pass"]:
                break
        report["tflite_int8"] = {**got, "recipe": how, "tried": tried}
    json.dump(report, open(a.out + ".parity.json", "w"), indent=1)
    print(json.dumps(report, indent=1))
    requested = [("onnx", a.onnx), ("tflite_fp16", a.tflite), ("tflite_int8", a.int8)]
    failed = [k for k, wanted in requested if wanted and not report.get(k, {}).get("pass")]
    if failed:
        print(f"Parity check failed: {', '.join(failed)}", file=sys.stderr, flush=True)
        sys.exit(1)


if __name__ == "__main__":
    main()
