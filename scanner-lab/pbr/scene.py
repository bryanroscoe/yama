"""Around the card, and the phone that photographs it.

**The table** is a plane just under the card, traced through the same camera, so a wood grain or a playmat
keeps its perspective. Kinds (`BACKGROUNDS`): a printed `playmat` (art-like colour fields over a fabric
weave), a varnished `wood` table (grain, planks, pores), polished dark `granite` (multi-scale speckle), a
blue `deckbox` (glossy plastic, its wall, sleeves peeking out above the card), a `binder` page (a grid of
glossy pockets holding other cards), plain `paper`, and `texture`: a random image from a directory of real
surfaces, laid on the table at a random scale and turn. Every table is lit by the same room as the card
(diffuse and its own gloss), darkened by the card's contact shadow.

**Piles**: other cards (other images of the batch) lying under the card, offset and turned, sleeved or
face down, each with its own shadow; sometimes one lies across the card. **Fingers**: sometimes a finger
covers a corner, with its nail and shadow.

**The phone** (`isp`): lens vignetting, defocus, motion blur, auto-exposure on the card and the frame,
auto white balance that only partly corrects the room's colour, shot and read noise in linear light, the
tone curve, sharpening (an unsharp mask), then JPEG and the browser's downscale to the target size.
"""
from __future__ import annotations

import functools
import math
from pathlib import Path

import cv2
import numpy as np
import torch
import torch.nn.functional as F

from .geometry import CARD_H, CARD_RADIUS, CARD_W, coverage, rounded_rect_sdf
from .materials import PAPER_F0, bcast, fbm, hash2, lowres, reflect, schlick, value_noise

BACKGROUNDS = ("playmat", "wood", "granite", "deckbox", "binder", "paper", "texture")
IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".bmp"}


def srgb_to_linear(x):
    return torch.where(x <= 0.04045, x / 12.92, ((x + 0.055) / 1.055) ** 2.4)


def linear_to_srgb(x):
    x = x.clamp(0, 1)
    return torch.where(x <= 0.0031308, x * 12.92, 1.055 * x.clamp(min=1e-8) ** (1 / 2.4) - 0.055)


def list_textures(directory) -> list:
    if not directory:
        return []
    return sorted(p for p in Path(directory).rglob("*") if p.suffix.lower() in IMAGE_EXTS)


@functools.lru_cache(maxsize=32)
def _read_texture(path: str, max_side: int) -> np.ndarray:
    """A background image decoded and shrunk once (RGB uint8, read-only), then reused from memory."""
    img = cv2.imread(path, cv2.IMREAD_COLOR)
    if img is None:
        raise RuntimeError(f"cannot read background {path}")
    s = max_side / max(img.shape[:2])
    if s < 1:
        img = cv2.resize(img, None, fx=s, fy=s, interpolation=cv2.INTER_AREA)
    img = np.ascontiguousarray(cv2.cvtColor(img, cv2.COLOR_BGR2RGB))
    img.flags.writeable = False
    return img


def load_texture(path, device, max_side=1024) -> torch.Tensor:
    t = torch.from_numpy(_read_texture(str(path), int(max_side)).copy()).to(device).float().permute(2, 0, 1)[None] / 255
    return srgb_to_linear(t)


def sample_tex(tex: torch.Tensor, u, v, wrap=False) -> torch.Tensor:
    """Sample [n, 3, h, w] textures at per-pixel (u, v) in [0, 1] ([n, H, W]) to [n, H, W, 3]."""
    if wrap:
        u, v = torch.remainder(u, 1.0), torch.remainder(v, 1.0)
    grid = torch.stack([u * 2 - 1, v * 2 - 1], -1)
    return F.grid_sample(tex, grid, mode="bilinear", padding_mode="border", align_corners=False).permute(0, 2, 3, 1)


def light_pool(x, y, p, i):
    """A slow brightness field over the table (a lamp's pool, falloff), shared by everything on it."""
    sc = bcast(p["pool_scale"][i], x)
    f = lowres(lambda xx, yy: fbm(xx / sc + bcast(p["pool_ox"][i], x), yy / sc, bcast(p["pool_seed"][i], x), 2), x, y, 16)
    return ((1 - bcast(p["pool_amp"][i], x)) + bcast(p["pool_amp"][i], x) * 2 * f)[..., None]


