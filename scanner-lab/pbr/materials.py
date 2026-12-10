"""What the card and its sleeve are made of, shaded per pixel in the card frame.

Every texture here is a function of the sheet's position in millimetres, so a sleeve's mesh or a surge
foil's ridges keep their physical size under any perspective, and alias when the camera is far away as
they do in a real 4K frame.

**The card.** Printed paper: a diffuse albedo (the card image, linearised) under a semi-gloss varnish
(dielectric Fresnel, F0 0.04).

**Foils** (`FOILS`): ink filtering a metallic layer. The metal mirrors the room through the ink (Fresnel of
a conductor, its roughness and normal map per kind), and a diffraction grating in it splits each key light
into a spectrum by the grating equation, `period * (L + V) . g = m * lambda` for orders m = 1, 2, coloured
with the CIE 1931 matching functions (Wyman, Sloan and Shirley's fits) in linear sRGB.

- `traditional`: a smooth laminate with slight waviness, the metal dulling the ink, a broad rainbow
  whose grating direction wanders over the card.
- `surge`: parallel corrugated ridges at 30-62 degrees, wavy along their length (Bryan's 1 and 9 Dec scans):
  a sinusoidal height field whose slopes throw the room's lights into streaks of hotspots, a grating along the
  ridges' normal with a chirped period (the steep spectral phase shift: colours cycle across each ridge),
  flattened ink contrast, and metallic micro-grain.
- `etched`: a matte, darker metal with isotropic glitter: cells of 0.05-0.2 mm each a tiny mirror tilted at
  random, sparkling when it reflects a lamp.
- `galaxy`: the traditional foil with scattered mirror pockets (stars).
- `textured`: embossed directional micro-grooves plus an emboss following the art's own edges.

**Sleeves** (`SLEEVES`): a dual layer. The clear front (polypropylene, IOR 1.49, F0 ~0.039) reflects the
room by Schlick's Fresnel off its own normal, transmits the rest twice (in and out), and over the card's
border shows the sleeve's coloured back. A `glossy` front is a near mirror with gentle waviness (crisp LED
panel glare, the phone's dark reflection); a `matte` front is embossed with a diamond mesh and/or stipple,
which spreads the glare into a haze, adds a milky veil over dark art, and sparkles on its bumps.
"""
from __future__ import annotations

import math

import torch
import torch.nn.functional as F

FOILS = ("none", "traditional", "surge", "etched", "galaxy", "textured")
SLEEVES = ("bare", "glossy", "matte")
SLEEVE_F0 = ((1.49 - 1) / (1.49 + 1)) ** 2
PAPER_F0 = 0.04


# ---------------------------------------------------------------------------------------------- noise

def hash2(ix, iy, seed):
    """A pseudo-random number in [0, 1) per integer lattice point (deterministic on one device). The
    lattice wraps every 2048 cells so the sine's argument stays small enough for float32."""
    s = torch.remainder(torch.as_tensor(seed, dtype=torch.float32, device=ix.device), 97.0)
    v = torch.sin(torch.remainder(ix, 2048.0) * 12.9898 + torch.remainder(iy, 2048.0) * 78.233 + s * 37.719) * 43758.5453
    return v - torch.floor(v)


def lowres(fn, x, y, k=8):
    """Evaluate a slowly varying field fn(x, y) (tensors [n, H, W] -> [n, H, W] or a tuple of them) on a
    k-times coarser grid and upsample it: smooth fields need not be computed per pixel."""
    n, H, W = x.shape
    if H < 4 * k or W < 4 * k:
        return fn(x, y)
    xs = F.avg_pool2d(x[:, None], k, ceil_mode=True)[:, 0]
    ys = F.avg_pool2d(y[:, None], k, ceil_mode=True)[:, 0]
    out = fn(xs, ys)
    up = lambda t: F.interpolate(t[:, None], size=(H, W), mode="bilinear", align_corners=False)[:, 0]  # noqa: E731
    return tuple(up(t) for t in out) if isinstance(out, tuple) else up(out)


