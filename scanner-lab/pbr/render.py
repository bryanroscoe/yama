"""Physically based phone captures of cards, batched in PyTorch (CUDA, MPS or CPU).

    from pbr.render import render_batch
    out = render_batch(cards, seed=7, device="cuda", size=(853, 640))
    out.scene        # [B, H, W, 3] uint8, the phone frame after JPEG and the browser's downscale
    out.card_quad    # [B, 4, 2] float32, the card's true corners, TL, TR, BR, BL, in scene pixels
    out.sleeve_quad  # [B, 4, 2] the sleeve's outer corners (the card's for a bare card)
    out.crop         # [B, 224, 224, 3] uint8, the whole card cut from the scene at its true corners
    out.meta         # one dict per item: every parameter drawn, for filtering or stratifying

`cards` are RGB uint8 arrays (Scryfall `normal` images: any size, the card's full face) or a float tensor
[B, 3, h, w] in [0, 1] sRGB. Every random choice for item k comes from `numpy.random.default_rng(seeds[k])`,
so a seed renders the same picture again on the same device. `overrides` fixes any drawn parameter per item
(`{"foil": "surge", "sleeve": "matte", "pitch": 35}`); `level` (0..1) scales how rough the capture is, and
level 0 is a clean capture (no blur, noise or JPEG) for checking geometry.

CLI, from the lab folder (`python -m pbr.render --help`):

    python -m pbr.render cards/*.jpg --out out/pbr --count 16 --device cuda --seed 1
"""
from __future__ import annotations

import argparse
import json
import math
import time
from dataclasses import dataclass, field
from pathlib import Path

import cv2
import numpy as np
import torch

from . import geometry as G
from . import lighting as Lt
from . import materials as M
from . import scene as S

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


def sample_params(rng: np.random.Generator, level: float, size, work_scale: float, have_textures: bool,
                  ov: dict | None = None) -> dict:
    """Every random choice for one capture. `ov` overrides any of them (and, given first, steers the rest)."""
    ov = dict(ov or {})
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
    return out


def _pile(params: list, rngs: list, B: int, n_tex: int, device) -> dict:
    """The cards under (and maybe over) each item, in table mm."""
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
            tex[b, k] = (b + k + 1) % n_tex
        if p["pile_over"]:  # one card across the item's edge
            k = K - 1
            th = rng.uniform(0, 2 * math.pi)
            t["x"][b, k] = 0.85 * G.CARD_W * math.cos(th); t["y"][b, k] = 0.85 * G.CARD_H * math.sin(th)
            t["angle"][b, k] = rng.uniform(-0.5, 0.5); t["pad"][b, k] = 0.0; t["down"][b, k] = 0
            t["sr"][b, k] = t["sg"][b, k] = t["sb"][b, k] = 0.1
            t["on"][b, k] = 1
            tex[b, k] = (b + 2) % n_tex
    out = {k: v.to(device) for k, v in t.items()}
    out["tex"] = tex.to(device)
    out["over"] = torch.tensor([bool(p["pile_over"]) for p in params], device=device)
    out["K"] = K
    return out


def prepare_cards(cards, device, height: int = 680) -> torch.Tensor:
    """Card images to linear-light textures [B, 3, height, height * 63 / 88]."""
    w = int(round(height * G.CARD_W / G.CARD_H))
    if isinstance(cards, torch.Tensor):
        t = torch.nn.functional.interpolate(cards.float().to(device), size=(height, w), mode="bilinear",
                                            align_corners=False, antialias=True)
        return S.srgb_to_linear(t.clamp(0, 1))
    arr = [cv2.resize(np.asarray(c)[..., :3], (w, height), interpolation=cv2.INTER_AREA) for c in cards]
    t = torch.as_tensor(np.stack(arr), device=device).permute(0, 3, 1, 2).float() / 255
    return S.srgb_to_linear(t)


