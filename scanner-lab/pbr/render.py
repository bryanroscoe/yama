"""Physically based phone captures of cards, batched in PyTorch (CUDA, MPS or CPU).

    from pbr.render import render_batch
    out = render_batch(cards, seed=7, device="cuda", size=(853, 640))
    out.scene        # [B, H, W, 3] uint8, the phone frame after JPEG and the browser's downscale
    out.card_quad    # [B, 4, 2] float32, the card's true corners, TL, TR, BR, BL, in scene pixels
    out.sleeve_quad  # [B, 4, 2] the sleeve's outer corners (the card's for a bare card)
    out.crop         # [B, 224, 224, 3] uint8, the whole printed card cut from the scene
    out.meta         # one dict per item: every parameter drawn, for filtering or stratifying

`cards` are RGB uint8 arrays (Scryfall `normal` images: any size, the card's full face), image paths (read
only when a chunk needs them), or a float tensor [B, 3, h, w] in [0, 1] sRGB. Only the chunk being rendered
(its own cards and the few its piles and binder pages show) is decoded and on the device at a time. Every
random choice for item k comes from `numpy.random.default_rng(seeds[k])`, so a seed renders the same picture
again on the same device, whatever `chunk` is. `overrides` fixes any drawn parameter per item
(`{"foil": "surge", "sleeve": "matte", "pitch": 35}`); `level` (0..1) scales how rough the capture is, and
level 0 is a clean capture (no blur, noise or JPEG) for checking geometry. Unless `distance` is fixed, the
camera backs off until the card's whole outline (tilted, turned and bent) is inside the frame and its whole
printed face is in front of the camera and facing it. `ids` renders a subset of the captures with the
neighbours (piles, binder pockets) the whole set would give them.

The crop follows the bent sheet itself (`crop_mode="surface"`): each crop pixel is a point of the printed
face, projected through the camera, so a curled card loses none of its print. `crop_mode="quad"` cuts it at
the four corners with a homography instead (exact only for a flat card).

CLI, from the lab folder (`python -m pbr.render --help`):

    python -m pbr.render cards/*.jpg --out out/pbr --count 16 --device cuda --seed 1

It refuses a folder that already holds a dataset unless given `--overwrite` (delete the files it wrote
there first, matched by exact name; nothing else) or `--resume` (keep its valid rows and render only the
captures it is missing, with the same seeds, ids and neighbours, so the same bytes).
"""
from __future__ import annotations

import argparse
import functools
import json
import math
import os
import re
import tempfile
import time
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path

import cv2
import numpy as np
import torch

from . import geometry as G
from . import lighting as Lt
from . import materials as M
from . import scene as S

POSE_KEYS = ("pitch", "yaw", "roll", "fov", "distance", "shift_x", "shift_y", "curl", "pringle")


def pick_device(name: str | None = None) -> torch.device:
    if name and name != "auto":
        return torch.device(name)
    if torch.cuda.is_available():
        return torch.device("cuda")
    if getattr(torch.backends, "mps", None) and torch.backends.mps.is_available():
        return torch.device("mps")
    return torch.device("cpu")


def _choice(rng, names, probs):
    probs = np.asarray(probs, float)
    return str(rng.choice(names, p=probs / probs.sum()))


def outer_rect(q: dict):
    """The outline that has to stay in frame: the sleeve's (with its offset), or the bare card's."""
    if q["sleeve"] != "bare":
        return q["sleeve_w"], q["sleeve_h"], q["sleeve_dx"], q["sleeve_dy"]
    return G.CARD_W, G.CARD_H, 0.0, 0.0


def outline_px(q: dict, height: int, width: int) -> np.ndarray:
    """[N, 2] the projected outline of the capture's card (or sleeve), in pixels of a height x width frame."""
    pose = _pose1(q)
    return G.project(G.outline(pose, *outer_rect(q)), pose, height, width)[0].numpy()


FIT_GRID = 224   # the printed face is checked at every pixel of a default crop


@functools.lru_cache(maxsize=4)
def _fit_grid(grid: int):
    gx, gy, _ = G.card_grid(grid)
    return gx, gy


def _pose1(q: dict) -> G.Pose:
    return G.Pose.make(**{k: [float(q[k])] for k in POSE_KEYS})


def facing_failures(q: dict, orthographic: bool = False, grid: int = FIT_GRID) -> int:
    """How many points of the capture's printed face (a grid x grid crop's samples) the camera would see
    from behind or not at all (see `geometry.facing_failures`)."""
    gx, gy = _fit_grid(grid)
    return int(G.facing_failures(_pose1(q), gx, gy, orthographic)[0])


def fit_in_frame(q: dict, height: int, width: int, margin: float = 0.02, steps: int = 60) -> None:
    """Fit the capture (in place) so the camera sees all of it: the whole printed face from the front and
    in front of the camera, and the card's projected outline (tilt, roll and bend included) inside the
    frame with `margin` (a fraction of the short side) to spare.

    A bend whose edges would turn away from the camera even seen from infinitely far along its axis is
    damped first (curl and saddle scaled down together, the amounts kept in the meta); then the camera
    backs off until the face is all front-facing at this distance too, and the outline fits."""
    for _ in range(40):
        if facing_failures(q, orthographic=True) == 0:
            break
        q["curl"] = float(q["curl"]) * 0.8
        q["pringle"] = float(q["pringle"]) * 0.8
    else:
        q["curl"] = q["pringle"] = 0.0
    m = margin * min(height, width)
    for _ in range(steps):
        pts = outline_px(q, height, width)
        if (np.isfinite(pts).all() and pts[:, 0].min() >= m and pts[:, 1].min() >= m
                and pts[:, 0].max() <= width - 1 - m and pts[:, 1].max() <= height - 1 - m
                and facing_failures(q) == 0):
            return
        q["distance"] = float(q["distance"]) * 1.06
    raise ValueError(
        f"cannot fit card in frame with front-facing coverage "
        f"(pitch={q['pitch']}, yaw={q['yaw']}, roll={q['roll']})"
    )


