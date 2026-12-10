"""The room's light: an environment around the card, prefiltered for glossy and diffuse lookups.

The environment is stored as an **angular map** (azimuthal equidistant, zenith at the centre): a
direction at angle theta from the table's up and azimuth phi sits at radius theta / pi. Unlike an
equirectangular map it is barely distorted around the zenith, which is where a phone held over a card
sees its reflections (ceiling panels, lamps, the phone itself). Up is the card frame's -z.

- `procedural_environment`: rooms made of emitters, with colour temperatures: an office's grid of LED
  ceiling panels, a home's ceiling fixture and desk lamp with a warm window, a studio's softboxes, a single
  strong desk lamp, a dim room. Each emitter is also kept as a **key light** (direction, power, size) for
  the effects that need explicit light directions (foil diffraction).
- `load_hdri`: an equirectangular `.hdr` / `.exr` (OpenCV, or imageio if installed), turned and resampled
  into the same map; its brightest spots become the key lights.

`Environment.radiance(d, roughness)` reads the prefiltered stack (a Gaussian lobe of angular width
0.5 * roughness radians) and `Environment.irradiance(n)` the diffuse light from its order-2 spherical
harmonics (Ramamoorthi and Hanrahan), as radiance an albedo of 1 would send back.
"""
from __future__ import annotations

import functools
import importlib
import math
import os
from dataclasses import dataclass, field

import numpy as np

os.environ.setdefault("OPENCV_IO_ENABLE_OPENEXR", "1")
import cv2  # noqa: E402
import torch  # noqa: E402
import torch.nn.functional as F  # noqa: E402

LEVELS = (0.0, 0.03, 0.07, 0.14, 0.25, 0.4, 0.6, 1.0)  # roughness of each prefiltered level
MAP_SIZE = 256
ROOMS = ("office", "home", "studio", "desk", "dim")


def map_dirs(size: int, device) -> tuple[torch.Tensor, torch.Tensor]:
    """Directions [S, S, 3] (card frame, up = -z) of an angular map's texels, and their solid angle [S, S]."""
    g = (torch.arange(size, device=device, dtype=torch.float32) + 0.5) / size * 2 - 1
    gy, gx = torch.meshgrid(g, g, indexing="ij")
    r = torch.sqrt(gx * gx + gy * gy)
    theta = (r.clamp(max=1.0)) * math.pi
    phi = torch.atan2(gy, gx)
    d = torch.stack([theta.sin() * phi.cos(), theta.sin() * phi.sin(), -theta.cos()], -1)
    sinc = torch.where(r < 1e-6, torch.full_like(r, math.pi), theta.sin() / r.clamp(min=1e-6))
    omega = math.pi * sinc * (2.0 / size) ** 2
    return d, torch.where(r <= 1.0, omega, torch.zeros_like(omega))


def dir_to_grid(d: torch.Tensor) -> torch.Tensor:
    """Unit directions [..., 3] to grid_sample coordinates [..., 2] in the angular map."""
    theta = torch.acos((-d[..., 2]).clamp(-1, 1))
    phi = torch.atan2(d[..., 1], d[..., 0])
    r = theta / math.pi
    return torch.stack([r * phi.cos(), r * phi.sin()], -1)


def kelvin_rgb(kelvin: float) -> np.ndarray:
    """Linear RGB of a black body's colour (Tanner Helland's fit), normalised to luminance 1."""
    t = kelvin / 100.0
    r = 255.0 if t <= 66 else 329.698727446 * (t - 60) ** -0.1332047592
    g = 99.4708025861 * math.log(t) - 161.1195681661 if t <= 66 else 288.1221695283 * (t - 60) ** -0.0755148492
    b = 255.0 if t >= 66 else (0.0 if t <= 19 else 138.5177312231 * math.log(t - 10) - 305.0447927307)
    srgb = np.clip(np.array([r, g, b]) / 255.0, 0, 1)
    lin = np.where(srgb <= 0.04045, srgb / 12.92, ((srgb + 0.055) / 1.055) ** 2.4)
    return (lin / max(0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2], 1e-6)).astype(np.float32)