def value_noise(x, y, seed=0.0):
    """Smooth value noise in [0, 1] with features about 1 unit apart."""
    ix, iy = torch.floor(x), torch.floor(y)
    fx, fy = x - ix, y - iy
    ux, uy = fx * fx * (3 - 2 * fx), fy * fy * (3 - 2 * fy)
    a = hash2(ix, iy, seed); b = hash2(ix + 1, iy, seed)
    c = hash2(ix, iy + 1, seed); d = hash2(ix + 1, iy + 1, seed)
    return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy


def fbm(x, y, seed=0.0, octaves=4):
    out, amp, tot = 0.0, 1.0, 0.0
    for o in range(octaves):
        out = out + amp * value_noise(x, y, seed + 13.0 * o)
        tot += amp; amp *= 0.5; x = x * 2.03; y = y * 2.03
    return out / tot


def gauss_noise(x, y, seed=0.0):
    """A standard normal draw per lattice point (Box-Muller on two hashes)."""
    u1 = hash2(x, y, seed).clamp(min=1e-6)
    u2 = hash2(x + 17.0, y + 31.0, seed + 5.0)
    return torch.sqrt(-2 * torch.log(u1)) * torch.cos(2 * math.pi * u2)


def bcast(v, like):
    """A per-sample [n] tensor shaped to broadcast against [n, H, W]."""
    return v.view(-1, *([1] * (like.dim() - 1)))


def slopes(height_fn, x, y, eps=0.02):
    """Central-difference slopes (dh/dx, dh/dy) of a height field (mm) given as a function of (x, y)."""
    return ((height_fn(x + eps, y) - height_fn(x - eps, y)) / (2 * eps),
            (height_fn(x, y + eps) - height_fn(x, y - eps)) / (2 * eps))


def bumped(normal, sx, sy):
    """The sheet's normal tilted by height slopes (a bump raised towards the camera)."""
    n = torch.stack([normal[..., 0] / -normal[..., 2] - sx, normal[..., 1] / -normal[..., 2] - sy,
                     -torch.ones_like(sx)], -1)
    return n / n.norm(dim=-1, keepdim=True)


def reflect(v, n):
    return 2 * (v * n).sum(-1, keepdim=True) * n - v


def schlick(f0, cos):
    return f0 + (1 - f0) * (1 - cos.clamp(0, 1)) ** 5


# ------------------------------------------------------------------------------------------- spectrum

def _g(lam, mu, s1, s2):
    s = torch.where(lam < mu, torch.full_like(lam, s1), torch.full_like(lam, s2))
    return torch.exp(-0.5 * ((lam - mu) / s) ** 2)


def wavelength_rgb(lam):
    """Linear sRGB [..., 3] of monochromatic light of wavelength `lam` nm (unit Y at 555 nm)."""
    X = 1.056 * _g(lam, 599.8, 37.9, 31.0) + 0.362 * _g(lam, 442.0, 16.0, 26.7) - 0.065 * _g(lam, 501.1, 20.4, 26.2)
    Y = 0.821 * _g(lam, 568.8, 46.9, 40.5) + 0.286 * _g(lam, 530.9, 16.3, 31.1)
    Z = 1.217 * _g(lam, 437.0, 11.8, 36.0) + 0.681 * _g(lam, 459.0, 26.0, 13.8)
    r = 3.2406 * X - 1.5372 * Y - 0.4986 * Z
    g = -0.9689 * X + 1.8758 * Y + 0.0415 * Z
    b = 0.0557 * X - 0.2040 * Y + 1.0570 * Z
    return torch.stack([r, g, b], -1).clamp(min=0)