def _palette(seed, k):
    """k colours of a printed playmat from a seed tensor [n, 1, 1]."""
    cols = []
    for j in range(k):
        h = torch.stack([hash2(seed * 0 + j, seed * 0 + c, seed) for c in range(3)], -1)
        cols.append(0.02 + 0.5 * h ** 1.6)
    return cols


def table_albedo(kind, x, y, p, i, cards, texture=None):
    """Albedo [n, H, W, 3], gloss weight and roughness [n] of a table of one kind at table (x, y) mm.
    `cards` is the chunk's texture bank; a binder's pockets show rows `p["binder_tex"][i]` of it. `texture`
    is one [1, 3, h, w] image per item for the `texture` kind, each sampled at its own size."""
    seed = bcast(p["bg_seed"][i], x)
    a = bcast(p["bg_angle"][i], x)
    ca, sa = torch.cos(a), torch.sin(a)
    u, v = x * ca + y * sa, -x * sa + y * ca
    n = x.shape[0]
    dev = x.device
    if kind == "playmat":
        cols = _palette(seed, 3)
        f1 = lowres(lambda uu, vv: fbm(uu / 70, vv / 70, seed, 4), u, v, 4)[..., None]
        f2 = lowres(lambda uu, vv: fbm(uu / 35 + 3, vv / 35, seed + 5, 3), u, v, 2)[..., None]
        alb = cols[0] * (1 - f1) + cols[1] * f1
        shape = ((f2 - 0.55) * 8).clamp(0, 1)
        alb = alb * (1 - shape) + cols[2] * shape
        weave = 0.04 * (torch.sin(2 * math.pi * u / 0.35) * torch.sin(2 * math.pi * v / 0.35))[..., None]
        alb = alb * (1 + weave) * bcast(p["bg_bright"][i], x)[..., None]
        gloss, rough = 0.25, 0.55
    elif kind == "wood":
        warp = 6 * lowres(lambda uu, vv: fbm(uu / 120, vv / 12, seed, 3), u, v, 2)
        plank = torch.floor(v / bcast(p["bg_plank"][i], x))
        rings = 0.5 + 0.5 * torch.sin(2 * math.pi * (v / 3.5 + warp + hash2(plank, plank, seed) * 7))
        pores = fbm(u / 6, v / 0.25, seed + 9, 2)
        t = (0.65 * rings + 0.35 * pores)[..., None]
        light = torch.stack([torch.full_like(x, 0.50), torch.full_like(x, 0.30), torch.full_like(x, 0.14)], -1)
        dark = light * 0.45
        tone = (0.7 + 0.6 * hash2(plank, plank + 3, seed))[..., None] * bcast(p["bg_bright"][i], x)[..., None]
        alb = (dark * (1 - t) + light * t) * tone
        seam = torch.remainder(v, bcast(p["bg_plank"][i], x))
        alb = alb * (1 - 0.7 * (seam < 0.6).float())[..., None]
        gloss, rough = 0.7, 0.2
    elif kind == "granite":
        base = 0.03 + 0.05 * lowres(lambda uu, vv: fbm(uu / 20, vv / 20, seed, 3), u, v, 4)
        s1 = (value_noise(u / 0.9, v / 0.9, seed + 1) > 0.78).float() * 0.5
        s2 = (value_noise(u / 2.7, v / 2.7, seed + 2) > 0.82).float() * 0.25
        s3 = (value_noise(u / 0.4, v / 0.4, seed + 3) > 0.85).float() * 0.3
        g = (base + s1 * 0.6 + s2 + s3)[..., None]
        tint = torch.stack([torch.ones_like(x), 0.95 * torch.ones_like(x), 0.92 * torch.ones_like(x)], -1)
        alb = g * tint * bcast(p["bg_bright"][i], x)[..., None]
        gloss, rough = 1.0, 0.06
    elif kind == "deckbox":
        col = torch.stack([bcast(p["bg_r"][i], x), bcast(p["bg_g"][i], x), bcast(p["bg_b"][i], x)], -1)
        alb = col * (0.85 + 0.3 * lowres(lambda uu, vv: fbm(uu / 40, vv / 40, seed, 2), u, v))[..., None]
        wall = (y < -CARD_H / 2 - bcast(p["bg_plank"][i], x) * 0.05).float()[..., None]  # the box's wall
        alb = alb * (1 + 0.35 * wall)
        gloss, rough = 0.8, 0.18
    elif kind == "binder":
        pw, ph, gap = 66.0, 91.0, 4.0
        gx = torch.floor((x + pw / 2 + gap / 2) / (pw + gap))
        gy = torch.floor((y + ph / 2 + gap / 2) / (ph + gap))
        lx = x - gx * (pw + gap)
        ly = y - gy * (ph + gap)
        pocket = (rounded_rect_sdf(lx, ly, 0.0, 0.0, CARD_W, CARD_H, CARD_RADIUS) < 0).float()[..., None]
        page = torch.stack([torch.full_like(x, 0.06), torch.full_like(x, 0.06), torch.full_like(x, 0.07)], -1)
        cu, cv = (lx + CARD_W / 2) / CARD_W, (ly + CARD_H / 2) / CARD_H
        if "binder_tex" in p:
            refs = p["binder_tex"][i]
            idx, idx2 = refs[:, 0], refs[:, 1]
        else:
            idx = (torch.arange(n, device=dev) + 1) % cards.shape[0]
            idx2 = (idx + 1) % cards.shape[0]
        c1 = sample_tex(cards[idx], cu, cv)
        c2 = sample_tex(cards[idx2].flip(-1), cu, cv)
        alt = (torch.remainder(gx + gy, 2) > 0.5).float()[..., None]
        alb = page * (1 - pocket) + pocket * (c1 * (1 - alt) + c2 * alt)
        gloss, rough = 1.0, 0.05
    elif kind == "texture" and texture is not None:
        sc = bcast(p["bg_tex_scale"][i], x)
        ox = bcast(p["bg_ox"][i], x)
        alb = torch.cat([sample_tex(texture[k], u[k:k + 1] / sc[k:k + 1] + ox[k:k + 1],
                                    v[k:k + 1] / sc[k:k + 1] * texture_aspect(texture[k]), wrap=True)
                         for k in range(n)]) * bcast(p["bg_bright"][i], x)[..., None]
        gloss, rough = 0.3, 0.45
    else:  # paper, a desk
        alb = (0.55 + 0.25 * lowres(lambda uu, vv: fbm(uu / 50, vv / 50, seed, 2), u, v))[..., None] * torch.ones(3, device=dev) * bcast(p["bg_bright"][i], x)[..., None]
        gloss, rough = 0.15, 0.7
    return alb.clamp(0, 1), gloss, rough


