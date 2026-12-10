"""A card as a 3D surface in front of a pinhole phone camera.

Frames (all lengths in millimetres):

- **Card frame** ("local"): origin at the card's centre, x to the card's right, y down the card (top edge
  at y = -44), z away from the camera into the table. The printed face looks along -z. A sleeve is a
  slightly larger rounded rectangle in the same sheet, offset by `sleeve_offset`.
- **Camera frame**: x right, y down, z forward (OpenCV). `P_cam = R @ P_local + t`, with
  `R = Rz(roll) @ Ry(yaw) @ Rx(pitch)` and `t = (shift_x, shift_y, distance)`.
- **Pixels**: OpenCV's convention, pixel (i, j)'s centre at x = i, y = j;
  `x = f * X / Z + (W - 1) / 2`, with `f` from the horizontal field of view.

The sheet may bend: `z = curl * x^2 / 2 + pringle * (x^2 - y^2) / 2` (a foil's cylindrical curl, or a
saddle). Rays are traced into it exactly (the sheet is a quadric, so a ray meets it at a root of a
quadratic; the nearest root on the finite sheet's printed face counts), so every pixel
gets its card-frame position, the surface normal and the view vector, and the corner quads are the true
3D corners projected: TL, TR, BR, BL like `sim.py` and the web recognizer.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, fields

import torch

CARD_W, CARD_H = 63.0, 88.0          # a Magic card, mm
CARD_RADIUS = 3.0                    # its corner radius, mm
SLEEVE_W, SLEEVE_H = 66.0, 91.0      # a standard sleeve's outside, mm
SLEEVE_RADIUS = 1.6


@dataclass
class Pose:
    """One camera pose per batch item; every field a float tensor of shape [B]."""
    pitch: torch.Tensor      # degrees, tilt about the card's x axis (top edge towards the camera > 0)
    yaw: torch.Tensor        # degrees, tilt about the card's y axis
    roll: torch.Tensor       # degrees, in-image rotation
    fov: torch.Tensor        # horizontal field of view, degrees
    distance: torch.Tensor   # camera to card centre along the optical axis, mm
    shift_x: torch.Tensor    # card centre's offset from the optical axis, mm
    shift_y: torch.Tensor
    curl: torch.Tensor       # 1/mm, cylindrical bend across the card (0 = flat)
    pringle: torch.Tensor    # 1/mm, saddle bend

    @staticmethod
    def make(device=None, **values) -> "Pose":
        n = max(len(v) if hasattr(v, "__len__") else 1 for v in values.values())
        out = {}
        for f in fields(Pose):
            v = values.get(f.name, 0.0)
            t = torch.as_tensor(v, dtype=torch.float32, device=device).reshape(-1)
            out[f.name] = t.expand(n).clone() if t.numel() == 1 else t
        return Pose(**out)

    def to(self, device) -> "Pose":
        return Pose(**{f.name: getattr(self, f.name).to(device) for f in fields(Pose)})

    def __len__(self):
        return self.pitch.shape[0]


def _mat(a: torch.Tensor, b: torch.Tensor) -> torch.Tensor:
    """a @ b for [..., 3, 3] matrices, summed elementwise: unlike a batched BLAS call its result for one
    item never depends on what else is in the batch, so a chunk size can't move a pixel."""
    return (a[..., :, :, None] * b[..., None, :, :]).sum(-2)


def _apply(m: torch.Tensor, v: torch.Tensor) -> torch.Tensor:
    """m @ v for matrices [..., 3, 3] and vectors [..., 3], elementwise (see `_mat`)."""
    return (m * v[..., None, :]).sum(-1)