def diffraction(normal, view, gx, gy, period_nm, spread, env, index, gain):
    """Light the key lights send into the camera off a reflection grating with in-plane direction (gx, gy)
    and period `period_nm` (both per pixel), its lines' straightness `spread` (per sample)."""
    g = torch.stack([gx, gy, torch.zeros_like(gx)], -1)
    g = g - (g * normal).sum(-1, keepdim=True) * normal
    g = g / g.norm(dim=-1, keepdim=True).clamp(min=1e-6)
    b = torch.cross(normal, g, dim=-1)
    out = torch.zeros_like(normal)
    kd, kr, ks = env.key_dir[index], env.key_rgb[index], env.key_size[index]
    for k in range(kd.shape[1]):
        L = kd[:, k][:, None, None, :]
        w = L + view
        p = (w * g).sum(-1).abs()
        q = (w * b).sum(-1)
        front = ((L * normal).sum(-1) > 0).float()
        sig = bcast(spread + ks[:, k], q)
        lobe = torch.exp(-0.5 * (q / sig) ** 2) * front / sig
        col = 0
        for m in (1, 2):
            col = col + wavelength_rgb(period_nm * p / m) / m
        out = out + (lobe * bcast(gain, q))[..., None] * col * kr[:, k][:, None, None, :]
    return out


# ------------------------------------------------------------------------------------------- the card

def _foil_surface(kind, x, y, n0, p, i, albedo):
    """Per-kind shading normal, grating direction and period, roughness and glitter for samples `i`."""
    P = lambda k: bcast(p[k][i], x)  # noqa: E731
    seed = P("foil_seed")
    a = P("foil_angle")
    ca, sa = torch.cos(a), torch.sin(a)
    out = {"glitter": None}
    if kind == "surge":
        period, amp = P("foil_period"), P("foil_amp")
        wa, wp = P("foil_wave_amp"), P("foil_wave_period")

        def h(xx, yy):
            s = xx * ca + yy * sa
            t = -xx * sa + yy * ca
            sw = s + wa * torch.sin(2 * math.pi * t / wp + seed) + 0.6 * wa * (value_noise(xx / 9, yy / 9, seed) - 0.5)
            return amp * torch.sin(2 * math.pi * sw / period)
        sx, sy = slopes(h, x, y)
        grain = P("foil_grain")
        gsx = grain * gauss_noise(torch.floor(x / 0.06), torch.floor(y / 0.06), seed + 3)
        gsy = grain * gauss_noise(torch.floor(x / 0.06), torch.floor(y / 0.06), seed + 4)
        out["normal"] = bumped(n0, sx + gsx, sy + gsy)
        s = x * ca + y * sa
        phase = torch.sin(2 * math.pi * s / period + 1.3)
        out["period_nm"] = P("foil_grating") * (1 + P("foil_chirp") * phase)
        out["gx"], out["gy"] = ca.expand_as(x), sa.expand_as(x)
    elif kind == "textured":
        L, Wd, amp = P("foil_wave_period"), P("foil_period"), P("foil_amp")

        def h(xx, yy):
            u = xx * ca + yy * sa
            v = -xx * sa + yy * ca
            return amp * Wd * (fbm(u / L, v / Wd, seed, 3) - 0.5)
        sx, sy = slopes(h, x, y)
        ex, ey = albedo["emboss"]
        k = P("foil_emboss")
        out["normal"] = bumped(n0, sx + k * ex, sy + k * ey)
        out["period_nm"] = P("foil_grating").expand_as(x)
        out["gx"], out["gy"] = ca.expand_as(x), sa.expand_as(x)
    else:  # traditional, etched, galaxy: a gently wavy laminate
        sc = P("foil_wave_period")
        h = lambda xx, yy: P("foil_amp") * sc * (fbm(xx / sc, yy / sc, seed, 3) - 0.5)  # noqa: E731
        sx, sy = lowres(lambda xx, yy: slopes(h, xx, yy, eps=0.1), x, y, 4)
        out["normal"] = bumped(n0, sx, sy)
        ang = a + 0.9 * math.pi * (lowres(lambda xx, yy: fbm(xx / 40, yy / 40, seed + 7, 2), x, y) - 0.5)
        out["gx"], out["gy"] = torch.cos(ang), torch.sin(ang)
        out["period_nm"] = P("foil_grating").expand_as(x)
        if kind in ("etched", "galaxy"):
            cell = P("glitter_cell")
            cx, cy = torch.floor(x / cell), torch.floor(y / cell)
            spread = P("glitter_spread")
            tx = (hash2(cx, cy, seed + 11) - 0.5) * 2 * spread
            ty = (hash2(cx, cy, seed + 12) - 0.5) * 2 * spread
            on = (hash2(cx, cy, seed + 13) < P("glitter_density")).float()
            out["glitter"] = (bumped(n0, tx, ty), on)
    return out