def _blur(img: torch.Tensor, sigma_px: float) -> torch.Tensor:
    """Gaussian blur of [N, C, S, S], downsampling first when the blur is wide."""
    if sigma_px < 0.3:
        return img
    size = img.shape[-1]
    k = 1
    while sigma_px / k > 4 and size // (k * 2) >= 16:
        k *= 2
    x = F.avg_pool2d(img, k) if k > 1 else img
    s = sigma_px / k
    rad = max(1, int(math.ceil(3 * s)))
    t = torch.arange(-rad, rad + 1, device=img.device, dtype=torch.float32)
    w = torch.exp(-0.5 * (t / s) ** 2)
    w = (w / w.sum()).to(img.dtype)
    c = x.shape[1]
    x = F.conv2d(F.pad(x, (rad, rad, 0, 0), mode="replicate"), w.view(1, 1, 1, -1).repeat(c, 1, 1, 1), groups=c)
    x = F.conv2d(F.pad(x, (0, 0, rad, rad), mode="replicate"), w.view(1, 1, -1, 1).repeat(c, 1, 1, 1), groups=c)
    return F.interpolate(x, size=(size, size), mode="bilinear", align_corners=False) if k > 1 else x


def _sh_basis(d: torch.Tensor) -> torch.Tensor:
    x, y, z = d[..., 0], d[..., 1], d[..., 2]
    return torch.stack([
        torch.full_like(x, 0.282095), 0.488603 * y, 0.488603 * z, 0.488603 * x,
        1.092548 * x * y, 1.092548 * y * z, 0.315392 * (3 * z * z - 1), 1.092548 * x * z, 0.546274 * (x * x - y * y),
    ], -1)


@dataclass
class Environment:
    maps: torch.Tensor                  # [L, B, 3, S, S] prefiltered radiance, LEVELS
    sh: torch.Tensor                    # [B, 9, 3]
    key_dir: torch.Tensor               # [B, K, 3] unit, towards the light, card frame
    key_rgb: torch.Tensor               # [B, K, 3] radiance x solid angle
    key_size: torch.Tensor              # [B, K] angular radius, radians
    kinds: list = field(default_factory=list)

    @property
    def batch(self) -> int:
        return self.maps.shape[1]

    def irradiance(self, n: torch.Tensor, index=None) -> torch.Tensor:
        """Diffuse light [B, ..., 3] on surfaces with unit normals n [B, ..., 3], divided by pi.
        `index` picks the environments of a subset of the batch, one per row of n."""
        A = torch.tensor([math.pi, 2 * math.pi / 3, 2 * math.pi / 3, 2 * math.pi / 3,
                          math.pi / 4, math.pi / 4, math.pi / 4, math.pi / 4, math.pi / 4], device=n.device)
        sh = self.sh if index is None else self.sh[index]
        coef = sh * A[None, :, None] / math.pi              # [B, 9, 3]
        basis = _sh_basis(n)                                     # [B, ..., 9]
        shape = basis.shape
        flat = basis.reshape(shape[0], -1, 9)
        # One matmul per item rather than one batched call, so an item's light never depends on the rest of
        # its batch (the chunk size).
        out = torch.stack([flat[b] @ coef[b] for b in range(shape[0])]) if shape[0] else flat[..., :3] * 0
        return out.reshape(*shape[:-1], 3).clamp(min=0)

    def radiance(self, d: torch.Tensor, roughness, occluder=None, index=None) -> torch.Tensor:
        """Light [B, H, W, 3] arriving from unit directions d [B, H, W, 3], blurred by `roughness`
        (a float or a [B] tensor). `occluder` = (dir [B, H, W, 3], radius [B], darkness [B]) darkens the
        directions towards the phone and the person holding it. `index` picks a subset's environments."""
        B = d.shape[0]
        rough = torch.as_tensor(roughness, dtype=torch.float32, device=d.device).reshape(-1).expand(B)
        lv = torch.tensor(LEVELS, device=d.device)
        hi = torch.searchsorted(lv, rough.clamp(0, LEVELS[-1]).contiguous()).clamp(1, len(LEVELS) - 1)
        lo = hi - 1
        w = ((rough - lv[lo]) / (lv[hi] - lv[lo])).clamp(0, 1)
        idx = torch.arange(B, device=d.device) if index is None else index
        grid = dir_to_grid(d)
        a = F.grid_sample(self.maps[lo, idx], grid, mode="bilinear", padding_mode="border", align_corners=False)
        b = F.grid_sample(self.maps[hi, idx], grid, mode="bilinear", padding_mode="border", align_corners=False)
        out = (a * (1 - w)[:, None, None, None] + b * w[:, None, None, None]).permute(0, 2, 3, 1)
        if occluder is not None:
            cdir, radius, dark = occluder
            ang = torch.acos((d * cdir).sum(-1).clamp(-1, 1))
            r = (radius + 0.5 * rough)[:, None, None]
            m = torch.sigmoid((r - ang) / (0.15 * r + 0.01))
            out = out * (1 - dark[:, None, None, None] * m[..., None])
        return out

    def to(self, device) -> "Environment":
        return Environment(self.maps.to(device), self.sh.to(device), self.key_dir.to(device),
                           self.key_rgb.to(device), self.key_size.to(device), list(self.kinds))


