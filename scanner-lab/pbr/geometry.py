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
quadratic), so every pixel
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


def rotation(pose: Pose) -> torch.Tensor:
    """[B, 3, 3] card-to-camera rotation, Rz(roll) @ Ry(yaw) @ Rx(pitch)."""
    p, y, r = (torch.deg2rad(a) for a in (pose.pitch, pose.yaw, pose.roll))
    one, zero = torch.ones_like(p), torch.zeros_like(p)
    cp, sp, cy, sy, cr, sr = p.cos(), p.sin(), y.cos(), y.sin(), r.cos(), r.sin()
    rx = torch.stack([one, zero, zero, zero, cp, -sp, zero, sp, cp], -1).view(-1, 3, 3)
    ry = torch.stack([cy, zero, sy, zero, one, zero, -sy, zero, cy], -1).view(-1, 3, 3)
    rz = torch.stack([cr, -sr, zero, sr, cr, zero, zero, zero, one], -1).view(-1, 3, 3)
    return rz @ ry @ rx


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
    cam = points @ rotation(pose).transpose(1, 2) + translation(pose)[:, None]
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


def trace(pose: Pose, height: int, width: int, table_gap: float = 0.4) -> Trace:
    R = rotation(pose)
    t = translation(pose)
    o = -(R.transpose(1, 2) @ t[..., None])[..., 0]                    # camera in the card frame
    d = torch.einsum("bji,bhwj->bhwi", R, rays(pose, height, width))  # R^T d
    ox, oy, oz = (o[:, k, None, None] for k in range(3))
    dx, dy, dz = d[..., 0], d[..., 1], d[..., 2]
    safe = torch.where(dz.abs() < 1e-6, torch.full_like(dz, 1e-6), dz)
    c1 = (pose.curl + pose.pringle)[:, None, None]
    c2 = pose.pringle[:, None, None]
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
    big = torch.full_like(r1, float("inf"))
    r1 = torch.where((A.abs() >= 1e-12) & (r1 > 0), r1, big)
    r2 = torch.where(r2 > 0, r2, big)
    s = torch.minimum(r1, r2)
    found = torch.isfinite(s) & (disc >= 0)
    s = torch.where(found, s, -oz / safe)            # a miss: park it on the flat plane, masked out below
    x = o[:, 0, None, None] + s * d[..., 0]
    y = o[:, 1, None, None] + s * d[..., 1]
    _, gx, gy = surface_height(x, y, pose.curl[:, None, None], pose.pringle[:, None, None])
    n = torch.stack([gx, gy, -torch.ones_like(gx)], -1)
    n = n / n.norm(dim=-1, keepdim=True)
    v = -d
    f = focal(pose, width)[:, None, None]
    cos_v = (n * v).sum(-1).clamp(min=0.05)
    hit = found & (s > 0) & (dz > 0)
    # The table: flat, under the sheet's lowest point (the corners when it curls up, else the centre).
    hw, hh = SLEEVE_W / 2 + 2, SLEEVE_H / 2 + 2
    zc, _, _ = surface_height(torch.tensor([hw, hw, 0.0, 0.0], device=o.device)[None],
                              torch.tensor([hh, 0.0, hh, 0.0], device=o.device)[None],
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