def rotation(pose: Pose) -> torch.Tensor:
    """[B, 3, 3] card-to-camera rotation, Rz(roll) @ Ry(yaw) @ Rx(pitch)."""
    p, y, r = (torch.deg2rad(a) for a in (pose.pitch, pose.yaw, pose.roll))
    one, zero = torch.ones_like(p), torch.zeros_like(p)
    cp, sp, cy, sy, cr, sr = p.cos(), p.sin(), y.cos(), y.sin(), r.cos(), r.sin()
    rx = torch.stack([one, zero, zero, zero, cp, -sp, zero, sp, cp], -1).view(-1, 3, 3)
    ry = torch.stack([cy, zero, sy, zero, one, zero, -sy, zero, cy], -1).view(-1, 3, 3)
    rz = torch.stack([cr, -sr, zero, sr, cr, zero, zero, zero, one], -1).view(-1, 3, 3)
    return _mat(_mat(rz, ry), rx)


def translation(pose: Pose) -> torch.Tensor:
    return torch.stack([pose.shift_x, pose.shift_y, pose.distance], -1)


def focal(pose: Pose, width: int) -> torch.Tensor:
    """[B] focal length in pixels from the horizontal field of view."""
    return (width / 2.0) / torch.tan(torch.deg2rad(pose.fov) / 2)


def surface_height(x, y, curl, pringle):
    """z of the bent sheet at card-frame (x, y), and its slopes dz/dx, dz/dy. curl/pringle broadcast."""
    z = 0.5 * curl * x * x + 0.5 * pringle * (x * x - y * y)
    return z, (curl + pringle) * x, -pringle * y


def project(points: torch.Tensor, pose: Pose, height: int, width: int) -> torch.Tensor:
    """Card-frame points [B, N, 3] to pixels [B, N, 2]."""
    cam = _apply(rotation(pose)[:, None], points) + translation(pose)[:, None]
    f = focal(pose, width)[:, None]
    x = f * cam[..., 0] / cam[..., 2] + (width - 1) / 2
    y = f * cam[..., 1] / cam[..., 2] + (height - 1) / 2
    return torch.stack([x, y], -1)


def rect_corners(pose: Pose, w, h, cx=0.0, cy=0.0) -> torch.Tensor:
    """[B, 4, 3] the 3D corners (TL, TR, BR, BL) of a w x h rectangle centred at (cx, cy) on the sheet."""
    B = len(pose)
    dev = pose.pitch.device
    w, h, cx, cy = (torch.as_tensor(v, dtype=torch.float32, device=dev).expand(B) for v in (w, h, cx, cy))
    xs = torch.stack([cx - w / 2, cx + w / 2, cx + w / 2, cx - w / 2], -1)
    ys = torch.stack([cy - h / 2, cy - h / 2, cy + h / 2, cy + h / 2], -1)
    z, _, _ = surface_height(xs, ys, pose.curl[:, None], pose.pringle[:, None])
    return torch.stack([xs, ys, z], -1)


def quad(pose: Pose, height: int, width: int, w=CARD_W, h=CARD_H, cx=0.0, cy=0.0) -> torch.Tensor:
    """[B, 4, 2] pixel-exact projected corners, TL, TR, BR, BL."""
    return project(rect_corners(pose, w, h, cx, cy), pose, height, width)


def sheet_points(pose: Pose, x: torch.Tensor, y: torch.Tensor) -> torch.Tensor:
    """[B, N, 3] points of the bent sheet at card-frame (x, y), each [B, N] (or [N])."""
    B = len(pose)
    x = x.expand(B, -1) if x.dim() == 1 else x
    y = y.expand(B, -1) if y.dim() == 1 else y
    z, _, _ = surface_height(x, y, pose.curl[:, None], pose.pringle[:, None])
    return torch.stack([x, y, z], -1)