@dataclass
class RenderOut:
    scene: np.ndarray            # [B, H, W, 3] uint8
    card_quad: np.ndarray        # [B, 4, 2] float32, TL, TR, BR, BL
    sleeve_quad: np.ndarray      # [B, 4, 2] float32
    crop: np.ndarray             # [B, c, c, 3] uint8
    meta: list = field(default_factory=list)
    card_alpha: np.ndarray | None = None  # [B, H, W] float32, when asked for


def _flash_fn(tr, p):
    if float(p["flash"].max()) <= 0:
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


def _render_chunk(tex, emboss, params, rngs, device, size, work_scale, env, bg_textures):
    B = len(params)
    H, W = size
    Hw, Ww = int(round(H * work_scale)), int(round(W * work_scale))
    p = _tensors(params, device)
    pose = G.Pose(pitch=p["pitch"], yaw=p["yaw"], roll=p["roll"], fov=p["fov"], distance=p["distance"],
                  shift_x=p["shift_x"], shift_y=p["shift_y"], curl=p["curl"], pringle=p["pringle"])
    tr = G.trace(pose, Hw, Ww)
    allidx = torch.arange(B, device=device)
    sleeved = p["sleeve_id"] > 0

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
    flash = _flash_fn(tr, p)

    # Card texture (and the art's emboss gradient for textured foils), sampled where the sheet is.
    u = (tr.x + G.CARD_W / 2) / G.CARD_W
    v = (tr.y + G.CARD_H / 2) / G.CARD_H
    albedo = {"rgb": S.sample_tex(tex[:B], u, v)}           # tex also holds the rest of the batch, for piles
    eg = S.sample_tex(torch.cat([emboss[:B], emboss[:B, :1]], 1), u, v)
    albedo["emboss"] = (eg[..., 0], eg[..., 1])
    rad_card = M.shade_card(tr, env, p, albedo, allidx, occ, flash)
    unit = rad_card
    if bool(sleeved.any()):
        si = sleeved.nonzero(as_tuple=True)[0]
        scol = torch.stack([p["sleeve_r"], p["sleeve_g"], p["sleeve_b"]], -1)[si][:, None, None, :]
        border = scol * env.irradiance(tr.normal[si], si) * p["pool"][si]
        ac = a_card[si][..., None]
        under = rad_card[si] * ac + border * (1 - ac)
        sub = {k: v for k, v in p.items()}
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
        texture = None
        if kind == "texture":
            texture = [bg_textures[b] for b in sel]
            hmax = max(t.shape[-2] for t in texture); wmax = max(t.shape[-1] for t in texture)
            texture = torch.cat([torch.nn.functional.interpolate(t, size=(hmax, wmax), mode="bilinear", align_corners=False) for t in texture])
        alb, gloss, rough = S.table_albedo(kind, tx[i], ty[i], p, i, tex, texture)
        bg[i] = S.table_shading(alb, gloss, rough, env, i, tr.table_view[i], pool_t[i], up_occ(i))
    pile = _pile(params, rngs, B, tex.shape[0], device)
    up = torch.zeros_like(tr.table_view); up[..., 2] = -1
    pile_light = env.irradiance(up, allidx) * pool_t
    over = None
    for k in range(pile["K"]):
        if not bool(pile["on"][:, k].any()):
            continue
        alb, cov, shadow = S.pile_layer(tx, ty, pile, k, tex, tr.table_pix_mm)
        rad_k = alb * pile_light
        if k == pile["K"] - 1 and bool(pile["over"].any()):  # the last slot is the card across the item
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
        rad = S.finger(rad, sleeve_q, p, allidx, irr)
    rad = torch.nan_to_num(rad, nan=0.0, posinf=1e3, neginf=0.0)
    img = S.isp(rad, a_card, p, [pp["noise_seed"] for pp in params])
    return img, card_q, sleeve_q, a_card


