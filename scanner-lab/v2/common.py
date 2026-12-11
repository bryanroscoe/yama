"""Shared pieces for scanner v2: the whole-card 224 x 224 art models and their gallery (docs/scanner.md,
"Scanner v2"; docs/plans/scanner-hardware-accel.md, "v2 models").

Everything runs from a work directory outside the repository, `V2` (default: the current directory):

    V2/data/scryfall_cards/{front,back}/<scryfall id>.jpg   Scryfall `normal` images, one per artwork face
    V2/data/scryfall_unique_artwork.json                      Scryfall's unique-artwork bulk file
    V2/data/{hdris,backgrounds,negatives,public_mtg,scraped_mtg}
    V2/corpus/                                                people's scan photos (never leave the server)
    V2/pbr/, V2/runs/, V2/eval/, V2/tmp/

The gallery has one row per artwork face: a card's front, and a double-faced card's back as `<id>-1`,
as the bundle's arts index names them. A row's class is its index.
"""
from __future__ import annotations

import hashlib
import json
import os
import sys

import numpy as np

V2 = os.environ.get("V2", os.getcwd())
DATA = f"{V2}/data"
LAB = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if LAB not in sys.path:
    sys.path.insert(0, LAB)
os.umask(0o077)

MEAN = np.array([0.485, 0.456, 0.406], np.float32)
STD = np.array([0.229, 0.224, 0.225], np.float32)
SIDE = 224
DIM = 256


def md5i(s: str) -> int:
    return int(hashlib.md5(s.encode()).hexdigest(), 16)


def base(name: str | None) -> str:
    return (name or "").split(" // ")[0]


def gallery_rows(path: str | None = None) -> list[dict]:
    """Every artwork face with an image on disk, in a fixed order (Scryfall id, then face). Scryfall's
    placeholder pictures (a back face it has no scan of: the same image for many cards) are left out.
    Cached in V2/tmp/gallery_rows.json."""
    cache = f"{V2}/tmp/gallery_rows.json"
    if path is None and os.path.exists(cache):
        return json.load(open(cache))
    path = path or f"{DATA}/scryfall_unique_artwork.json"
    cards = json.load(open(path))
    rows = []
    for c in sorted(cards, key=lambda c: c["id"]):
        faces = c.get("card_faces") if "image_uris" not in c else None
        sides = [(0, c, "front")] if not faces else [(k, f, "front" if k == 0 else "back") for k, f in enumerate(faces[:2])]
        for k, f, side in sides:
            img = f"{DATA}/scryfall_cards/{side}/{c['id']}.jpg"
            if not os.path.exists(img):
                continue
            rows.append({
                "id": c["id"] if k == 0 else f"{c['id']}-1",
                "name": f.get("name") or c["name"],
                "set": c["set"], "number": c["collector_number"],
                "illustration_id": f.get("illustration_id") or c.get("illustration_id"),
                "oracle_id": c.get("oracle_id") or (f.get("oracle_id") if isinstance(f, dict) else None),
                "layout": c["layout"], "lang": c.get("lang"), "image": img,
                "frame": c.get("frame"), "border": c.get("border_color"), "full_art": bool(c.get("full_art")),
            })
    seen: dict[str, int] = {}
    digest = {}
    for r in rows:
        if r["id"].endswith("-1"):
            digest[r["id"]] = hashlib.md5(open(r["image"], "rb").read()).hexdigest()
            seen[digest[r["id"]]] = seen.get(digest[r["id"]], 0) + 1
    rows = [r for r in rows if seen.get(digest.get(r["id"], ""), 0) < 3]
    os.makedirs(os.path.dirname(cache), exist_ok=True)
    json.dump(rows, open(cache, "w"))
    return rows


def synth_holdout(row: dict) -> bool:
    """Cards never trained on, for the synthetic checks and the lock thresholds (about 1 in 100)."""
    return md5i(row["illustration_id"] or row["id"]) % 100 == 0


# ---- the whole-card warp, as the app does it (CardWarp.whole) ---------------------------------------

def homography(quad) -> np.ndarray:
    """3 x 3 from the unit square (u, v) onto quad TL, TR, BR, BL (CardWarp.homographyD)."""
    (x0, y0), (x1, y1), (x2, y2), (x3, y3) = [(float(a), float(b)) for a, b in np.asarray(quad, np.float64)]
    dx1, dx2, dx3 = x1 - x2, x3 - x2, x0 - x1 + x2 - x3
    dy1, dy2, dy3 = y1 - y2, y3 - y2, y0 - y1 + y2 - y3
    den = dx1 * dy2 - dx2 * dy1
    if den == 0.0:
        return np.full((3, 3), np.nan)
    g = (dx3 * dy2 - dx2 * dy3) / den
    h = (dx1 * dy3 - dx3 * dy1) / den
    a, b, c = x1 - x0 + g * x1, x3 - x0 + h * x3, x0
    d, e, f = y1 - y0 + g * y1, y3 - y0 + h * y3, y0
    return np.array([[a, b, c], [d, e, f], [g, h, 1.0]])