def sample_params(rng: np.random.Generator, level: float, size, work_scale: float, have_textures: bool,
                  ov: dict | None = None) -> dict:
    """Every random choice for one capture. `ov` overrides any of them (and, given first, steers the rest)."""
    ov = dict(ov or {})
    fixed = set(ov)
    L = float(level)
    q = {}

    def put(k, v):
        q[k] = ov.pop(k) if k in ov else v

    put("foil", _choice(rng, M.FOILS, [0.5, 0.15, 0.15, 0.07, 0.06, 0.07]))
    put("sleeve", _choice(rng, M.SLEEVES, [0.3, 0.25, 0.45]))
    put("room", _choice(rng, Lt.ROOMS, [0.3, 0.3, 0.15, 0.15, 0.1]))
    bgp = [0.2, 0.18, 0.1, 0.2, 0.1, 0.1, 0.12 if have_textures else 0.0]
    put("background", _choice(rng, S.BACKGROUNDS, bgp))

    # Pose and camera.
    put("fov", rng.uniform(48, 70))
    tilt = rng.uniform(-45, 45) if rng.random() < 0.15 else rng.normal(0, 12)
    put("pitch", float(np.clip(tilt * max(L, 0.0), -60, 60)))
    put("yaw", float(np.clip(rng.normal(0, 9) * max(L, 0.0), -50, 50)))
    put("roll", float(rng.uniform(-180, 180) if rng.random() < 0.15 else rng.normal(0, 8)))
    put("fill", rng.uniform(0.4, 0.88))
    H, W = size
    Hw, Ww = int(round(H * work_scale)), int(round(W * work_scale))
    sleeved = q["sleeve"] != "bare"
    outer_h = G.SLEEVE_H if sleeved else G.CARD_H
    put("distance", G.fit_pose(q["fill"], q["fov"], Hw, Ww, outer_h))
    half_w = q["distance"] * math.tan(math.radians(q["fov"]) / 2)
    half_h = half_w * H / W
    sx = max(half_w - G.SLEEVE_W / 2, 0) * 0.7
    sy = max(half_h - G.SLEEVE_H / 2, 0) * 0.7
    put("shift_x", rng.uniform(-sx, sx))
    put("shift_y", rng.uniform(-sy, sy))
    foil = q["foil"] != "none"
    bend = rng.random() < (0.6 if foil else 0.2)
    put("curl", float(rng.choice([-1, 1]) * rng.uniform(0.0008, 0.0045 if foil else 0.002)) if bend else 0.0)
    put("pringle", float(rng.normal(0, 0.0006)) if rng.random() < 0.1 else 0.0)

    # The sleeve.
    put("sleeve_w", G.SLEEVE_W + rng.uniform(-0.5, 0.8))
    put("sleeve_h", G.SLEEVE_H + rng.uniform(-0.5, 0.8))
    put("sleeve_dx", rng.uniform(-0.6, 0.6))
    put("sleeve_dy", rng.uniform(-1.4, 0.6))          # a card slides to the bottom of its sleeve
    col = [(0.02, 0.02, 0.02), (0.03, 0.06, 0.35), (0.4, 0.03, 0.03), (0.03, 0.25, 0.06), (0.2, 0.03, 0.3),
           (0.8, 0.8, 0.8), tuple(rng.uniform(0.05, 0.6, 3))][int(rng.integers(7))]
    put("sleeve_r", col[0]); put("sleeve_g", col[1]); put("sleeve_b", col[2])
    matte = q["sleeve"] == "matte"
    put("coat_rough", rng.uniform(0.12, 0.3) if matte else rng.uniform(0.0, 0.05))
    put("coat_wave", rng.uniform(0.002, 0.012) if matte else rng.uniform(0.004, 0.03))
    put("coat_gain", rng.uniform(0.8, 1.6))
    put("mesh_period", rng.uniform(0.25, 0.8))
    put("mesh_angle", rng.uniform(0, math.pi / 2))
    put("mesh_mix", rng.uniform(0, 1))
    put("mesh_amp", rng.uniform(0.25, 0.8))
    put("veil", rng.uniform(0.03, 0.16) * (0.4 + 0.6 * L) if matte else rng.uniform(0.0, 0.02))
    put("sparkle", rng.uniform(0.3, 1.5) * L)
    put("clarity", rng.uniform(0.9, 0.99))
    put("sleeve_seed", rng.uniform(0, 90))

    # The card.
    put("paper_rough", rng.uniform(0.2, 0.45))
    put("varnish", rng.uniform(0.3, 1.0))
    put("foil_seed", rng.uniform(0, 90))
    put("foil_rough", {"traditional": rng.uniform(0.03, 0.15), "surge": rng.uniform(0.02, 0.1),
                       "etched": rng.uniform(0.25, 0.5), "galaxy": rng.uniform(0.04, 0.15),
                       "textured": rng.uniform(0.06, 0.2)}.get(q["foil"], 0.1))
    put("foil_metal", {"etched": rng.uniform(0.35, 0.6), "surge": rng.uniform(0.55, 0.9)}.get(q["foil"], rng.uniform(0.35, 0.7)))
    put("foil_flat", rng.uniform(0.2, 0.55) if q["foil"] == "surge" else rng.uniform(0.0, 0.2))
    sign = 1 if rng.random() < 0.85 else -1
    put("foil_angle", math.radians(rng.uniform(30, 62)) * sign if q["foil"] == "surge" else rng.uniform(0, math.pi))
    put("foil_period", rng.uniform(1.5, 4.5) if q["foil"] == "surge" else rng.uniform(0.12, 0.3))
    put("foil_amp", rng.uniform(0.04, 0.12) if q["foil"] == "surge" else rng.uniform(0.01, 0.05))
    put("foil_wave_period", rng.uniform(12, 35) if q["foil"] == "surge" else rng.uniform(3, 12))
    put("foil_wave_amp", q["foil_wave_period"] * rng.uniform(0.01, 0.05))
    put("foil_grain", rng.uniform(0.01, 0.05))
    put("foil_grating", rng.uniform(900, 2200))
    put("foil_chirp", rng.uniform(0.15, 0.45))
    put("foil_spread", rng.uniform(0.15, 0.5) if q["foil"] in ("traditional", "galaxy") else rng.uniform(0.05, 0.2))
    put("foil_diffract", rng.uniform(0.04, 0.12) if q["foil"] == "surge" else rng.uniform(0.02, 0.08))
    put("foil_emboss", rng.uniform(0.3, 1.0))
    put("glitter_cell", rng.uniform(0.05, 0.2) if q["foil"] == "etched" else rng.uniform(0.3, 0.8))
    put("glitter_density", rng.uniform(0.25, 0.6) if q["foil"] == "etched" else rng.uniform(0.02, 0.07))
    put("glitter_spread", rng.uniform(0.15, 0.4))
    put("glitter_gain", rng.uniform(0.3, 1.0) if q["foil"] == "etched" else rng.uniform(1.0, 3.0))

    # The room, the table, the pile, a finger, a flash.
    put("room_seed", int(rng.integers(0, 2 ** 31 - 1)))
    put("occ_radius", math.radians(rng.uniform(8, 20)))
    put("occ_dark", rng.uniform(0.4, 0.9))
    put("pool_scale", rng.uniform(150, 450)); put("pool_ox", rng.uniform(0, 50)); put("pool_seed", rng.uniform(0, 90))
    put("pool_amp", rng.uniform(0.1, 0.45) * L)
    put("bg_seed", rng.uniform(0, 90)); put("bg_angle", rng.uniform(0, math.pi)); put("bg_bright", rng.uniform(0.6, 1.3))
    put("bg_plank", rng.uniform(80, 200)); put("bg_ox", rng.uniform(0, 1)); put("bg_tex_scale", rng.uniform(200, 600))
    box = [rng.uniform(0.02, 0.15), rng.uniform(0.08, 0.3), rng.uniform(0.35, 0.8)]
    put("bg_r", box[0]); put("bg_g", box[1]); put("bg_b", box[2])
    put("pile_count", int(rng.integers(1, 7)) if rng.random() < 0.55 else 0)
    put("pile_over", rng.random() < 0.08)
    put("finger", rng.random() < 0.12 * L)
    put("finger_corner", int(rng.integers(4))); put("finger_depth", rng.uniform(0.04, 0.14))
    put("finger_width", rng.uniform(0.22, 0.34)); put("finger_turn", rng.uniform(-0.6, 0.6))
    skin = [(0.55, 0.36, 0.28), (0.45, 0.28, 0.2), (0.3, 0.18, 0.12), (0.17, 0.1, 0.07)][int(rng.integers(4))]
    put("skin_r", skin[0]); put("skin_g", skin[1]); put("skin_b", skin[2])
    put("flash", rng.uniform(0.5, 2.5) if rng.random() < 0.12 else 0.0)

    # The phone.
    put("vignette", rng.uniform(0.0, 0.35) * L)
    put("defocus", rng.uniform(0, 2.4) * work_scale / 2 * L if rng.random() < 0.6 else 0.0)
    moving = rng.random() < 0.25 * L
    put("motion_len", rng.uniform(2, 14) * work_scale / 2 if moving else 0.0)
    put("motion_angle", rng.uniform(0, 180))
    put("exposure", 0.18 * 2 ** rng.uniform(-0.9 * L, 0.8 * L))
    put("awb", rng.uniform(0.4, 0.95) if L > 0 else 1.0)
    cast = _choice(rng, ["blue", "warm", "none"], [0.4, 0.25, 0.35])
    cr, cb = {"blue": (rng.uniform(0.8, 0.95), rng.uniform(1.03, 1.2)), "warm": (rng.uniform(1.03, 1.18), rng.uniform(0.8, 0.95))}.get(cast, (1.0, 1.0))
    put("cast_r", 1 + (cr - 1) * L); put("cast_b", 1 + (cb - 1) * L)
    put("shot", rng.uniform(1e-4, 4e-3) * L)
    put("read", rng.uniform(0.0, 0.012) * L)
    put("contrast", rng.uniform(0.0, 0.35))
    sharpen = rng.random() < 0.7
    put("sharpen", rng.uniform(0.2, 1.1) * L if sharpen else 0.0)
    put("sharpen_sigma", rng.uniform(1.0, 2.5) * work_scale / 2)
    put("jpeg", int(rng.uniform(55, 95)) if L > 0 else 0)
    put("downscale", _choice(rng, ["area", "linear"], [0.5, 0.5]))
    put("noise_seed", int(rng.integers(0, 2 ** 31 - 1)))
    if not sleeved:
        q["veil"] = 0.0
    q.update(ov)  # anything else the caller set
    if "distance" not in fixed:
        fit_in_frame(q, Hw, Ww)
    return q