def render_batch(cards, seed=0, *, seeds=None, device=None, size=(853, 640), work_scale: float = 2.0,
                 level: float = 1.0, overrides=None, hdri=None, backgrounds_dir=None, crop: int = 224,
                 crop_keep_aspect: bool = False, chunk: int | None = None, return_alpha: bool = False) -> RenderOut:
    """Render one capture per card image. See the module's docstring."""
    dev = pick_device(device) if not isinstance(device, torch.device) else device
    B = len(cards)
    seeds = list(seeds) if seeds is not None else [int(seed) * 1_000_003 + k for k in range(B)]
    overrides = overrides if isinstance(overrides, list) else [overrides or {}] * B
    textures = S.list_textures(backgrounds_dir)
    hdris = sorted(Path(hdri).glob("*.hdr")) + sorted(Path(hdri).glob("*.exr")) if hdri and Path(hdri).is_dir() else ([Path(hdri)] if hdri else [])
    rngs = [np.random.default_rng(s) for s in seeds]
    params = [sample_params(rngs[k], level, size, work_scale, bool(textures), overrides[k]) for k in range(B)]
    tex_all = prepare_cards(cards, dev)
    emboss_all = M.emboss_from(tex_all)
    H, W = size
    chunk = chunk or (4 if dev.type == "cuda" else 8)
    scenes, cq, sq, crops, alphas = [], [], [], [], []
    for c0 in range(0, B, chunk):
        sl = slice(c0, min(B, c0 + chunk))
        ps, rs = params[sl], rngs[sl]
        room_rngs = [np.random.default_rng(pp["room_seed"]) for pp in ps]
        if hdris:
            eqs, turns, gains = [], [], []
            for pp, rr in zip(ps, room_rngs):
                path = hdris[int(rr.integers(len(hdris)))]
                pp["room"] = f"hdri:{path.name}"
                eqs.append(Lt.read_hdri(path)); turns.append(rr.uniform(0, 2 * math.pi)); gains.append(1.0)
            env = Lt.hdri_environment(eqs, dev, turns, gains)
        else:
            env = Lt.procedural_environment(room_rngs, dev, kinds=[pp["room"] for pp in ps])
        bgt = {}
        for b, pp in enumerate(ps):
            if pp["background"] == "texture":
                bgt[b] = S.load_texture(textures[int(rs[b].integers(len(textures)))], dev)
        # Pile and binder textures come from the whole batch, so a chunk still shows other cards.
        order = [(c0 + b) for b in range(len(ps))] + [k for k in range(B) if not (c0 <= k < sl.stop)]
        tex = tex_all[order]
        emb = emboss_all[order]
        img, card_q, sleeve_q, a_card = _render_chunk(tex, emb, ps, rs, dev, size, work_scale, env, bgt)
        u8 = (img * 255 + 0.5).clamp(0, 255).to(torch.uint8).cpu().numpy()
        scale = torch.tensor([W / round(W * work_scale), H / round(H * work_scale)], device=card_q.device)
        cq_f = ((card_q + 0.5) * scale - 0.5).cpu().numpy().astype(np.float32)
        sq_f = ((sleeve_q + 0.5) * scale - 0.5).cpu().numpy().astype(np.float32)
        for b, pp in enumerate(ps):
            interp = cv2.INTER_AREA if pp["downscale"] == "area" else cv2.INTER_LINEAR
            sc = S.finish(u8[b], size, pp["jpeg"], interp)
            scenes.append(sc)
            crops.append(whole_card_crop(sc, cq_f[b], crop, crop_keep_aspect))
        cq.append(cq_f); sq.append(sq_f)
        if return_alpha:
            alphas.append(torch.nn.functional.interpolate(a_card[:, None], size=(H, W), mode="area")[:, 0].cpu().numpy())
        del env
    meta = []
    for k, pp in enumerate(params):
        m = {kk: (vv if isinstance(vv, (str, bool, int)) else float(vv)) for kk, vv in pp.items()}
        m["seed"] = int(seeds[k])
        meta.append(m)
    return RenderOut(np.stack(scenes), np.concatenate(cq), np.concatenate(sq), np.stack(crops), meta,
                     np.concatenate(alphas) if return_alpha else None)