def texture_aspect(t):
    return t.shape[-1] / t.shape[-2]


def card_back(u, v, seed):
    """A plain, generic card back (no real game's art): a dark field with a lighter border and oval."""
    du, dv = (u - 0.5) * 2, (v - 0.5) * 2
    oval = ((du / 0.8) ** 2 + (dv / 0.85) ** 2 < 1).float()
    border = ((du.abs() > 0.9) | (dv.abs() > 0.93)).float()
    base = torch.stack([0.10 + 0.05 * oval, 0.06 + 0.03 * oval, 0.03 + 0.02 * oval], -1)
    return base * (1 - border[..., None]) + 0.02 * border[..., None]


def pile_layer(x, y, pile, k, cards, view_pix):
    """One pile card k at table (x, y): its albedo [n, H, W, 3], coverage [n, H, W] and contact shadow."""
    cx, cy, ang = bcast(pile["x"][:, k], x), bcast(pile["y"][:, k], x), bcast(pile["angle"][:, k], x)
    c, s = torch.cos(ang), torch.sin(ang)
    lx = (x - cx) * c + (y - cy) * s
    ly = -(x - cx) * s + (y - cy) * c
    pad = bcast(pile["pad"][:, k], x)
    sdf_out = rounded_rect_sdf(lx, ly, 0.0, 0.0, CARD_W + 2 * pad, CARD_H + 2 * pad, CARD_RADIUS - 1.4 * (pad > 0).float())
    sdf_card = rounded_rect_sdf(lx, ly, 0.0, 0.0, torch.full_like(lx, CARD_W), torch.full_like(lx, CARD_H), CARD_RADIUS)
    u, v = (lx + CARD_W / 2) / CARD_W, (ly + CARD_H / 2) / CARD_H
    alb = sample_tex(cards[pile["tex"][:, k]], u, v)
    if pile["down_any"][k]:
        down = bcast(pile["down"][:, k], x)[..., None]
        alb = alb * (1 - down) + card_back(u, v, 0) * down
    sleeve = torch.stack([bcast(pile["sr"][:, k], x), bcast(pile["sg"][:, k], x), bcast(pile["sb"][:, k], x)], -1)
    inner = coverage(sdf_card, view_pix)[..., None]
    alb = alb * inner + sleeve * (1 - inner)
    cov = coverage(sdf_out, view_pix) * bcast(pile["on"][:, k], x)
    shadow = 0.45 * torch.exp(-sdf_out.clamp(min=0) / 1.5) * (sdf_out > -0.2).float() * bcast(pile["on"][:, k], x)
    return alb, cov, shadow