STRING_KEYS = {"foil", "sleeve", "room", "background", "downscale"}


def _tensors(params: list, device) -> dict:
    out = {}
    for k in params[0]:
        if k in STRING_KEYS:
            continue
        out[k] = torch.tensor([float(p[k]) for p in params], dtype=torch.float32, device=device)
    out["foil_id"] = torch.tensor([M.FOILS.index(p["foil"]) for p in params], device=device)
    out["sleeve_id"] = torch.tensor([M.SLEEVES.index(p["sleeve"]) for p in params], device=device)
    out["foil_host"] = [p["foil"] for p in params]
    out["sleeve_host"] = [p["sleeve"] for p in params]
    return out


def card_refs(p: dict, g: int, n: int) -> dict:
    """Which of the n cards (global indices) capture g's scene shows besides its own: the cards in its
    pile, the one lying across it and a binder page's pockets. Fixed by the capture's own parameters and
    its index among all n cards, never by how the captures are chunked or which of them are rendered."""
    return {"pile": [(g + k + 1) % n for k in range(int(p["pile_count"]))],
            "over": (g + 2) % n if p["pile_over"] else None,
            "binder": ((g + 1) % n, (g + 2) % n) if p["background"] == "binder" else None}


def _pile(params: list, rngs: list, refs: list, local: dict, device) -> dict:
    """The cards under (and maybe over) each item, in table mm. `refs` are each item's `card_refs` and
    `local` maps a global card index to its row in the chunk's texture bank."""
    B = len(params)
    K = max(1, max(p["pile_count"] for p in params) + 1)
    keys = ["x", "y", "angle", "pad", "down", "sr", "sg", "sb", "on"]
    t = {k: torch.zeros(B, K) for k in keys}
    tex = torch.zeros(B, K, dtype=torch.long)
    for b, (p, rng) in enumerate(zip(params, rngs)):
        box = p["background"] == "deckbox" and rng.random() < 0.7
        for k in range(p["pile_count"]):
            if box:  # sleeves standing behind the card in a box, peeking out above
                t["x"][b, k] = rng.normal(0, 0.6); t["y"][b, k] = -rng.uniform(1, 6) * (k + 1)
                t["angle"][b, k] = rng.normal(0, 0.01); t["pad"][b, k] = 1.5; t["down"][b, k] = 1
            else:
                ang = rng.normal(0, 0.17) if rng.random() < 0.8 else rng.uniform(-0.7, 0.7) + (math.pi / 2 if rng.random() < 0.2 else 0)
                r = rng.uniform(0.2, 0.6)
                th = rng.uniform(0, 2 * math.pi)
                t["x"][b, k] = r * G.CARD_W * math.cos(th); t["y"][b, k] = r * G.CARD_H * math.sin(th)
                t["angle"][b, k] = ang
                sleeved = rng.random() < 0.6
                t["pad"][b, k] = 1.5 if sleeved else 0.0
                t["down"][b, k] = float(rng.random() < 0.08)
            c = rng.uniform(0.02, 0.5, 3) if rng.random() < 0.5 else np.array([p["sleeve_r"], p["sleeve_g"], p["sleeve_b"]])
            t["sr"][b, k], t["sg"][b, k], t["sb"][b, k] = (float(v) for v in c)
            t["on"][b, k] = 1
            tex[b, k] = local[refs[b]["pile"][k]]
        if p["pile_over"]:  # one card across the item's edge
            k = K - 1
            th = rng.uniform(0, 2 * math.pi)
            t["x"][b, k] = 0.85 * G.CARD_W * math.cos(th); t["y"][b, k] = 0.85 * G.CARD_H * math.sin(th)
            t["angle"][b, k] = rng.uniform(-0.5, 0.5); t["pad"][b, k] = 0.0; t["down"][b, k] = 0
            t["sr"][b, k] = t["sg"][b, k] = t["sb"][b, k] = 0.1
            t["on"][b, k] = 1
            tex[b, k] = local[refs[b]["over"]]
    out = {k: v.to(device) for k, v in t.items()}
    out["tex"] = tex.to(device)
    out["over"] = torch.tensor([bool(p["pile_over"]) for p in params], device=device)
    out["over_any"] = any(bool(p["pile_over"]) for p in params)
    out["on_any"] = [bool(t["on"][:, k].any()) for k in range(K)]      # host copies: no device sync
    out["down_any"] = [bool(t["down"][:, k].any()) for k in range(K)]
    out["K"] = K
    return out