def _prefilter(base: torch.Tensor, omega: torch.Tensor, dirs: torch.Tensor):
    """The blurred stack [L, B, 3, S, S] and SH coefficients [B, 9, 3] of rooms [B, 3, S, S]. Every item is
    filtered and projected on its own, never as part of a batched call, so a room's light is the same
    whatever else shares its chunk (batched kernels on MPS and CUDA can round differently by batch size)."""
    size = base.shape[-1]
    texel = 2 * math.pi / size
    basis = _sh_basis(dirs).reshape(-1, 9).T.contiguous()                    # [9, S*S]
    maps, sh = [], []
    for b in range(base.shape[0]):
        one = base[b:b + 1]
        maps.append(torch.stack([_blur(one, (0.5 * r) / texel)[0] for r in LEVELS]))
        w = (omega[None] * one[0]).permute(1, 2, 0).reshape(-1, 3)          # [S*S, 3]
        sh.append(basis @ w)
    return torch.stack(maps, 1), torch.stack(sh)


def _orthonormal(c: np.ndarray, spin: float):
    a = np.array([1.0, 0, 0]) if abs(c[0]) < 0.9 else np.array([0, 1.0, 0])
    e1 = np.cross(c, a); e1 /= np.linalg.norm(e1)
    e2 = np.cross(c, e1)
    return math.cos(spin) * e1 + math.sin(spin) * e2, -math.sin(spin) * e1 + math.cos(spin) * e2


def _sph(theta, phi):
    return np.array([math.sin(theta) * math.cos(phi), math.sin(theta) * math.sin(phi), -math.cos(theta)])