def outline(pose: Pose, w, h, cx=0.0, cy=0.0, per_edge: int = 24) -> torch.Tensor:
    """[B, 4 * per_edge, 3] points along the edges of a w x h rectangle on the bent sheet (its square
    corners included, which enclose the rounded ones): a curled or saddled edge bows between its corners."""
    B = len(pose)
    dev = pose.pitch.device
    w, h, cx, cy = (torch.as_tensor(v, dtype=torch.float32, device=dev).expand(B)[:, None] for v in (w, h, cx, cy))
    t = torch.linspace(0, 1, per_edge + 1, device=dev)[:-1][None]
    xs = torch.cat([-0.5 + t, 0.5 + 0 * t, 0.5 - t, -0.5 + 0 * t], 1) * w + cx
    ys = torch.cat([-0.5 + 0 * t, -0.5 + t, 0.5 + 0 * t, 0.5 - t], 1) * h + cy
    return sheet_points(pose, xs, ys)


def card_grid(size: int, keep_aspect: bool = False, device=None):
    """Card-frame (x, y) [size * size] for each pixel of a size x size crop of the card, row by row, pixel
    0 and size - 1 on the card's edges (as the corner homography maps them), and the mask of crop pixels
    that are on the card (all of them unless `keep_aspect` letterboxes it)."""
    i = torch.arange(size, dtype=torch.float32, device=device)
    jj, ii = torch.meshgrid(i, i, indexing="ij")
    if keep_aspect:
        w = size * CARD_W / CARD_H
        x0 = (size - w) / 2
        u = (ii - x0) / (w - 1)
    else:
        u = ii / (size - 1)
    v = jj / (size - 1)
    on = (u >= 0) & (u <= 1)
    return ((u - 0.5) * CARD_W).reshape(-1), ((v - 0.5) * CARD_H).reshape(-1), on.reshape(-1)


def rays(pose: Pose, height: int, width: int) -> torch.Tensor:
    """[B, H, W, 3] unit ray directions in the camera frame through each pixel centre."""
    dev = pose.pitch.device
    f = focal(pose, width)[:, None, None]
    ys, xs = torch.meshgrid(torch.arange(height, device=dev, dtype=torch.float32),
                            torch.arange(width, device=dev, dtype=torch.float32), indexing="ij")
    dx = (xs - (width - 1) / 2)[None] / f
    dy = (ys - (height - 1) / 2)[None] / f
    d = torch.stack([dx, dy, torch.ones_like(dx)], -1)
    return d / d.norm(dim=-1, keepdim=True)


@dataclass
class Trace:
    """Per-pixel results of tracing the sheet and the table; tensors [B, H, W] or [B, H, W, 3]."""
    x: torch.Tensor          # card-frame position on the sheet, mm
    y: torch.Tensor
    hit: torch.Tensor        # bool: the ray meets the sheet in front of the camera
    normal: torch.Tensor     # unit sheet normal, card frame, facing the camera (z < 0)
    view: torch.Tensor       # unit vector from the surface towards the camera, card frame
    dist: torch.Tensor       # ray length to the sheet, mm
    pix_mm: torch.Tensor     # how many mm of sheet one pixel covers (for anti-aliasing)
    table_x: torch.Tensor    # card-frame position on the flat table plane under the card
    table_y: torch.Tensor
    table_view: torch.Tensor
    table_pix_mm: torch.Tensor
    cam_local: torch.Tensor  # [B, 3] the camera's position in the card frame


SHEET_HALF = (SLEEVE_W / 2 + 3.0, SLEEVE_H / 2 + 3.0)   # the finite sheet around a standard sleeve, mm
SHEET_PAD = 3.0


def sheet_half(sleeve_w, sleeve_h, sleeve_dx, sleeve_dy):
    """([B], [B]) the finite sheet's half extents (mm) for each item: its sleeve (size and offset) with
    `SHEET_PAD` to spare, and never less than `SHEET_HALF`, so a wide sleeve is traced to its edges."""
    w, h, dx, dy = (torch.as_tensor(v, dtype=torch.float32) for v in (sleeve_w, sleeve_h, sleeve_dx, sleeve_dy))
    hx = torch.clamp(w / 2 + dx.abs() + SHEET_PAD, min=SHEET_HALF[0])
    hy = torch.clamp(h / 2 + dy.abs() + SHEET_PAD, min=SHEET_HALF[1])
    return hx, hy