def _decode(card) -> np.ndarray:
    """One card image as RGB uint8: an array as given, or a path read from disk now."""
    if isinstance(card, (str, os.PathLike)):
        img = cv2.imread(str(card), cv2.IMREAD_COLOR)
        if img is None:
            raise RuntimeError(f"cannot read {card}")
        return cv2.cvtColor(img, cv2.COLOR_BGR2RGB)
    return np.asarray(card)[..., :3]


TEX_HEIGHT = 680


def _resized(card, height: int = TEX_HEIGHT) -> np.ndarray:
    w = int(round(height * G.CARD_W / G.CARD_H))
    return cv2.resize(_decode(card), (w, height), interpolation=cv2.INTER_AREA)


def prepare_cards(cards, device, height: int = TEX_HEIGHT) -> torch.Tensor:
    """Card images (arrays or paths) to linear-light textures [B, 3, height, height * 63 / 88]."""
    w = int(round(height * G.CARD_W / G.CARD_H))
    if isinstance(cards, torch.Tensor):
        t = torch.nn.functional.interpolate(cards.float().to(device), size=(height, w), mode="bilinear",
                                            align_corners=False, antialias=True)
        return S.srgb_to_linear(t.clamp(0, 1))
    arr = [c if (isinstance(c, np.ndarray) and c.shape[:2] == (height, w)) else _resized(c, height) for c in cards]
    t = torch.as_tensor(np.stack(arr), device=device).permute(0, 3, 1, 2).float() / 255
    return S.srgb_to_linear(t)


class _CardBank:
    """The chunk's textures: only the cards it shows, decoded on the host as they are first needed and
    forgotten once no later chunk shows them, uploaded per chunk."""

    def __init__(self, cards):
        self.cards = cards
        self.cache: dict = {}

    def load(self, ids: list, device) -> torch.Tensor:
        if isinstance(self.cards, torch.Tensor):
            return prepare_cards(self.cards[torch.as_tensor(ids, dtype=torch.long, device=self.cards.device)], device)
        cache = {g: self.cache[g] if g in self.cache else _resized(self.cards[g]) for g in ids}
        self.cache = cache
        return prepare_cards([cache[g] for g in ids], device)


@dataclass
class RenderOut:
    scene: np.ndarray            # [B, H, W, 3] uint8
    card_quad: np.ndarray        # [B, 4, 2] float32, TL, TR, BR, BL
    sleeve_quad: np.ndarray      # [B, 4, 2] float32
    crop: np.ndarray             # [B, c, c, 3] uint8
    meta: list = field(default_factory=list)
    card_alpha: np.ndarray | None = None  # [B, H, W] float32, when asked for
    crop_map: np.ndarray | None = None    # [B, c, c, 2] float32 scene pixel each crop pixel samples (surface mode)


def _flash_fn(tr, p, params):
    if max(float(pp["flash"]) for pp in params) <= 0:
        return None

    def flash(i, n, f0=None, rough=None):
        v = tr.view[i]
        power = M.bcast(p["flash"][i], tr.x[i]) * (300.0 / tr.dist[i].clamp(min=50)) ** 2
        nol = (n * v).sum(-1).clamp(min=0)
        white = torch.tensor([0.95, 1.0, 1.08], device=n.device)
        out = {"diffuse": (power * nol)[..., None] * white}
        if f0 is not None:
            alpha = M.bcast(torch.as_tensor(rough, device=n.device).reshape(-1).expand(len(i)), nol).clamp(min=0.02) * 0.5 + 0.01
            c2 = nol.clamp(min=1e-3) ** 2
            D = torch.exp(-(1 - c2) / (c2 * alpha ** 2)) / (math.pi * alpha ** 2 * c2 * c2)
            out["spec"] = (M.schlick(f0, nol[..., None]) * (D * power * 0.25)[..., None] * white).clamp(max=200)
        return out
    return flash


