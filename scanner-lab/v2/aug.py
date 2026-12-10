"""Training inputs for v2: the whole card at 224 x 224 as the app warps it, from three sources.

- `pbr_item`: a physically based phone frame (pbr_shards.py) cut at its card's corners, the corners
  moved as the card finder misplaces them (or the sleeve's edge taken for the card's), then the light
  photometric changes below.
- `quick_item`: a clean Scryfall image made into a capture at the crop's own scale, fast enough to make
  on the fly: a perspective tilt with the table showing past a misplaced corner, colour casts and
  exposure, matte-sleeve haze and mesh glints, glossy glare blobs, foil rainbows (sim.py's), a finger,
  defocus or motion blur, noise and JPEG.
- `frame_mix`: the card's art kept and its frame and text box taken from another card, so the network
  leans on the art (a reprint in another frame shares the artwork, and its gallery row).
"""
from __future__ import annotations

import cv2
import numpy as np

from common import SIDE, warp_fast
from sim import mesh_texture, smooth_field, soft_blobs, surge_foil, foil as trad_foil

cv2.setNumThreads(1)

# The art box of a modern frame (glare.ts's art window), as shares of the card.
ART = (0.08, 0.92, 0.11, 0.56)


def read_rgb(path: str, size=(244, 340)) -> np.ndarray:
    bgr = cv2.imread(path, cv2.IMREAD_COLOR)
    if bgr is None:
        raise FileNotFoundError(path)
    return cv2.cvtColor(cv2.resize(bgr, size, interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2RGB)


def finder_error(quad: np.ndarray, rng, scale=1.0) -> np.ndarray:
    """Corners moved as the card finder misplaces them: each by ~1% of the card, sometimes one by 4%."""
    q = np.asarray(quad, np.float32).copy()
    long = float(max(np.linalg.norm(q[0] - q[3]), np.linalg.norm(q[1] - q[2])))
    q += rng.normal(0, 0.008 * long * scale, q.shape).astype(np.float32)
    if rng.random() < 0.15:
        q[rng.integers(4)] += rng.normal(0, 0.035 * long * scale, 2).astype(np.float32)
    if rng.random() < 0.10:  # the whole outline a little large or small (sleeve edge, shadow)
        c = q.mean(0)
        q = c + (q - c) * np.float32(rng.uniform(0.96, 1.05))
    return q


def photometric(img: np.ndarray, rng, strength=1.0) -> np.ndarray:
    """img float RGB 0..1, same shape back."""
    out = img
    if rng.random() < 0.7 * strength:
        gains = np.array([rng.uniform(0.8, 1.15), rng.uniform(0.88, 1.08), rng.uniform(0.8, 1.2)], np.float32)
        out = out * gains
    if rng.random() < 0.7 * strength:
        out = np.clip(out, 0, 1) ** np.float32(rng.uniform(0.7, 1.45))
        out = out * np.float32(rng.uniform(0.65, 1.3)) + np.float32(rng.uniform(-0.06, 0.06))
    if rng.random() < 0.25 * strength:
        g = out.mean(axis=2, keepdims=True)
        out = g + (out - g) * np.float32(rng.uniform(0.5, 1.25))
    return np.clip(out, 0, 1).astype(np.float32)


def degrade(u8: np.ndarray, rng, strength=1.0) -> np.ndarray:
    img = u8
    r = rng.random()
    if r < 0.30 * strength:
        img = cv2.GaussianBlur(img, (0, 0), rng.uniform(0.4, 1.6))
    elif r < 0.40 * strength:
        ks = int(rng.choice([3, 5, 7, 9]))
        k = np.zeros((ks, ks), np.float32)
        k[ks // 2] = 1.0 / ks
        k = cv2.warpAffine(k, cv2.getRotationMatrix2D((ks / 2 - 0.5, ks / 2 - 0.5), rng.uniform(0, 180), 1.0), (ks, ks))
        img = cv2.filter2D(img, -1, k / max(k.sum(), 1e-6))
    if rng.random() < 0.5 * strength:
        img = np.clip(img.astype(np.float32) + rng.normal(0, rng.uniform(1, 7), img.shape), 0, 255).astype(np.uint8)
    if rng.random() < 0.3 * strength:  # a lower-resolution frame scaled back up
        s = rng.uniform(0.35, 0.8)
        small = cv2.resize(img, (max(8, int(SIDE * s)),) * 2, interpolation=cv2.INTER_AREA)
        img = cv2.resize(small, (SIDE, SIDE), interpolation=cv2.INTER_LINEAR)
    if rng.random() < 0.7 * strength:
        ok, enc = cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, int(rng.uniform(40, 92))])
        img = cv2.imdecode(enc, cv2.IMREAD_UNCHANGED)
    return img