def warp_whole(rgb: np.ndarray, quad, side: int = SIDE) -> np.ndarray:
    """The card corner to corner as side x side uint8 RGB: pixel centres, bilinear, zeros outside, rounded
    half to even. The same arithmetic as CardWarp.whole and the web worker's warp (warp.ts)."""
    m = homography(quad)
    det = float(np.linalg.det(m)) if np.isfinite(m).all() else float("nan")
    if not np.isfinite(m).all() or not np.isfinite(det) or abs(det) <= 1e-9:
        return np.zeros((side, side, 3), np.uint8)
    t = (np.arange(side, dtype=np.float64) + 0.5) / side
    u, v = np.meshgrid(t, t)
    z = m[2, 0] * u + m[2, 1] * v + 1.0
    bad_z = (~np.isfinite(z)) | (np.abs(z) < 1e-9)
    safe_z = np.where(bad_z, 1.0, z)
    px = (m[0, 0] * u + m[0, 1] * v + m[0, 2]) / safe_z
    py = (m[1, 0] * u + m[1, 1] * v + m[1, 2]) / safe_z
    bad = bad_z | (~np.isfinite(px)) | (~np.isfinite(py))
    s_px = np.where(bad, 0.0, px)
    s_py = np.where(bad, 0.0, py)
    x0 = np.floor(s_px).astype(np.int64)
    y0 = np.floor(s_py).astype(np.int64)
    fx, fy = (s_px - x0)[..., None], (s_py - y0)[..., None]
    h, w = rgb.shape[:2]
    src = rgb.astype(np.float64)

    def at(x, y):
        ok = ((x >= 0) & (x < w) & (y >= 0) & (y < h))[..., None]
        return np.where(ok, src[np.clip(y, 0, h - 1), np.clip(x, 0, w - 1), :3], 0.0)

    s = ((1 - fx) * (1 - fy) * at(x0, y0) + fx * (1 - fy) * at(x0 + 1, y0)
         + (1 - fx) * fy * at(x0, y0 + 1) + fx * fy * at(x0 + 1, y0 + 1))
    s = np.where(bad[..., None] | (~np.isfinite(s)), 0.0, s)
    return np.clip(np.rint(s), 0, 255).astype(np.uint8)


def warp_fast(rgb: np.ndarray, quad, side: int = SIDE) -> np.ndarray:
    """warp_whole by OpenCV, for training (within a grey level or so of it)."""
    import cv2
    dst = np.float32([[-0.5, -0.5], [side - 0.5, -0.5], [side - 0.5, side - 0.5], [-0.5, side - 0.5]])
    m = cv2.getPerspectiveTransform(np.float32(quad), dst)
    return cv2.warpPerspective(rgb, m, (side, side), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT)


def normalise(u8: np.ndarray) -> np.ndarray:
    """(..., side, side, 3) uint8 -> (..., 3, side, side) float32, ImageNet-normalised."""
    x = (u8.astype(np.float32) / 255.0 - MEAN) / STD
    return np.ascontiguousarray(np.moveaxis(x, -1, -3))


# ---- the networks ------------------------------------------------------------------------------------

ARCHS = {
    # tier: (torchvision builder, weights enum name, feature channels)
    "fast": ("mobilenet_v3_large", "MobileNet_V3_Large_Weights", 960),
    "balanced": ("efficientnet_b0", "EfficientNet_B0_Weights", 1280),
    "accurate": ("resnet50", "ResNet50_Weights", 2048),
}


def make_net(tier: str, pretrained: bool = True):
    """Backbone, global average pool, a linear head to 256 and L2 normalisation: plain operators only
    (Conv, BatchNorm, ReLU/HardSwish/SiLU, depthwise, average pool, Gemm, ReduceL2/Div)."""
    import torch
    import torch.nn as nn
    import torchvision.models as M

    class Embedder(nn.Module):
        def __init__(self):
            super().__init__()
            build, wname, ch = ARCHS[tier]
            weights = getattr(M, wname).IMAGENET1K_V1 if pretrained else None
            m = getattr(M, build)(weights=weights)
            if build.startswith("resnet"):
                self.feat = nn.Sequential(m.conv1, m.bn1, m.relu, m.maxpool, m.layer1, m.layer2, m.layer3, m.layer4)
            else:
                self.feat = m.features
            self.tier = tier
            self.head = nn.Linear(ch, DIM)

        def forward(self, x):
            f = self.feat(x).mean(dim=(2, 3))
            e = self.head(f)
            # L2 normalisation spelled out (x / sqrt(sum x^2 + eps)): plain ops for every converter.
            return e / torch.sqrt((e * e).sum(dim=1, keepdim=True) + 1e-12)

    return Embedder()


def load_net(path: str, device="cpu"):
    import torch
    ck = torch.load(path, map_location="cpu", weights_only=True)
    net = make_net(ck["tier"], pretrained=False)
    net.load_state_dict(ck["model"])
    return net.to(device).eval()