def facing_failures(pose: Pose, x: torch.Tensor, y: torch.Tensor, orthographic: bool = False) -> torch.Tensor:
    """[B] how many of the card-frame points (x, y) [N] of the bent sheet the camera can't see from the
    front: behind the camera (depth <= 0) or with the printed face turned away (its normal (gx, gy, -1)
    not towards the camera). `orthographic` judges the view direction alone (the camera infinitely far
    away along its axis), which no distance can improve on."""
    P = sheet_points(pose, x, y)                                         # [B, N, 3]
    R, t = rotation(pose), translation(pose)
    _, gx, gy = surface_height(P[..., 0], P[..., 1], pose.curl[:, None], pose.pringle[:, None])
    n = torch.stack([gx, gy, -torch.ones_like(gx)], -1)
    if orthographic:
        towards = -R[:, 2, :][:, None, :]                                # R^T (0, 0, -1): to the camera
        return ((n * towards).sum(-1) <= 1e-3).sum(-1)
    depth = _apply(R[:, None], P)[..., 2] + t[:, None, 2]
    o = -_apply(R.transpose(1, 2), t)
    facing = (n * (o[:, None] - P)).sum(-1)
    return ((depth <= 0) | (facing <= 0)).sum(-1)


def intersect(o, d, curl, pringle, half=SHEET_HALF):
    """The nearest visible point where rays meet the finite bent sheet.

    `o` and `d` are ray origins and unit directions in the card frame ([..., 3], broadcasting), `curl` and
    `pringle` broadcast against `o[..., 0]`. The infinite quadric meets a ray at up to two roots; a root
    counts only when it lies in front of the camera, inside the sheet's finite extent `half` (mm) and on
    its printed face (the local normal faces the ray's origin); `half` (mm, floats or tensors that
    broadcast like `curl`) is the sheet's half extent in x and y. The nearest such root wins, so at a
    grazing view a far, outside part of the infinite surface never hides the card. Returns (s, found):
    the ray length (the flat plane's crossing where nothing is found) and whether a root counted."""
    ox, oy, oz = o[..., 0], o[..., 1], o[..., 2]
    dx, dy, dz = d[..., 0], d[..., 1], d[..., 2]
    c1 = curl + pringle
    c2 = pringle
    # The sheet is a quadric: 0.5*c1*x^2 - 0.5*c2*y^2 - z = 0. Along the ray that is A s^2 + Bq s + C = 0.
    A = 0.5 * (c1 * dx * dx - c2 * dy * dy)
    Bq = c1 * ox * dx - c2 * oy * dy - dz
    C = 0.5 * (c1 * ox * ox - c2 * oy * oy) - oz
    disc = Bq * Bq - 4 * A * C
    sq = torch.sqrt(disc.clamp(min=0))
    qq = -0.5 * (Bq + torch.where(Bq >= 0, sq, -sq))
    qq = torch.where(qq.abs() < 1e-12, torch.full_like(qq, 1e-12), qq)
    r1 = qq / torch.where(A.abs() < 1e-12, torch.full_like(A, 1e-12), A)
    r2 = C / qq
    big = torch.full_like(r2, float("inf"))
    real = disc >= 0

    def visible(r, ok):
        x = ox + r * dx
        y = oy + r * dy
        inside = (x.abs() <= half[0]) & (y.abs() <= half[1])
        _, gx, gy = surface_height(x, y, curl, pringle)
        # The printed face's normal is (gx, gy, -1); it faces the camera when it points against the ray.
        front = (gx * dx + gy * dy - dz) < 0
        return torch.where(ok & real & (r > 0) & inside & front, r, big)

    s1 = visible(r1, A.abs() >= 1e-12)
    s2 = visible(r2, torch.ones_like(real))
    s = torch.minimum(s1, s2)
    found = torch.isfinite(s)
    safe = torch.where(dz.abs() < 1e-6, torch.full_like(dz, 1e-6), dz)
    return torch.where(found, s, -oz / safe), found   # a miss: park it on the flat plane, masked out later