def _render_chunk(tex, params, rngs, refs, local, device, size, work_scale, env, bg_textures):
    """One chunk. `tex` is the chunk's texture bank, its first rows the chunk's own cards in order."""
    B = len(params)
    H, W = size
    Hw, Ww = int(round(H * work_scale)), int(round(W * work_scale))
    p = _tensors(params, device)
    p["binder_tex"] = torch.tensor([[local[r["binder"][0]], local[r["binder"][1]]] if r["binder"] else [0, 0]
                                    for r in refs], dtype=torch.long, device=device)
    pose = G.Pose(**{k: p[k] for k in POSE_KEYS})
    tr = G.trace(pose, Hw, Ww, half=G.sheet_half(*([float(pp[k]) for pp in params]
                                                    for k in ("sleeve_w", "sleeve_h", "sleeve_dx", "sleeve_dy"))))
    allidx = torch.arange(B, device=device)
    sleeved = p["sleeve_id"] > 0
    sleeved_rows = [b for b, pp in enumerate(params) if pp["sleeve"] != "bare"]

    # Coverage of the card and of the sleeve (the outer outline) on the sheet.
    card_sdf = G.rounded_rect_sdf(tr.x, tr.y, 0.0, 0.0, G.CARD_W, G.CARD_H, G.CARD_RADIUS)
    sw, sh = M.bcast(p["sleeve_w"], tr.x), M.bcast(p["sleeve_h"], tr.x)
    sdx, sdy = M.bcast(p["sleeve_dx"], tr.x), M.bcast(p["sleeve_dy"], tr.x)
    sleeve_sdf = G.rounded_rect_sdf(tr.x, tr.y, sdx, sdy, sw, sh, G.SLEEVE_RADIUS)
    a_card = G.coverage(card_sdf, tr.pix_mm) * tr.hit
    a_outer = torch.where(M.bcast(sleeved, tr.x), G.coverage(sleeve_sdf, tr.pix_mm), a_card) * tr.hit

    # Shared light field and the phone's reflection.
    p["pool"] = S.light_pool(tr.x, tr.y, p, allidx)
    occ = lambda i: (tr.view[i], p["occ_radius"][i], p["occ_dark"][i])  # noqa: E731
    flash = _flash_fn(tr, p, params)

    # Card texture, sampled where the sheet is, and the art's emboss gradient for textured foils only.
    u = (tr.x + G.CARD_W / 2) / G.CARD_W
    v = (tr.y + G.CARD_H / 2) / G.CARD_H
    albedo = {"rgb": S.sample_tex(tex[:B], u, v)}
    ex, ey = torch.zeros_like(tr.x), torch.zeros_like(tr.x)
    textured = [b for b, pp in enumerate(params) if pp["foil"] == "textured"]
    if textured:
        ti = torch.tensor(textured, device=device)
        eg = S.sample_tex(M.emboss_from(tex[ti]), u[ti], v[ti])
        ex[ti], ey[ti] = eg[..., 0], eg[..., 1]
    albedo["emboss"] = (ex, ey)
    rad_card = M.shade_card(tr, env, p, albedo, allidx, occ, flash)
    unit = rad_card
    if sleeved_rows:
        si = torch.tensor(sleeved_rows, device=device)
        scol = torch.stack([p["sleeve_r"], p["sleeve_g"], p["sleeve_b"]], -1)[si][:, None, None, :]
        border = scol * env.irradiance(tr.normal[si], si) * p["pool"][si]
        ac = a_card[si][..., None]
        under = rad_card[si] * ac + border * (1 - ac)
        sub = {k: v for k, v in p.items()}
        sub["sleeve_host"] = [params[b]["sleeve"] for b in sleeved_rows]
        unit = unit.clone()
        unit[si] = M.shade_sleeve(tr, env, sub, under, si, occ, flash)

    # The table under it, the pile, the card's shadow.
    tx, ty = tr.table_x, tr.table_y
    pool_t = S.light_pool(tx, ty, p, allidx)
    up_occ = lambda i: (tr.table_view[i], p["occ_radius"][i], p["occ_dark"][i])  # noqa: E731
    bg = torch.zeros(B, Hw, Ww, 3, device=device)
    for kind in S.BACKGROUNDS:
        sel = [b for b in range(B) if params[b]["background"] == kind]
        if not sel:
            continue
        i = torch.tensor(sel, device=device)
        texture = [bg_textures[b] for b in sel] if kind == "texture" else None
        alb, gloss, rough = S.table_albedo(kind, tx[i], ty[i], p, i, tex, texture)
        bg[i] = S.table_shading(alb, gloss, rough, env, i, tr.table_view[i], pool_t[i], up_occ(i))
    pile = _pile(params, rngs, refs, local, device)
    up = torch.zeros_like(tr.table_view); up[..., 2] = -1
    pile_light = env.irradiance(up, allidx) * pool_t
    over = None
    for k in range(pile["K"]):
        if not pile["on_any"][k]:
            continue
        alb, cov, shadow = S.pile_layer(tx, ty, pile, k, tex, tr.table_pix_mm)
        rad_k = alb * pile_light
        if k == pile["K"] - 1 and pile["over_any"]:  # the last slot is the card across the item
            o = M.bcast(pile["over"].float(), cov)
            over = (rad_k, cov * o, shadow * o)
            cov, shadow = cov * (1 - o), shadow * (1 - o)
        bg = bg * (1 - shadow[..., None])
        bg = bg * (1 - cov[..., None]) + rad_k * cov[..., None]
    # The card's contact shadow, nudged away from the brightest light.
    kd = env.key_dir[:, 0]
    offx = M.bcast(kd[:, 0] / kd[:, 2].abs().clamp(min=0.3) * -1.2, tx)
    offy = M.bcast(kd[:, 1] / kd[:, 2].abs().clamp(min=0.3) * -1.2, tx)
    ow = torch.where(sleeved, p["sleeve_w"], torch.full_like(p["sleeve_w"], G.CARD_W))
    oh = torch.where(sleeved, p["sleeve_h"], torch.full_like(p["sleeve_h"], G.CARD_H))
    ox = torch.where(sleeved, p["sleeve_dx"], torch.zeros_like(p["sleeve_dx"]))
    oy = torch.where(sleeved, p["sleeve_dy"], torch.zeros_like(p["sleeve_dy"]))
    shadow_sdf = G.rounded_rect_sdf(tx - offx, ty - offy, M.bcast(ox, tx), M.bcast(oy, tx), M.bcast(ow, tx), M.bcast(oh, tx), G.CARD_RADIUS)
    bg = bg * (1 - 0.55 * torch.exp(-shadow_sdf.clamp(min=0) / 2.0))[..., None]

    rad = bg * (1 - a_outer[..., None]) + unit * a_outer[..., None]
    if over is not None:
        rad_o, cov_o, sh_o = over
        rad = rad * (1 - sh_o[..., None]) * (1 - cov_o[..., None]) + rad_o * cov_o[..., None]

    card_q = G.quad(pose, Hw, Ww)
    sleeve_q = torch.where(M.bcast(sleeved, card_q), G.quad(pose, Hw, Ww, p["sleeve_w"], p["sleeve_h"], p["sleeve_dx"], p["sleeve_dy"]), card_q)
    if any(pp["finger"] for pp in params):
        irr = (env.irradiance(up[:, :1, :1], allidx)[:, 0, 0] * 1.0)
        rad = S.finger(rad, sleeve_q, params, irr)
    rad = torch.nan_to_num(rad, nan=0.0, posinf=1e3, neginf=0.0)
    img = S.isp(rad, a_card, p, params)
    return img, card_q, sleeve_q, a_card, pose


