"""Card-finder training windows from the PBR captures (pbr_shards.py): each capture cut as the scanner
cuts its 256 px window (corners_gen.warp_window), once coarse and once fine, labelled with the card's
corners as printed (TL, TR, BR, BL). Writes corners_train.py's format (labels_NNNN.json + jpgs).

    python <lab>/v2/corners_pbr.py OUT_DIR SHARD_DIR [SHARD_DIR ...]   (env SEED)

The PBR scenes add what the 24 Nov finder never saw: physically lit foils and sleeves, binder pages,
held cards and steep tilt.
"""
from __future__ import annotations

import json
import os
import sys

import cv2
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from corners_gen import warp_window  # noqa: E402

CHUNK = 500


def main():
    out, shards = sys.argv[1], sys.argv[2:]
    os.makedirs(out, exist_ok=True)
    rng = np.random.default_rng(int(os.environ.get("SEED", "11")))
    rows, n, chunk = [], 0, 0
    for sd in shards:
        for line in open(f"{sd}/labels.jsonl"):
            r = json.loads(line)
            bgr = cv2.imread(f"{sd}/scene_{r['n']:05d}.jpg")
            if bgr is None:
                continue
            q = np.asarray(r["quad"], np.float32)
            for kind in ("coarse", "fine"):
                win, wq = warp_window(bgr, q, rng, kind)
                name = f"{n:07d}{kind[0]}.jpg"
                cv2.imwrite(f"{out}/{name}", win, [cv2.IMWRITE_JPEG_QUALITY, 92])
                rows.append({"file": name, "present": True, "quad": wq.tolist(), "kind": kind, "card": str(r["row"]), "foil": r.get("meta", {}).get("foil"), "sleeve": r.get("meta", {}).get("sleeve"), "fingers": int(bool(r.get("meta", {}).get("finger")))})
            n += 1
            if len(rows) >= CHUNK:
                json.dump(rows, open(f"{out}/labels_{chunk:04d}.json", "w"))
                rows, chunk = [], chunk + 1
    if rows:
        json.dump(rows, open(f"{out}/labels_{chunk:04d}.json", "w"))
    print(out, n, "captures", flush=True)


if __name__ == "__main__":
    main()
