"""The v2 gallery: one 256-d vector per artwork face, from the accurate (teacher) model's view of each clean
Scryfall picture, with hub penalties, quantised to int8, in one file the app reads (galleryV2.ts, `readGalleryV2`).

    python <lab>/v2/gallery.py MODEL.(pt|onnx) OUT_PREFIX [DB_URI]

Writes OUT_PREFIX.npy (float32, for training the other tiers and for eval.py) and OUT_PREFIX.ygv2 (the
shipped file). DB_URI (read-only SQLite of Yama's database) fills each row's `printings`: how many printings
share its artwork; without it the column is 0 (the app then counts them from /api/scan/printings).

The .ygv2 layout, little-endian:

    "YGV2"  u32 header length  header (UTF-8 JSON)  zero padding to 4 bytes
    float32 scale[count]       each row's int8 step: v = q * scale
    float32 penalty[count]     subtracted from the row's cosine (hubness, CSLS-style)
    int8    q[count * dim]

Header: {"version": 1, "dim": 256, "count": N, "columns": [...], "rows": [[...], ...], "hub_k": 10, "hub_weight": W}.
A row's score for a query q (L2-normalised): (q . v_row) - penalty_row. Penalties are W x (r_row - median r),
where r_row is the mean cosine of the row with its hub_k nearest other rows: an artwork close to many others
(basic lands, tokens that share a frame) has to beat them by more.
"""
from __future__ import annotations

import json
import os
import struct
import sys

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import base, gallery_rows  # noqa: E402

COLUMNS = ["id", "name", "set", "number", "illustration_id", "layout", "printings"]
HUB_K = 10


def hubness(G: np.ndarray, k: int = HUB_K, chunk: int = 2048) -> np.ndarray:
    import torch
    dev = "cuda" if torch.cuda.is_available() else "cpu"
    g = torch.from_numpy(G).to(dev)
    out = np.zeros(len(G), np.float32)
    for s in range(0, len(G), chunk):
        sims = g[s:s + chunk] @ g.T
        idx = torch.arange(s, min(s + chunk, len(G)), device=dev)
        sims[torch.arange(len(idx), device=dev), idx] = -2
        out[s:s + chunk] = sims.topk(k, dim=1).values.mean(1).cpu().numpy()
    return out


def penalties(G: np.ndarray, weight: float) -> np.ndarray:
    r = hubness(G)
    return (weight * (r - np.median(r))).astype(np.float32)


def quantise(G: np.ndarray):
    scale = np.maximum(np.abs(G).max(axis=1), 1e-8) / 127.0
    q = np.clip(np.rint(G / scale[:, None]), -127, 127).astype(np.int8)
    return q, scale.astype(np.float32)


def write_ygv2(path, rows_meta, G, pen, hub_weight):
    q, scale = quantise(G)
    head = json.dumps({"version": 1, "dim": int(G.shape[1]), "count": int(G.shape[0]), "columns": COLUMNS,
                       "rows": rows_meta, "hub_k": HUB_K, "hub_weight": hub_weight}, separators=(",", ":")).encode()
    with open(path, "wb") as f:
        f.write(b"YGV2")
        f.write(struct.pack("<I", len(head)))
        f.write(head)
        f.write(b"\0" * ((-(8 + len(head))) % 4))
        f.write(scale.astype("<f4").tobytes())
        f.write(pen.astype("<f4").tobytes())
        f.write(q.tobytes())


def read_ygv2(path):
    b = open(path, "rb").read()
    assert b[:4] == b"YGV2"
    n = struct.unpack("<I", b[4:8])[0]
    head = json.loads(b[8:8 + n])
    p = 8 + n + ((-(8 + n)) % 4)
    c, d = head["count"], head["dim"]
    scale = np.frombuffer(b, "<f4", c, p)
    pen = np.frombuffer(b, "<f4", c, p + 4 * c)
    q = np.frombuffer(b, np.int8, c * d, p + 8 * c).reshape(c, d)
    return head, q, scale, pen


def rows_meta(rows, db_uri=None):
    counts = {}
    if db_uri:
        import sqlite3
        db = sqlite3.connect(db_uri, uri=True)
        counts = dict(db.execute("SELECT illustration_id, count(*) FROM printings WHERE illustration_id IS NOT NULL GROUP BY illustration_id"))
    return [[r["id"], base(r["name"]) if r["layout"] not in ("split", "flip", "adventure") else r["name"], r["set"], r["number"],
             r["illustration_id"], r["layout"], int(counts.get(r["illustration_id"], 0))] for r in rows]


def embed_gallery(model_path, rows):
    from embedders import load_embedder
    from common import normalise, warp_fast
    import cv2
    emb = load_embedder(model_path)
    out = np.zeros((len(rows), 256), np.float32)
    B = 64
    for s in range(0, len(rows), B):
        batch = []
        for r in rows[s:s + B]:
            rgb = cv2.cvtColor(cv2.imread(r["image"]), cv2.COLOR_BGR2RGB)
            h, w = rgb.shape[:2]
            batch.append(warp_fast(rgb, [[0, 0], [w, 0], [w, h], [0, h]]))
        out[s:s + len(batch)] = emb(np.stack(batch))
        if s % 6400 == 0:
            print(f"gallery {s}/{len(rows)}", flush=True)
    return out


def main():
    model, prefix = sys.argv[1], sys.argv[2]
    db_uri = sys.argv[3] if len(sys.argv) > 3 else None
    weight = float(os.environ.get("HUB_WEIGHT", "0.5"))
    rows = gallery_rows()
    G = embed_gallery(model, rows)
    G /= np.maximum(np.linalg.norm(G, axis=1, keepdims=True), 1e-12)
    np.save(prefix + ".npy", G)
    pen = penalties(G, weight)
    np.save(prefix + ".pen.npy", pen)
    write_ygv2(prefix + ".ygv2", rows_meta(rows, db_uri), G, pen, weight)
    head, q, scale, p2 = read_ygv2(prefix + ".ygv2")
    deq = q.astype(np.float32) * scale[:, None]
    cos = (deq * G).sum(1)
    print(f"{len(rows)} rows; int8 round trip cosine min {cos.min():.4f} mean {cos.mean():.5f}; "
          f"penalty range {pen.min():.3f}..{pen.max():.3f}; {os.path.getsize(prefix + '.ygv2') / 1e6:.1f} MB")


if __name__ == "__main__":
    main()