def surface_crop_map(pose: G.Pose, work_hw, size, crop: int, keep_aspect: bool = False) -> torch.Tensor:
    """[B, crop, crop, 2] the scene pixel (x, y) that each crop pixel shows: points of the printed face
    on the bent sheet, projected at the working scale and taken to the scene's scale. Crop pixels off
    the card (a letterbox) point far outside the scene."""
    Hw, Ww = work_hw
    H, W = size
    gx, gy, on = G.card_grid(crop, keep_aspect, device=pose.pitch.device)
    pts = G.project(G.sheet_points(pose, gx, gy), pose, Hw, Ww)
    scale = torch.tensor([W / Ww, H / Hw], device=pts.device)
    pts = (pts + 0.5) * scale - 0.5
    pts = torch.where(on[None, :, None], pts, torch.full_like(pts, -1e4))
    return pts.reshape(len(pose), crop, crop, 2)


def _finish_chunk(u8, ps, size, cq_f, maps, crop, crop_keep_aspect):
    """The host side of a chunk: JPEG and downscale, then the crop. Runs beside the next chunk's render."""
    scenes, crops = [], []
    for b, pp in enumerate(ps):
        interp = cv2.INTER_AREA if pp["downscale"] == "area" else cv2.INTER_LINEAR
        sc = S.finish(u8[b], size, pp["jpeg"], interp)
        scenes.append(sc)
        if maps is not None:
            crops.append(cv2.remap(sc, maps[b, ..., 0], maps[b, ..., 1], cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT))
        else:
            crops.append(whole_card_crop(sc, cq_f[b], crop, crop_keep_aspect))
    return scenes, crops


def render_batch(cards, seed=0, *, seeds=None, device=None, size=(853, 640), work_scale: float = 2.0,
                 level: float = 1.0, overrides=None, hdri=None, backgrounds_dir=None, crop: int = 224,
                 crop_keep_aspect: bool = False, crop_mode: str = "surface", chunk: int | None = None,
                 return_alpha: bool = False, ids=None) -> RenderOut:
    """Render one capture per card image. See the module's docstring.

    `ids` renders only those captures (indices into `cards`, in that order; `seeds` and a list of
    `overrides` then go one per id). The other cards are still the pile, the card across and the binder
    pockets they would show in the whole run, so rendering a subset (a resumed dataset) gives each capture
    exactly the picture it gets with all of them. Default seeds are `seed * 1_000_003 + id`."""
    if crop_mode not in ("surface", "quad"):
        raise ValueError(f"crop_mode must be 'surface' or 'quad', not {crop_mode!r}")
    dev = pick_device(device) if not isinstance(device, torch.device) else device
    N = len(cards)
    ids = list(range(N)) if ids is None else [int(g) for g in ids]
    if any(not 0 <= g < N for g in ids):
        raise ValueError(f"ids must index the {N} cards")
    B = len(ids)
    seeds = list(seeds) if seeds is not None else [int(seed) * 1_000_003 + g for g in ids]
    if len(seeds) != B:
        raise ValueError(f"{len(seeds)} seeds for {B} captures")
    overrides = overrides if isinstance(overrides, list) else [overrides or {}] * B
    textures = S.list_textures(backgrounds_dir)
    hdris = sorted(Path(hdri).glob("*.hdr")) + sorted(Path(hdri).glob("*.exr")) if hdri and Path(hdri).is_dir() else ([Path(hdri)] if hdri else [])
    rngs = [np.random.default_rng(s) for s in seeds]
    params = [sample_params(rngs[k], level, size, work_scale, bool(textures), overrides[k]) for k in range(B)]
    # Every choice that reaches outside the item (a background image, the cards its pile and binder show)
    # is fixed here, before chunking, so the chunk size never changes a picture.
    for pp, rng in zip(params, rngs):
        pp["bg_texture"] = int(rng.integers(len(textures))) if pp["background"] == "texture" and textures else -1
    refs = [card_refs(pp, g, N) for g, pp in zip(ids, params)]
    H, W = size
    Hw, Ww = int(round(H * work_scale)), int(round(W * work_scale))
    chunk = chunk or (4 if dev.type == "cuda" else 8)
    bank = _CardBank(cards)
    cq, sq, alphas, maps_all, pending, done = [], [], [], [], deque(), []
    with ThreadPoolExecutor(max_workers=2) as pool:
        for c0 in range(0, B, chunk):
            rows = list(range(c0, min(B, c0 + chunk)))
            ps, rs, rf = [params[k] for k in rows], [rngs[k] for k in rows], [refs[k] for k in rows]
            # The chunk's texture bank: its own cards first, then the others its scenes show.
            order = [ids[k] for k in rows]
            for r in rf:
                for g in r["pile"] + [r["over"]] + list(r["binder"] or ()):
                    if g is not None and g not in order:
                        order.append(g)
            local = {g: j for j, g in enumerate(order)}
            tex = bank.load(order, dev)
            room_rngs = [np.random.default_rng(pp["room_seed"]) for pp in ps]
            if hdris:
                eqs, turns, gains = [], [], []
                for pp, rr in zip(ps, room_rngs):
                    path = hdris[int(rr.integers(len(hdris)))]
                    pp["room"] = f"hdri:{path.name}"
                    eqs.append(path); turns.append(rr.uniform(0, 2 * math.pi)); gains.append(1.0)
                env = Lt.hdri_environment(eqs, dev, turns, gains)
            else:
                env = Lt.procedural_environment(room_rngs, dev, kinds=[pp["room"] for pp in ps])
            bgt = {b: S.load_texture(textures[pp["bg_texture"]], dev) for b, pp in enumerate(ps) if pp["bg_texture"] >= 0}
            img, card_q, sleeve_q, a_card, pose = _render_chunk(tex, ps, rs, rf, local, dev, size, work_scale, env, bgt)
            scale = torch.tensor([W / Ww, H / Hw], device=card_q.device)
            maps = surface_crop_map(pose, (Hw, Ww), size, crop, crop_keep_aspect) if crop_mode == "surface" else None
            u8 = (img * 255 + 0.5).clamp(0, 255).to(torch.uint8).cpu().numpy()
            cq_f = ((card_q + 0.5) * scale - 0.5).cpu().numpy().astype(np.float32)
            sq_f = ((sleeve_q + 0.5) * scale - 0.5).cpu().numpy().astype(np.float32)
            maps_np = maps.cpu().numpy().astype(np.float32) if maps is not None else None
            cq.append(cq_f); sq.append(sq_f)
            if maps_np is not None:
                maps_all.append(maps_np)
            if return_alpha:
                alphas.append(torch.nn.functional.interpolate(a_card[:, None], size=(H, W), mode="area")[:, 0].cpu().numpy())
            del env, tex, img
            pending.append(pool.submit(_finish_chunk, u8, ps, size, cq_f, maps_np, crop, crop_keep_aspect))
            while len(pending) > 2:  # bound the frames waiting on the host
                done.append(pending.popleft().result())
        while pending:
            done.append(pending.popleft().result())
    scenes = [s for chunk_scenes, _ in done for s in chunk_scenes]
    crops = [c for _, chunk_crops in done for c in chunk_crops]
    meta = []
    for k, pp in enumerate(params):
        m = {kk: (vv if isinstance(vv, (str, bool, int)) else float(vv)) for kk, vv in pp.items()}
        m["seed"] = int(seeds[k])
        meta.append(m)
    return RenderOut(np.stack(scenes), np.concatenate(cq), np.concatenate(sq), np.stack(crops), meta,
                     np.concatenate(alphas) if return_alpha else None,
                     np.concatenate(maps_all) if maps_all else None)