def room_emitters(rng: np.random.Generator, kind: str) -> tuple[list, dict]:
    """A room's emitters (dicts) and its ambient light, drawn from `rng`."""
    em = []
    deg = math.radians

    def rect(theta, phi, a, b, power, kelvin, spin=None):
        em.append({"shape": "rect", "dir": _sph(theta, phi), "half": (math.tan(a / 2), math.tan(b / 2)),
                   "spin": rng.uniform(0, math.pi) if spin is None else spin, "radiance": power, "kelvin": kelvin})

    def disc(theta, phi, radius, power, kelvin):
        em.append({"shape": "disc", "dir": _sph(theta, phi), "radius": radius, "radiance": power, "kelvin": kelvin})

    if kind == "office":  # a grid of LED panels overhead
        k = rng.uniform(4000, 6500); n = int(rng.integers(2, 5)); spin = rng.uniform(0, math.pi)
        base_t, base_p = deg(rng.uniform(0, 35)), rng.uniform(0, 2 * math.pi)
        for i in range(n):
            rect(base_t + deg(rng.uniform(-30, 30)) * (i > 0), base_p + rng.uniform(-1.2, 1.2) * (i > 0),
                 deg(rng.uniform(8, 24)), deg(rng.uniform(8, 24)), rng.uniform(15, 60), k + rng.uniform(-200, 200), spin)
        amb, akelvin = rng.uniform(0.12, 0.3), k
    elif kind == "home":  # a ceiling fixture, a desk lamp, a window
        disc(deg(rng.uniform(0, 30)), rng.uniform(0, 2 * math.pi), deg(rng.uniform(5, 12)), rng.uniform(10, 40), rng.uniform(2700, 3500))
        if rng.random() < 0.7:
            disc(deg(rng.uniform(25, 65)), rng.uniform(0, 2 * math.pi), deg(rng.uniform(2, 5)), rng.uniform(60, 250), rng.uniform(2700, 3300))
        if rng.random() < 0.7:
            rect(deg(rng.uniform(60, 85)), rng.uniform(0, 2 * math.pi), deg(rng.uniform(25, 55)), deg(rng.uniform(20, 45)),
                 rng.uniform(2, 8), rng.uniform(4000, 7000))
        amb, akelvin = rng.uniform(0.06, 0.18), 3200
    elif kind == "studio":  # softboxes
        for _ in range(int(rng.integers(1, 4))):
            rect(deg(rng.uniform(15, 70)), rng.uniform(0, 2 * math.pi), deg(rng.uniform(25, 50)), deg(rng.uniform(20, 45)),
                 rng.uniform(3, 10), rng.uniform(4500, 6000))
        amb, akelvin = rng.uniform(0.05, 0.15), 5500
    elif kind == "desk":  # one strong lamp close by
        disc(deg(rng.uniform(5, 55)), rng.uniform(0, 2 * math.pi), deg(rng.uniform(3, 9)), rng.uniform(80, 400), rng.uniform(2700, 5000))
        if rng.random() < 0.5:  # a fluorescent tube
            rect(deg(rng.uniform(10, 50)), rng.uniform(0, 2 * math.pi), deg(rng.uniform(30, 60)), deg(rng.uniform(2, 4)),
                 rng.uniform(10, 40), rng.uniform(3500, 6500))
        amb, akelvin = rng.uniform(0.04, 0.12), 3500
    else:  # dim
        disc(deg(rng.uniform(0, 60)), rng.uniform(0, 2 * math.pi), deg(rng.uniform(6, 15)), rng.uniform(4, 12), rng.uniform(2400, 3200))
        amb, akelvin = rng.uniform(0.03, 0.08), 2900
    return em, {"ambient": amb, "kelvin": akelvin, "wall_var": rng.uniform(0.2, 0.7), "seed": float(rng.uniform(0, 1000))}


def _raster(dirs: torch.Tensor, emitters: list, room: dict) -> tuple[torch.Tensor, list]:
    dev = dirs.device
    up = -dirs[..., 2]
    # Ambient: ceiling, walls (lighter near the horizon, uneven), a darker floor.
    from .materials import value_noise
    wall = 1 + room["wall_var"] * (value_noise(dirs[..., 0] * 3, dirs[..., 1] * 3, room["seed"]) - 0.5)
    amb = room["ambient"] * torch.where(up > 0, 0.8 + 0.4 * (1 - up), 0.35 + 0.1 * up) * wall
    img = amb[..., None] * torch.as_tensor(kelvin_rgb(room["kelvin"]), device=dev)
    keys = []
    for e in emitters:
        c = torch.as_tensor(e["dir"], dtype=torch.float32, device=dev)
        cosang = (dirs * c).sum(-1)
        if e["shape"] == "rect":
            e1, e2 = _orthonormal(e["dir"], e["spin"])
            ok = cosang > 0.05
            u = (dirs * torch.as_tensor(e1, dtype=torch.float32, device=dev)).sum(-1) / cosang.clamp(min=0.05)
            v = (dirs * torch.as_tensor(e2, dtype=torch.float32, device=dev)).sum(-1) / cosang.clamp(min=0.05)
            ha, hb = e["half"]
            soft = 0.01
            m = torch.sigmoid((ha - u.abs()) / soft) * torch.sigmoid((hb - v.abs()) / soft) * ok
            size = math.atan(math.hypot(ha, hb))
            omega = 4 * math.atan(ha) * math.atan(hb)
        else:
            ang = torch.acos(cosang.clamp(-1, 1))
            m = torch.sigmoid((e["radius"] - ang) / (0.08 * e["radius"]))
            size = e["radius"]
            omega = 2 * math.pi * (1 - math.cos(size))
        rgb = kelvin_rgb(e["kelvin"])                       # host copy: the key light needs no device read
        img = img + m[..., None] * e["radiance"] * torch.as_tensor(rgb, device=dev)
        keys.append((e["dir"], rgb * e["radiance"] * omega, size))
    return img, keys