def whole_card_crop(scene: np.ndarray, quad: np.ndarray, size: int = 224, keep_aspect: bool = False) -> np.ndarray:
    """The card cut out at its corners to size x size (stretched, or letterboxed when keep_aspect)."""
    if keep_aspect:
        w = size * G.CARD_W / G.CARD_H
        x0 = (size - w) / 2
        dst = np.float32([[x0, 0], [x0 + w - 1, 0], [x0 + w - 1, size - 1], [x0, size - 1]])
    else:
        dst = np.float32([[0, 0], [size - 1, 0], [size - 1, size - 1], [0, size - 1]])
    Mx = cv2.getPerspectiveTransform(np.float32(quad), dst)
    return cv2.warpPerspective(scene, Mx, (size, size), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT)


def _load_cards(paths):
    out = []
    for pth in paths:
        img = cv2.imread(str(pth), cv2.IMREAD_COLOR)
        if img is None:
            raise SystemExit(f"cannot read {pth}")
        out.append(cv2.cvtColor(img, cv2.COLOR_BGR2RGB))
    return out


def main(argv=None):
    ap = argparse.ArgumentParser(prog="python -m pbr.render", description=__doc__.split("\n\n")[0])
    ap.add_argument("cards", nargs="+", help="card images (Scryfall 'normal' JPEGs)")
    ap.add_argument("--out", required=True, help="output folder (scene_*.jpg, crop_*.jpg, labels.jsonl)")
    ap.add_argument("--count", type=int, default=0, help="captures to render (default: one per card)")
    ap.add_argument("--batch", type=int, default=8)
    ap.add_argument("--seed", type=int, default=0)
    ap.add_argument("--device", default="auto")
    ap.add_argument("--size", default="853x640", help="scene HxW")
    ap.add_argument("--work-scale", type=float, default=2.0)
    ap.add_argument("--level", type=float, default=1.0)
    ap.add_argument("--crop", type=int, default=224)
    ap.add_argument("--hdri", help="an .hdr/.exr file or a folder of them (default: procedural rooms)")
    ap.add_argument("--backgrounds", help="a folder of background surface images")
    ap.add_argument("--set", action="append", default=[], metavar="KEY=VALUE", help="fix a parameter, e.g. foil=surge")
    a = ap.parse_args(argv)
    H, W = (int(v) for v in a.size.lower().split("x"))
    cards = _load_cards(a.cards)
    n = a.count or len(cards)
    ov = {}
    for kv in a.set:
        k, v = kv.split("=", 1)
        try:
            ov[k] = json.loads(v)
        except json.JSONDecodeError:
            ov[k] = v
    out = Path(a.out); out.mkdir(parents=True, exist_ok=True)
    dev = pick_device(a.device)
    t0 = time.time()
    with open(out / "labels.jsonl", "a") as lab:
        for s in range(0, n, a.batch):
            idx = list(range(s, min(n, s + a.batch)))
            batch = [cards[k % len(cards)] for k in idx]
            r = render_batch(batch, seeds=[a.seed * 1_000_003 + k for k in idx], device=dev, size=(H, W),
                             work_scale=a.work_scale, level=a.level, overrides=ov, hdri=a.hdri,
                             backgrounds_dir=a.backgrounds, crop=a.crop)
            for j, k in enumerate(idx):
                cv2.imwrite(str(out / f"scene_{k:06d}.jpg"), cv2.cvtColor(r.scene[j], cv2.COLOR_RGB2BGR), [cv2.IMWRITE_JPEG_QUALITY, 95])
                cv2.imwrite(str(out / f"crop_{k:06d}.jpg"), cv2.cvtColor(r.crop[j], cv2.COLOR_RGB2BGR), [cv2.IMWRITE_JPEG_QUALITY, 95])
                lab.write(json.dumps({"id": k, "card": str(a.cards[k % len(cards)]), "card_quad": r.card_quad[j].tolist(),
                                      "sleeve_quad": r.sleeve_quad[j].tolist(), "meta": r.meta[j]}) + "\n")
    dt = time.time() - t0
    print(f"{n} captures in {dt:.1f} s ({n / dt:.2f}/s) on {dev} -> {out}")


if __name__ == "__main__":
    main()