def shade_card(tr, env, p, albedo, index, occluder, flash):
    """Radiance [n, H, W, 3] of the printed card for batch items `index` (paper, varnish and foil)."""
    i = index
    x, y, n0, v = tr.x[i], tr.y[i], tr.normal[i], tr.view[i]
    a = albedo["rgb"]
    nov = (n0 * v).sum(-1, keepdim=True).clamp(min=1e-3)
    E = env.irradiance(n0, i) * p["pool"][i]
    rad = a * E
    var = schlick(PAPER_F0, nov) * env.radiance(reflect(v, n0), p["paper_rough"][i], occluder(i), index=i)
    rad = rad + bcast(p["varnish"][i], x)[..., None] * var
    if flash is not None:
        rad = rad + a * flash(i, n0)["diffuse"] + bcast(p["varnish"][i], x)[..., None] * flash(i, n0, PAPER_F0, p["paper_rough"][i])["spec"]

    foil = p["foil_id"][i]
    host = p.get("foil_host")
    host = host if host is not None and len(host) == i.shape[0] else None   # names, when i is every item
    for code, kind in enumerate(FOILS):
        if kind == "none":
            continue
        if host is not None:  # chosen on the host: no device round trip per foil kind
            rows = [b for b, f in enumerate(host) if f == kind]
            if not rows:
                continue
            sel = torch.tensor(rows, device=foil.device)
        else:
            sel = (foil == code).nonzero(as_tuple=True)[0]
            if sel.numel() == 0:
                continue
        j = i[sel]
        xs, ys, ns, vs = x[sel], y[sel], n0[sel], v[sel]
        alb = {"emboss": (albedo["emboss"][0][sel], albedo["emboss"][1][sel])}
        surf = _foil_surface(kind, xs, ys, ns, p, j, alb)
        nf = surf["normal"]
        af = a[sel]
        flat = bcast(p["foil_flat"][j], xs)[..., None]
        af = af * (1 - flat) + af.mean(-1, keepdim=True) * flat
        ink = af.clamp(min=1e-4) ** 1.25
        metal = bcast(p["foil_metal"][j], xs)[..., None]
        nfv = (nf * vs).sum(-1, keepdim=True).clamp(min=1e-3)
        mirror = env.radiance(reflect(vs, nf), p["foil_rough"][j], occluder(j), index=j)
        fm = 0.65 + 0.35 * (1 - nfv) ** 5          # a conductor's gentle Fresnel rise
        spec = ink * mirror * fm
        diffr = diffraction(nf, vs, surf["gx"], surf["gy"], surf["period_nm"], p["foil_spread"][j], env, j,
                            p["foil_diffract"][j]) * ink.sqrt()
        body = af * env.irradiance(ns, j) * p["pool"][j]
        foil_rad = body * (1 - metal) + metal * (spec + diffr)
        if surf["glitter"] is not None:
            ng, on = surf["glitter"]
            gl = env.radiance(reflect(vs, ng), 0.0, occluder(j), index=j) * on[..., None]
            foil_rad = foil_rad + bcast(p["glitter_gain"][j], xs)[..., None] * gl * ink.sqrt()
        if flash is not None:
            foil_rad = foil_rad + metal * ink * flash(j, nf, 0.7, p["foil_rough"][j])["spec"]
        var_f = schlick(PAPER_F0, nov[sel]) * env.radiance(reflect(vs, ns), p["paper_rough"][j], occluder(j), index=j)
        rad[sel] = foil_rad + bcast(p["varnish"][j], xs)[..., None] * var_f
    return rad


# ------------------------------------------------------------------------------------------ the sleeve