def _pack_keys(all_keys: list, k: int, device):
    B = len(all_keys)
    kd = torch.zeros(B, k, 3); kr = torch.zeros(B, k, 3); ks = torch.full((B, k), 0.05)
    kd[..., 2] = -1
    for i, keys in enumerate(all_keys):
        keys = sorted(keys, key=lambda t: -float(np.sum(t[1])))[:k]
        for j, (d, rgb, s) in enumerate(keys):
            kd[i, j] = torch.as_tensor(d, dtype=torch.float32); kr[i, j] = torch.as_tensor(rgb, dtype=torch.float32); ks[i, j] = s
    return kd.to(device), kr.to(device), ks.to(device)


def procedural_environment(rngs, device, kinds=None, size: int = MAP_SIZE, max_keys: int = 6) -> Environment:
    """One procedural room per generator in `rngs` (numpy Generators); `kinds` fixes each room's kind."""
    dirs, omega = map_dirs(size, device)
    imgs, all_keys, names = [], [], []
    for i, rng in enumerate(rngs):
        kind = kinds[i] if kinds is not None and kinds[i] else str(rng.choice(ROOMS, p=[0.3, 0.3, 0.15, 0.15, 0.1]))
        em, room = room_emitters(rng, kind)
        img, keys = _raster(dirs, em, room)
        imgs.append(img.permute(2, 0, 1)); all_keys.append(keys); names.append(kind)
    base = torch.stack(imgs)
    maps, sh = _prefilter(base, omega, dirs)
    return Environment(maps, sh, *_pack_keys(all_keys, max_keys, device), kinds=names)


@functools.lru_cache(maxsize=8)
def _cached_hdri(path: str, mtime: float) -> np.ndarray:
    return read_hdri(path)


def cached_hdri(path) -> np.ndarray:
    """`read_hdri`, decoded once per file (and again only if it changes): a batch draws rooms from a few
    HDRIs over and over. Shared between calls, so don't modify it; the eight most recent stay in memory."""
    p = str(path)
    return _cached_hdri(p, os.path.getmtime(p))


def read_hdri(path: str) -> np.ndarray:
    """An equirectangular HDR image as float32 linear RGB [H, W, 3]."""
    img = cv2.imread(str(path), cv2.IMREAD_ANYDEPTH | cv2.IMREAD_COLOR)
    if img is not None:
        return cv2.cvtColor(img, cv2.COLOR_BGR2RGB).astype(np.float32)
    try:
        imageio = importlib.import_module("imageio.v3")
    except ImportError as e:
        raise RuntimeError(f"cannot read {path}: OpenCV failed and imageio isn't installed") from e
    return np.asarray(imageio.imread(path), np.float32)[..., :3]


def _turned(t: torch.Tensor, dirs: torch.Tensor, turn: float) -> torch.Tensor:
    """An equirectangular image [1, 3, h, w] on the device resampled into the angular map [3, S, S], turned
    by `turn` radians about the up axis."""
    theta = torch.acos((-dirs[..., 2]).clamp(-1, 1))
    phi = torch.atan2(dirs[..., 1], dirs[..., 0])
    u = torch.remainder((phi + turn) / (2 * math.pi), 1.0) * 2 - 1
    v = theta / math.pi * 2 - 1
    return F.grid_sample(t, torch.stack([u, v], -1)[None], mode="bilinear", padding_mode="border", align_corners=False)[0]