def finger(rad, quad, host, irr):
    """A finger over one corner of `quad` ([n, 4, 2] work pixels), drawn into rad [n, H, W, 3] in place.
    `host` is each item's parameters as plain numbers (no device round trip per item)."""
    n, H, W, _ = rad.shape
    dev = rad.device
    ys, xs = torch.meshgrid(torch.arange(H, device=dev, dtype=torch.float32), torch.arange(W, device=dev, dtype=torch.float32), indexing="ij")
    for k in range(n):
        hp = host[k]
        if not hp["finger"]:
            continue
        q = quad[k]
        centre = q.mean(0)
        c = q[int(hp["finger_corner"])]
        size = (q[1] - q[0]).norm()
        d = c - centre
        d = d / d.norm()
        tip = c - d * size * float(hp["finger_depth"])
        ang = float(hp["finger_turn"])
        rot = torch.tensor([[math.cos(ang), -math.sin(ang)], [math.sin(ang), math.cos(ang)]], device=dev)
        out = rot @ d
        r = size * float(hp["finger_width"]) / 2
        px, py = xs - tip[0], ys - tip[1]
        t = (px * out[0] + py * out[1]).clamp(min=0)
        dx, dy = px - t * out[0], py - t * out[1]
        dist = torch.sqrt(dx * dx + dy * dy)
        cov = ((r - dist) / 1.5).clamp(0, 1)
        shade = torch.sqrt((1 - (dist / r).clamp(max=1) ** 2).clamp(min=0))
        skin = torch.tensor([float(hp["skin_r"]), float(hp["skin_g"]), float(hp["skin_b"])], device=dev)
        nail = ((t < r * 1.3) & (dist < r * 0.6)).float()
        col = skin * (1 - nail[..., None]) + skin * 1.3 * nail[..., None]
        lit = col * (0.35 + 0.75 * shade)[..., None] * irr[k]
        sh = 0.4 * ((r * 1.4 - torch.sqrt((dx - r * 0.3) ** 2 + (dy - r * 0.3) ** 2)) / (r * 0.6)).clamp(0, 1)
        rad[k] = rad[k] * (1 - sh[..., None]) * (1 - cov[..., None]) + lit * cov[..., None]
    return rad


# ----------------------------------------------------------------------------------------- the phone

def _gauss1d(sigma, device):
    rad = max(1, int(math.ceil(3 * sigma)))
    t = torch.arange(-rad, rad + 1, device=device, dtype=torch.float32)
    w = torch.exp(-0.5 * (t / sigma) ** 2)
    return w / w.sum(), rad


def gaussian_blur(img, sigma):
    """img [1, C, H, W]."""
    if sigma < 0.3:
        return img
    w, rad = _gauss1d(sigma, img.device)
    c = img.shape[1]
    img = F.conv2d(F.pad(img, (rad, rad, 0, 0), mode="replicate"), w.view(1, 1, 1, -1).repeat(c, 1, 1, 1), groups=c)
    return F.conv2d(F.pad(img, (0, 0, rad, rad), mode="replicate"), w.view(1, 1, -1, 1).repeat(c, 1, 1, 1), groups=c)


