"""Run a v2 art model from any of its forms on a batch of 224 x 224 uint8 RGB crops -> (N, 256) float32.

`load_embedder(path)`: a training checkpoint (.pt, PyTorch), an .onnx file (ONNX Runtime, CPU) or a .tflite
file (LiteRT's interpreter, CPU; the export venv has it). The files have a fixed batch of 1 (`card`
[1, 3, 224, 224], NCHW), so they run one crop at a time, as the phone does.
"""
from __future__ import annotations

import numpy as np

from common import normalise


def load_embedder(path: str, threads: int = 4):
    if path.endswith(".pt"):
        import torch
        from common import load_net
        dev = "cuda" if torch.cuda.is_available() else "cpu"
        net = load_net(path, dev)

        def run(u8):
            with torch.no_grad():
                return net(torch.from_numpy(normalise(u8)).to(dev)).float().cpu().numpy()
        return run
    if path.endswith(".onnx"):
        import onnxruntime as ort
        o = ort.SessionOptions()
        o.intra_op_num_threads = threads
        o.inter_op_num_threads = 1
        s = ort.InferenceSession(path, o, providers=["CPUExecutionProvider"])
        name = s.get_inputs()[0].name

        def run(u8):
            x = normalise(u8)
            return np.concatenate([s.run(["embeddings"], {name: x[k:k + 1]})[0] for k in range(len(x))])
        return run
    if path.endswith(".tflite"):
        try:
            from ai_edge_litert.interpreter import Interpreter
        except ImportError:
            from tensorflow.lite import Interpreter  # type: ignore
        it = Interpreter(model_path=path, num_threads=threads)
        it.allocate_tensors()
        inp = it.get_input_details()[0]
        outs = it.get_output_details()
        out = next((d for d in outs if "embeddings" in d["name"]), outs[0])
        nhwc = list(inp["shape"]) == [1, 224, 224, 3]

        def run(u8):
            x = normalise(u8)
            res = []
            for k in range(len(x)):
                xi = x[k:k + 1]
                if nhwc:
                    xi = np.ascontiguousarray(xi.transpose(0, 2, 3, 1))
                it.set_tensor(inp["index"], xi.astype(np.float32))
                it.invoke()
                res.append(it.get_tensor(out["index"]).reshape(1, -1).copy())
            return np.concatenate(res)
        return run
    raise ValueError(path)