def sleeve_and_glare(img: np.ndarray, rng) -> np.ndarray:
    h, w = img.shape[:2]
    out = img
    k = rng.random()
    if k < 0.35:  # matte sleeve: haze and a mesh of glints
        glare = np.clip(smooth_field(rng, h, w, rng.uniform(1.5, 4.0)) * rng.uniform(0.6, 1.4) - rng.uniform(0, 0.4), 0, 1)
        L = rng.uniform(0.4, 1.6)
        haze = np.clip((rng.uniform(0.02, 0.15) + rng.uniform(0.04, 0.35) * glare) * L, 0, 0.8)[..., None]
        out = out * (1 - haze) + rng.uniform(0.85, 1.0) * haze
        if rng.random() < 0.6:
            tex = mesh_texture(rng, h, w, rng.uniform(2.0, 5.0))
            out = out + (rng.uniform(0.05, 0.35) * L * (0.3 + glare) * tex)[..., None]
    elif k < 0.6:  # glossy sleeve or bare card under a lamp: blobs
        blobs = soft_blobs(rng, h, w, int(rng.integers(1, 4)), max(h, w) * rng.uniform(0.3, 1.0))
        out = out + rng.uniform(0.25, 1.2) * blobs[..., None]
    return np.clip(out, 0, 1).astype(np.float32)


def add_finger(img: np.ndarray, rng) -> np.ndarray:
    h, w = img.shape[:2]
    skin = np.array([rng.uniform(0.35, 0.95), rng.uniform(0.25, 0.75), rng.uniform(0.2, 0.65)], np.float32)
    edge = int(rng.integers(4))
    m = np.zeros((h, w), np.float32)
    c = rng.uniform(0.15, 0.85)
    r = rng.uniform(0.07, 0.16) * w
    depth = rng.uniform(0.04, 0.16)
    if edge in (0, 2):
        y = 0 if edge == 0 else h
        cv2.ellipse(m, (int(c * w), y), (int(r), int(depth * h * 2)), 0, 0, 360, 1.0, -1)
    else:
        x = 0 if edge == 3 else w
        cv2.ellipse(m, (x, int(c * h)), (int(depth * w * 2), int(r)), 0, 0, 360, 1.0, -1)
    m = cv2.GaussianBlur(m, (0, 0), 2.0)[..., None]
    shade = 0.75 + 0.25 * smooth_field(rng, h, w, 2.0)[..., None]
    return img * (1 - m) + skin * shade * m


def frame_mix(card: np.ndarray, other: np.ndarray, rng) -> np.ndarray:
    """`card`'s art box (jittered) inside `other`'s frame, both the same size."""
    h, w = card.shape[:2]
    x0, x1, y0, y1 = ART
    j = lambda a: a + rng.uniform(-0.02, 0.02)
    xa, xb, ya, yb = int(j(x0) * w), int(j(x1) * w), int(j(y0) * h), int(j(y1) * h)
    out = other.copy()
    out[ya:yb, xa:xb] = card[ya:yb, xa:xb]
    return out


def quick_item(card: np.ndarray, rng, bg: np.ndarray | None, other: np.ndarray | None = None) -> np.ndarray:
    """A clean card (uint8 RGB, ~244 x 340) made into a 224 x 224 capture crop."""
    if other is not None and rng.random() < 0.2:
        card = frame_mix(card, other, rng)
    img = card.astype(np.float32) / 255.0
    r = rng.random()
    if r < 0.18:
        img = surge_foil(rng, img)
    elif r < 0.33:
        img = trad_foil(rng, img)
    img = sleeve_and_glare(img, rng)
    if rng.random() < 0.08:
        img = add_finger(img, rng)
    img = photometric(img, rng)
    u8 = (np.clip(img, 0, 1) * 255 + 0.5).astype(np.uint8)
    # Put the card on a table at a random pose, then cut it back out where the finder would put it.
    h, w = u8.shape[:2]
    pad = int(0.25 * h)
    canvas_h, canvas_w = h + 2 * pad, w + 2 * pad
    if bg is not None:
        y = int(rng.integers(0, max(1, bg.shape[0] - canvas_h)))
        x = int(rng.integers(0, max(1, bg.shape[1] - canvas_w)))
        canvas = bg[y:y + canvas_h, x:x + canvas_w]
        if canvas.shape[:2] != (canvas_h, canvas_w):
            canvas = cv2.resize(bg, (canvas_w, canvas_h))
        canvas = canvas.copy()
    else:
        canvas = np.full((canvas_h, canvas_w, 3), rng.integers(0, 255, 3), np.uint8)
    src = np.float32([[0, 0], [w, 0], [w, h], [0, h]])
    tilt = rng.normal(0, 0.05, (4, 2)) * np.float32([w, h])
    dst = (src + pad + tilt).astype(np.float32)
    m = cv2.getPerspectiveTransform(src, dst)
    cv2.warpPerspective(u8, m, (canvas_w, canvas_h), dst=canvas, flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_TRANSPARENT)
    crop = warp_fast(canvas, finder_error(dst, rng))
    return degrade(crop, rng)


def pbr_item(scene: np.ndarray, quad, sleeve_quad, rng) -> np.ndarray:
    q = np.asarray(sleeve_quad if rng.random() < 0.2 else quad, np.float32)
    crop = warp_fast(scene, finder_error(q, rng, 0.8))
    img = photometric(crop.astype(np.float32) / 255.0, rng, 0.5)
    return degrade((img * 255 + 0.5).astype(np.uint8), rng, 0.4)


def clean_item(card: np.ndarray, rng) -> np.ndarray:
    """A nearly clean read (the gallery's own picture, lightly moved), so clean scans stay close."""
    h, w = card.shape[:2]
    q = finder_error(np.float32([[0, 0], [w, 0], [w, h], [0, h]]), rng, 0.5)
    crop = warp_fast(card, q)
    return degrade(crop, rng, 0.3)