def whole_card_crop(scene: np.ndarray, quad: np.ndarray, size: int = 224, keep_aspect: bool = False) -> np.ndarray:
    """The card cut out at its corners to size x size (stretched, or letterboxed when keep_aspect): the
    homography of the four corners, exact for a flat card only (`crop_mode="quad"`)."""
    if keep_aspect:
        w = size * G.CARD_W / G.CARD_H
        x0 = (size - w) / 2
        dst = np.float32([[x0, 0], [x0 + w - 1, 0], [x0 + w - 1, size - 1], [x0, size - 1]])
    else:
        dst = np.float32([[0, 0], [size - 1, 0], [size - 1, size - 1], [0, size - 1]])
    Mx = cv2.getPerspectiveTransform(np.float32(quad), dst)
    return cv2.warpPerspective(scene, Mx, (size, size), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT)


# ------------------------------------------------------------------------------------------- the CLI

LABELS = "labels.jsonl"
DATASET_META = "dataset.json"
TMP_PREFIX = ".pbr_tmp_"      # every temp file this tool writes starts with it (and nothing else does)
IMAGE_NAME = re.compile(r"(scene|crop)_\d{6,}\.jpg")
TEMP_NAME = re.compile(re.escape(TMP_PREFIX) + r"[A-Za-z0-9_-]+\.(jpg|jsonl|json)")


def _reject_symlink(path: Path) -> None:
    if path.is_symlink():
        raise SystemExit(f"refusing symlink: {path}")


def _write_text_atomic(path: Path, text: str) -> None:
    _reject_symlink(path)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=TMP_PREFIX, suffix=path.suffix or ".tmp")
    try:
        with os.fdopen(fd, "w") as f:
            f.write(text)
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def _is_temp(name: str) -> bool:
    return TEMP_NAME.fullmatch(name) is not None


def _is_our_spec(path: Path) -> bool:
    if not path.is_file() or path.is_symlink():
        return False
    try:
        data = json.loads(path.read_text())
    except (OSError, json.JSONDecodeError):
        return False
    return isinstance(data, dict) and data.get("generator") == "yama-pbr-render"


def _ours(out: Path) -> list:
    """The files in `out` this tool wrote: the manifest, its `dataset.json`, `scene_NNNNNN.jpg` /
    `crop_NNNNNN.jpg` images and its own temp files, matched by exact name. Anything else is untouched."""
    return [p for p in out.iterdir() if p.is_file() and not p.is_symlink()
            and (p.name == LABELS or (p.name == DATASET_META and _is_our_spec(p))
                 or IMAGE_NAME.fullmatch(p.name) or _is_temp(p.name))]


def read_manifest(out: Path) -> dict:
    """The valid rows of `out/labels.jsonl` by id: whole JSON lines whose two images exist. A torn last
    line, a duplicate id or a row whose images are gone is dropped."""
    rows = {}
    path = out / LABELS
    _reject_symlink(path)
    if not path.is_file():
        return rows
    for line in path.read_text().splitlines():
        try:
            row = json.loads(line)
            k = int(row["id"])
        except (ValueError, KeyError, TypeError):
            continue
        if k in rows or not ((out / f"scene_{k:06d}.jpg").is_file() and (out / f"crop_{k:06d}.jpg").is_file()):
            continue
        rows[k] = row
    return rows


def prepare_output(out: Path, overwrite: bool = False, resume: bool = False, spec: dict | None = None) -> dict:
    """Make `out` ready for a run and return the rows already done (empty unless resuming). A folder that
    already holds anything is refused unless `overwrite` (the old dataset's files are deleted) or `resume`
    (its valid rows are kept after verifying the dataset spec matches, the manifest rewritten with only those)."""
    if overwrite and resume:
        raise SystemExit("--overwrite and --resume don't go together")
    if out.is_symlink():
        raise SystemExit(f"refusing symlink: {out}")
    out.mkdir(parents=True, exist_ok=True)
    _reject_symlink(out / LABELS)
    _reject_symlink(out / DATASET_META)
    if not any(out.iterdir()):
        if spec is not None:
            _write_text_atomic(out / DATASET_META, json.dumps(spec, sort_keys=True) + "\n")
        return {}
    if overwrite:
        if (out / DATASET_META).exists() and not _is_our_spec(out / DATASET_META):
            raise SystemExit(f"refusing --overwrite: {out / DATASET_META} was not written by pbr.render")
        for p in _ours(out):
            p.unlink()
        if spec is not None:
            _write_text_atomic(out / DATASET_META, json.dumps(spec, sort_keys=True) + "\n")
        return {}
    if resume:
        meta_path = out / DATASET_META
        if spec is not None and not meta_path.is_file():
            has_data = (out / LABELS).exists() or any(
                p.is_file() and not p.is_symlink() and IMAGE_NAME.fullmatch(p.name) for p in out.iterdir()
            )
            if has_data:
                raise SystemExit(f"cannot resume {out}: missing {DATASET_META}")
            for p in out.iterdir():
                if p.is_file() and not p.is_symlink() and _is_temp(p.name):
                    p.unlink()
            _write_text_atomic(meta_path, json.dumps(spec, sort_keys=True) + "\n")
            _write_text_atomic(out / LABELS, "")
            return {}
        if spec is not None:
            try:
                existing = json.loads(meta_path.read_text())
            except json.JSONDecodeError as exc:
                raise SystemExit(f"cannot resume {out}: invalid {DATASET_META}") from exc
            if existing != spec:
                raise SystemExit("cannot resume: dataset parameters do not match existing output")
        rows = read_manifest(out)
        if spec is not None and any(k < 0 or k >= int(spec["count"]) for k in rows):
            raise SystemExit("cannot resume: manifest contains capture ids outside count")
        for p in out.iterdir():
            if p.is_file() and not p.is_symlink() and _is_temp(p.name):   # a crashed run's partial files
                p.unlink()
        _write_text_atomic(out / LABELS, "".join(json.dumps(rows[k]) + "\n" for k in sorted(rows)))
        if spec is not None and not meta_path.exists():
            _write_text_atomic(meta_path, json.dumps(spec, sort_keys=True) + "\n")
        return rows
    raise SystemExit(f"{out} is not empty: pass --overwrite to replace what is there or --resume to finish it")