def mesh_height(x, y, p, i):
    """A matte sleeve's embossed texture in [0, 1]: a rotated diamond mesh mixed with stipple."""
    P = lambda k: bcast(p[k][i], x)  # noqa: E731
    per, a, mix, seed = P("mesh_period"), P("mesh_angle"), P("mesh_mix"), P("sleeve_seed")
    u = x * torch.cos(a) + y * torch.sin(a)
    v = -x * torch.sin(a) + y * torch.cos(a)
    grid = (0.5 + 0.5 * torch.sin(2 * math.pi * u / per) * torch.sin(2 * math.pi * v / per)).clamp(min=0) ** 2
    st = value_noise(x / (0.45 * per), y / (0.45 * per), seed)
    stipple = ((st - 0.62) * 4).clamp(0, 1)
    return mix * grid + (1 - mix) * stipple


def shade_sleeve(tr, env, p, under, index, occluder, flash):
    """The sleeve's clear front over `under` (the card and the sleeve's coloured back) for items `index`."""
    i = index
    x, y, n0, v = tr.x[i], tr.y[i], tr.normal[i], tr.view[i]
    kind = p["sleeve_id"][i]
    matte = bcast((kind == 2).float(), x)
    seed = bcast(p["sleeve_seed"][i], x)
    # Glossy: slow waviness of the plastic. Matte: the embossed mesh.
    wav = bcast(p["coat_wave"][i], x)
    hw = lambda xx, yy: wav * 15 * (fbm(xx / 15, yy / 15, seed + 2, 3) - 0.5)  # noqa: E731
    wsx, wsy = lowres(lambda xx, yy: slopes(hw, xx, yy, eps=0.2), x, y, 4)
    amp = bcast(p["mesh_amp"][i], x) * matte
    hm = lambda xx, yy: mesh_height(xx, yy, p, i)  # noqa: E731
    msx, msy = slopes(hm, x, y, eps=0.01)
    scale = bcast(p["mesh_period"][i], x)
    nc = bumped(n0, wsx + amp * scale * msx * 0.25, wsy + amp * scale * msy * 0.25)
    nov = (nc * v).sum(-1, keepdim=True).clamp(min=1e-3)
    fr = schlick(SLEEVE_F0, nov)
    coat = env.radiance(reflect(v, nc), p["coat_rough"][i], occluder(i), index=i)
    trans = (1 - fr) * (1 - SLEEVE_F0) * bcast(p["clarity"][i], x)[..., None]
    out = under * trans + fr * coat * bcast(p["coat_gain"][i], x)[..., None]
    # The milky veil a matte front scatters, plainest over dark art.
    veil = bcast(p["veil"][i], x)[..., None] * env.irradiance(nc, i) * p["pool"][i]
    out = out + veil
    # Sparkle: the mesh's bump tops, steeper little mirrors.
    tops = (hm(x, y) > 0.7).float() * matte
    sh = p.get("sleeve_host")
    if (any(k == "matte" for k in sh) if sh is not None else bool(tops.any())):
        ns = bumped(n0, 2.5 * amp * scale * msx, 2.5 * amp * scale * msy)
        sp = env.radiance(reflect(v, ns), 0.0, occluder(i), index=i)
        out = out + (bcast(p["sparkle"][i], x) * tops)[..., None] * schlick(SLEEVE_F0, (ns * v).sum(-1, keepdim=True)) * sp
    if flash is not None:
        out = out + flash(i, nc, SLEEVE_F0, p["coat_rough"][i])["spec"] * bcast(p["coat_gain"][i], x)[..., None]
    return out


def emboss_from(texture: torch.Tensor):
    """The art's luminance gradient [B, 2, h, w] per mm, for the textured foil's emboss."""
    lum = (texture * torch.tensor([0.2126, 0.7152, 0.0722], device=texture.device)[:, None, None]).sum(1, keepdim=True)
    kx = torch.tensor([[-1, 0, 1], [-2, 0, 2], [-1, 0, 1]], dtype=torch.float32, device=texture.device) / 8
    gx = F.conv2d(F.pad(lum, (1, 1, 1, 1), mode="replicate"), kx.view(1, 1, 3, 3))
    gy = F.conv2d(F.pad(lum, (1, 1, 1, 1), mode="replicate"), kx.t().reshape(1, 1, 3, 3))
    h, w = texture.shape[-2:]
    g = torch.cat([gx * (w / 63.0), gy * (h / 88.0)], 1)
    return F.avg_pool2d(g, 3, 1, 1)