def trace(pose: Pose, height: int, width: int, table_gap: float = 0.4, half=None) -> Trace:
    """Trace every pixel. `half` = ([B], [B]) the sheet's half extents per item (`sheet_half`); by default
    a standard sleeve's, `SHEET_HALF`."""
    R = rotation(pose)
    t = translation(pose)
    Rt = R.transpose(1, 2)
    o = -_apply(Rt, t)                                                 # camera in the card frame
    r = rays(pose, height, width)
    d = torch.stack([r[b] @ R[b] for b in range(len(pose))])           # R^T d, one item at a time
    oz = o[:, 2, None, None]
    dz = d[..., 2]
    safe = torch.where(dz.abs() < 1e-6, torch.full_like(dz, 1e-6), dz)
    if half is None:
        hx = torch.full((len(pose),), SHEET_HALF[0], device=o.device)
        hy = torch.full((len(pose),), SHEET_HALF[1], device=o.device)
    else:
        hx, hy = (torch.as_tensor(v, dtype=torch.float32, device=o.device).reshape(-1).expand(len(pose)) for v in half)
    s, found = intersect(o[:, None, None, :], d, pose.curl[:, None, None], pose.pringle[:, None, None],
                         (hx[:, None, None], hy[:, None, None]))
    x = o[:, 0, None, None] + s * d[..., 0]
    y = o[:, 1, None, None] + s * d[..., 1]
    _, gx, gy = surface_height(x, y, pose.curl[:, None, None], pose.pringle[:, None, None])
    n = torch.stack([gx, gy, -torch.ones_like(gx)], -1)
    n = n / n.norm(dim=-1, keepdim=True)
    v = -d
    f = focal(pose, width)[:, None, None]
    cos_v = (n * v).sum(-1).clamp(min=0.05)
    hit = found & (s > 0)
    # The table: flat, under the sheet's lowest point (the corners when it curls up, else the centre).
    hw, hh = (hx - SHEET_PAD + 2)[:, None], (hy - SHEET_PAD + 2)[:, None]
    zero = torch.zeros_like(hw)
    zc, _, _ = surface_height(torch.cat([hw, hw, zero, zero], 1), torch.cat([hh, zero, hh, zero], 1),
                              pose.curl[:, None], pose.pringle[:, None])
    tz = (zc.max(1).values.clamp(min=0) + table_gap)[:, None, None]
    st = (tz - oz) / safe
    tx = o[:, 0, None, None] + st * d[..., 0]
    ty = o[:, 1, None, None] + st * d[..., 1]
    cos_t = dz.clamp(min=0.05)
    return Trace(x=x, y=y, hit=hit, normal=n, view=v, dist=s, pix_mm=s / f / cos_v.sqrt(),
                 table_x=tx, table_y=ty, table_view=v, table_pix_mm=st / f / cos_t.sqrt(), cam_local=o)


def rounded_rect_sdf(x, y, cx, cy, w, h, r):
    """Signed distance (mm, negative inside) to a w x h rectangle centred at (cx, cy) with corner radius r."""
    qx = (x - cx).abs() - (w / 2 - r)
    qy = (y - cy).abs() - (h / 2 - r)
    outside = torch.sqrt(qx.clamp(min=0) ** 2 + qy.clamp(min=0) ** 2)
    inside = torch.maximum(qx, qy).clamp(max=0)
    return outside + inside - r


def coverage(sdf, pix_mm):
    """Anti-aliased coverage of a shape from its signed distance and the pixel's footprint."""
    return (0.5 - sdf / pix_mm.clamp(min=1e-4)).clamp(0, 1)


def fit_pose(fill: float, fov: float, height: int, width: int, extent_h: float = CARD_H) -> float:
    """The distance (mm) at which a sheet `extent_h` tall fills `fill` of the frame's height."""
    f = (width / 2) / math.tan(math.radians(fov) / 2)
    return f * extent_h / (fill * height)