def write_image(path: Path, rgb: np.ndarray) -> None:
    """Write a JPEG atomically: to a temp file of our own (created exclusively, `TMP_PREFIX`), checked,
    then renamed over the final name."""
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=TMP_PREFIX, suffix=".jpg")
    os.close(fd)
    try:
        if not cv2.imwrite(tmp, cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR), [cv2.IMWRITE_JPEG_QUALITY, 95]):
            raise RuntimeError(f"cannot write {path}")
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


class _Cycle:
    """n cards cycling through `paths`, without materialising the list."""

    def __init__(self, paths: list, n: int):
        self.paths, self.n = paths, n

    def __len__(self):
        return self.n

    def __getitem__(self, k):
        if not 0 <= k < self.n:
            raise IndexError(k)
        return self.paths[k % len(self.paths)]


def main(argv=None):
    ap = argparse.ArgumentParser(prog="python -m pbr.render", description=__doc__.split("\n\n")[0])
    ap.add_argument("cards", nargs="+", help="card images (Scryfall 'normal' JPEGs)")
    ap.add_argument("--out", required=True, help="output folder (scene_*.jpg, crop_*.jpg, labels.jsonl)")
    ap.add_argument("--count", type=int, default=0, help="captures in the dataset (default: one per card)")
    ap.add_argument("--batch", type=int, default=8, help="captures per render call; only its cards are decoded")
    ap.add_argument("--seed", type=int, default=0)
    ap.add_argument("--device", default="auto")
    ap.add_argument("--size", default="853x640", help="scene HxW")
    ap.add_argument("--work-scale", type=float, default=2.0)
    ap.add_argument("--level", type=float, default=1.0)
    ap.add_argument("--crop", type=int, default=224)
    ap.add_argument("--crop-mode", choices=("surface", "quad"), default="surface")
    ap.add_argument("--hdri", help="an .hdr/.exr file or a folder of them (default: procedural rooms)")
    ap.add_argument("--backgrounds", help="a folder of background surface images")
    ap.add_argument("--set", action="append", default=[], metavar="KEY=VALUE", help="fix a parameter, e.g. foil=surge")
    ap.add_argument("--overwrite", action="store_true", help="delete the dataset already in --out first")
    ap.add_argument("--resume", action="store_true", help="keep --out's valid rows and render the missing ids")
    a = ap.parse_args(argv)
    H, W = (int(v) for v in a.size.lower().split("x"))
    paths = [Path(c) for c in a.cards]
    missing = [str(p) for p in paths if not p.is_file()]
    if missing:
        raise SystemExit(f"cannot read {missing[0]}")
    n = a.count or len(paths)
    ov = {}
    for kv in a.set:
        k, v = kv.split("=", 1)
        try:
            ov[k] = json.loads(v)
        except json.JSONDecodeError:
            ov[k] = v
    out = Path(a.out)
    dev = pick_device(a.device)
    spec = {
        "generator": "yama-pbr-render",
        "version": 1,
        "count": n,
        "cards": [os.path.realpath(p) for p in paths],
        "seed": a.seed,
        "device": dev.type,
        "size": [H, W],
        "work_scale": a.work_scale,
        "level": a.level,
        "crop": a.crop,
        "crop_mode": a.crop_mode,
        "hdri": os.path.realpath(a.hdri) if a.hdri else None,
        "backgrounds": os.path.realpath(a.backgrounds) if a.backgrounds else None,
        "overrides": ov,
    }
    have = prepare_output(out, overwrite=a.overwrite, resume=a.resume, spec=spec)
    todo = [k for k in range(n) if k not in have]
    cards = _Cycle(paths, n)   # capture k shows paths[k % len(paths)]; decoded inside, a chunk at a time
    t0 = time.time()
    _reject_symlink(out / LABELS)
    with open(out / LABELS, "a") as lab:
        for s in range(0, len(todo), a.batch):
            idx = todo[s:s + a.batch]
            # The whole dataset's cards with the ids to render: a capture's pile and binder show the same
            # neighbours whichever batch (or resumed run) renders it.
            r = render_batch(cards, ids=idx, seeds=[a.seed * 1_000_003 + k for k in idx], device=dev,
                             size=(H, W), work_scale=a.work_scale, level=a.level, overrides=ov, hdri=a.hdri,
                             backgrounds_dir=a.backgrounds, crop=a.crop, crop_mode=a.crop_mode)
            for j, k in enumerate(idx):
                write_image(out / f"scene_{k:06d}.jpg", r.scene[j])
                write_image(out / f"crop_{k:06d}.jpg", r.crop[j])
                lab.write(json.dumps({"id": k, "card": str(paths[k % len(paths)]), "card_quad": r.card_quad[j].tolist(),
                                      "sleeve_quad": r.sleeve_quad[j].tolist(), "meta": r.meta[j]}) + "\n")
                lab.flush()
    dt = max(time.time() - t0, 1e-9)
    print(f"{len(todo)} captures ({len(have)} already there) in {dt:.1f} s ({len(todo) / dt:.2f}/s) on {dev} -> {out}")


if __name__ == "__main__":
    main()
