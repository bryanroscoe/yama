"""Physically based training captures for v2 (pbr/render.py), written as bounded shards of phone frames.

    python <lab>/v2/pbr_shards.py OUT COUNT [SEED]     (V2 = the work directory; renders on CUDA)

Each shard is a folder of `scene_<n>.jpg` (640 x 480 frames, as the browser's downscale gives them) and
`labels.jsonl` with the gallery row (`row`), the card's and the sleeve's corners and the drawn parameters.
Only training cards are rendered (never a synthetic hold-out card, nor any card named in `--exclude`, a
JSON list of illustration ids and names: the real scan photos' cards). Piles and binder pages show other
training cards. Resumable: shards already complete are kept. HDRIs and backgrounds from V2/data.
"""
from __future__ import annotations

import json
import os
import sys
import time

import cv2
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import DATA, gallery_rows, synth_holdout  # noqa: E402

SHARD = 2000


def training_rows(exclude_path: str | None):
    rows = gallery_rows()
    ex_ill, ex_name = set(), set()
    if exclude_path:
        ex = json.load(open(exclude_path))
        ex_ill, ex_name = set(ex.get("illustration_ids", [])), set(ex.get("names", []))
    keep = [k for k, r in enumerate(rows) if not synth_holdout(r) and r["illustration_id"] not in ex_ill
            and r["name"].split(" // ")[0] not in ex_name]
    return rows, keep


def main():
    import torch
    torch.set_num_threads(4)
    if torch.cuda.is_available():
        torch.cuda.set_per_process_memory_fraction(0.65)
    from pbr.render import render_batch

    out, count = sys.argv[1], int(sys.argv[2])
    seed = int(sys.argv[3]) if len(sys.argv) > 3 else 20261210
    exclude = os.environ.get("EXCLUDE")
    rows, keep = training_rows(exclude)
    rng = np.random.default_rng(seed)
    os.makedirs(out, exist_ok=True)
    batch = 32
    t0, done = time.time(), 0
    for s in range(0, (count + SHARD - 1) // SHARD):
        d = f"{out}/shard_{s:03d}"
        if os.path.exists(f"{d}/.done"):
            done += SHARD
            rng.integers(len(keep), size=SHARD)  # keep the draw sequence the same on resume
            continue
        os.makedirs(d, exist_ok=True)
        pick = [keep[i] for i in rng.integers(len(keep), size=SHARD)]
        with open(f"{d}/labels.jsonl", "w") as lf:
            for b0 in range(0, SHARD, batch):
                ids = pick[b0:b0 + batch]
                o = render_batch([rows[k]["image"] for k in ids], seed=seed * 1000 + s * SHARD + b0, device="cuda",
                                 size=(640, 480), work_scale=1.5, hdri=f"{DATA}/hdris", backgrounds_dir=f"{DATA}/backgrounds",
                                 crop_mode="quad")
                for j, k in enumerate(ids):
                    n = b0 + j
                    cv2.imwrite(f"{d}/scene_{n:05d}.jpg", cv2.cvtColor(o.scene[j], cv2.COLOR_RGB2BGR), [cv2.IMWRITE_JPEG_QUALITY, 90])
                    m = o.meta[j]
                    lf.write(json.dumps({"n": n, "row": k, "quad": o.card_quad[j].round(2).tolist(),
                                         "sleeve_quad": o.sleeve_quad[j].round(2).tolist(),
                                         "meta": {x: m.get(x) for x in ("foil", "sleeve", "room", "background", "pitch", "yaw", "roll",
                                                                       "curl", "pile", "binder", "finger", "level", "seed") if x in m}}) + "\n")
        open(f"{d}/.done", "w").write("ok")
        done += SHARD
        el = time.time() - t0
        print(f"shard {s}: {done} captures, {el / 60:.1f} min", flush=True)
        if done >= count:
            break


if __name__ == "__main__":
    main()