def _hdri_keys(img: torch.Tensor, dirs: torch.Tensor, omega: torch.Tensor, max_keys: int) -> list:
    """Key lights of an angular map [3, S, S]: the brightest spots of a blurred copy, at least ~12 degrees
    apart, as host (dir, rgb, size) tuples. Reads the device, so it runs once per HDRI (see `_hdri_room`)."""
    small = _blur(img[None], 2.0)[0]
    lum = (small * torch.tensor([0.2126, 0.7152, 0.0722], device=img.device)[:, None, None]).sum(0) * (omega > 0)
    peaks = (lum == F.max_pool2d(lum[None, None], 17, 1, 8)[0, 0]) & (lum > 4 * lum[omega > 0].median())
    ys, xs = torch.nonzero(peaks, as_tuple=True)
    order = torch.argsort(lum[ys, xs], descending=True)[:max_keys]
    keys = []
    for j in order.tolist():
        y, x = int(ys[j]), int(xs[j])
        d = dirs[y, x]
        near = ((dirs * d).sum(-1) > math.cos(math.radians(8))) & (omega > 0)
        keys.append((d.cpu().numpy(), (img[:, near] * omega[near]).sum(-1).cpu().numpy(), math.radians(4)))
    return keys


_HDRI_ROOMS: dict = {}
_HDRI_ROOMS_MAX = 8


def _device_key(device) -> tuple[torch.device, str]:
    dev = torch.device(device)
    if dev.type == "cuda" and dev.index is None:
        dev = torch.device("cuda", torch.cuda.current_device())
    return dev, str(dev)


def _hdri_room(path, device, size: int, max_keys: int):
    """An HDRI file's equirectangular tensor on `device` and its key lights (host, unturned), processed
    once per file, device and map size (again only if the file changes; the eight most recent kept)."""
    dev, dev_key = _device_key(device)
    p = str(path)
    key = (p, os.path.getmtime(p), dev_key, size, max_keys)
    hit = _HDRI_ROOMS.pop(key, None)
    if hit is None:
        t = torch.as_tensor(np.ascontiguousarray(cached_hdri(p)), device=dev).permute(2, 0, 1)[None]
        dirs, omega = map_dirs(size, dev)
        hit = (t, _hdri_keys(_turned(t, dirs, 0.0), dirs, omega, max_keys))
    _HDRI_ROOMS[key] = hit                      # most recent last
    while len(_HDRI_ROOMS) > _HDRI_ROOMS_MAX:
        _HDRI_ROOMS.pop(next(iter(_HDRI_ROOMS)))
    return hit


def _turn_keys(keys: list, turn: float, gain: float) -> list:
    """Unturned key lights turned by `turn` about the up axis (as `_turned` turns the map: a direction at
    azimuth phi shows the image's phi + turn) and scaled by `gain`, on the host."""
    c, s = math.cos(-turn), math.sin(-turn)
    out = []
    for d, rgb, size in keys:
        d = np.asarray(d, np.float64)
        out.append((np.array([c * d[0] - s * d[1], s * d[0] + c * d[1], d[2]]), np.asarray(rgb) * gain, size))
    return out


def hdri_environment(equirects: list, device, turns=None, gains=None, size: int = MAP_SIZE, max_keys: int = 6) -> Environment:
    """Environments from equirectangular images (paths to `.hdr` / `.exr` files, or [H, W, 3] float
    arrays; top row the zenith), each turned by `turns[i]` radians about the up axis and scaled by
    `gains[i]`. A path's upload and key-light search happen once per file and device (`_hdri_room`); the
    turn and gain are applied to that cached room, so a batch reads nothing back from the device."""
    dirs, omega = map_dirs(size, device)
    imgs, all_keys = [], []
    for i, eq in enumerate(equirects):
        turn = 0.0 if turns is None else float(turns[i])
        gain = 1.0 if gains is None else float(gains[i])
        if isinstance(eq, (str, os.PathLike)):
            t, keys = _hdri_room(eq, device, size, max_keys)
        else:
            t = torch.as_tensor(np.ascontiguousarray(eq), device=device).permute(2, 0, 1)[None]
            keys = _hdri_keys(_turned(t, dirs, 0.0), dirs, omega, max_keys)
        imgs.append(_turned(t, dirs, turn) * gain)
        all_keys.append(_turn_keys(keys, turn, gain))
    maps, sh = _prefilter(torch.stack(imgs), omega, dirs)
    return Environment(maps, sh, *_pack_keys(all_keys, max_keys, device), kinds=["hdri"] * len(equirects))