def motion_blur(img, length, angle):
    if length < 1.5:
        return img
    n = int(math.ceil(length)) | 1
    k = np.zeros((n, n), np.float32); k[n // 2] = 1
    k = cv2.warpAffine(k, cv2.getRotationMatrix2D((n / 2 - 0.5, n / 2 - 0.5), angle, 1), (n, n))
    k /= max(k.sum(), 1e-6)
    kt = torch.as_tensor(k, device=img.device)
    c = img.shape[1]
    pad = n // 2
    return F.conv2d(F.pad(img, (pad, pad, pad, pad), mode="replicate"), kt.view(1, 1, n, n).repeat(c, 1, 1, 1), groups=c)


def sensor_noise(seeds, shape, device) -> torch.Tensor:
    """[B, *shape] standard normal noise, one stream per seed, drawn on `device` itself (no upload; a
    seed draws the same noise again on the same device, whatever else is in the batch)."""
    out = []
    for s in seeds:
        try:
            g = torch.Generator(device=device).manual_seed(int(s))
            out.append(torch.randn(shape, generator=g, device=device))
        except RuntimeError:  # a backend without its own generator
            g = torch.Generator().manual_seed(int(s))
            out.append(torch.randn(shape, generator=g).to(device))
    return torch.stack(out)


def isp(rad, card_mask, p, host):
    """Linear radiance [B, H, W, 3] to the phone's sRGB [B, H, W, 3] in [0, 1] at the working scale. `p`
    holds the per-item tensors, `host` the same parameters as plain numbers: the blur sizes and switches
    are read from it, so the loop never waits on the device."""
    B, H, W, _ = rad.shape
    dev = rad.device
    ys, xs = torch.meshgrid(torch.linspace(-1, 1, H, device=dev), torch.linspace(-1, 1, W, device=dev), indexing="ij")
    r2 = (xs ** 2 + ys ** 2) / 2
    out = []
    lumw = torch.tensor([0.2126, 0.7152, 0.0722], device=dev)
    noise = sensor_noise([hp["noise_seed"] for hp in host], (3, H, W), dev)
    for b in range(B):
        hp = host[b]
        img = rad[b].permute(2, 0, 1)[None] * (1 - p["vignette"][b] * r2)
        img = gaussian_blur(img, float(hp["defocus"]))
        img = motion_blur(img, float(hp["motion_len"]), float(hp["motion_angle"]))
        lum = (img[0] * lumw[:, None, None]).sum(0)
        m = card_mask[b]
        card_key = (lum * m).sum() / m.sum().clamp(min=1)
        frame_key = lum.mean()
        key = (0.65 * card_key + 0.35 * frame_key).clamp(min=1e-5)
        img = img * (p["exposure"][b] / key)
        # Auto white balance: grey world, partly applied, then the residual cast.
        mean = img[0].reshape(3, -1).mean(1).clamp(min=1e-5)
        gains = (mean.mean() / mean) ** p["awb"][b]
        cast = torch.stack([p["cast_r"][b], torch.ones((), device=dev), p["cast_b"][b]])
        img = img * (gains * cast)[None, :, None, None]
        # Sensor noise in linear light.
        sigma = torch.sqrt(p["shot"][b] * img.clamp(min=0) + p["read"][b] ** 2)
        img = img + noise[b:b + 1] * sigma
        img = linear_to_srgb(img)
        s = p["contrast"][b]
        img = img * (1 - s) + (img * img * (3 - 2 * img)) * s
        if float(hp["sharpen"]) > 0:
            img = img + float(hp["sharpen"]) * (img - gaussian_blur(img, float(hp["sharpen_sigma"])))
        out.append(img.clamp(0, 1)[0].permute(1, 2, 0))
    return torch.stack(out)


def finish(img_u8: np.ndarray, size, jpeg_q: int, interp: int):
    """JPEG at the capture's scale, then the browser's downscale to `size` (H, W)."""
    if jpeg_q > 0:
        ok, enc = cv2.imencode(".jpg", cv2.cvtColor(img_u8, cv2.COLOR_RGB2BGR), [cv2.IMWRITE_JPEG_QUALITY, int(jpeg_q)])
        img_u8 = cv2.cvtColor(cv2.imdecode(enc, cv2.IMREAD_COLOR), cv2.COLOR_BGR2RGB)
    if img_u8.shape[:2] != tuple(size):
        img_u8 = cv2.resize(img_u8, (size[1], size[0]), interpolation=interp)
    return img_u8


def table_shading(alb, gloss, rough, env, i, view, pool, occ):
    """Light off the table: diffuse from the room, and the room's gloss in its surface."""
    up = torch.zeros_like(view); up[..., 2] = -1
    rad = alb * env.irradiance(up, i) * pool
    nov = (up * view).sum(-1, keepdim=True).clamp(min=1e-3)
    spec = schlick(PAPER_F0, nov) * env.radiance(reflect(view, up), rough, occ, index=i)
    return rad + gloss * spec
