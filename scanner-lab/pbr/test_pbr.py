"""Checks on the physically based renderer. Needs torch, numpy and OpenCV; skipped without them (the lab's
CI step has none). Run from the lab folder: `python -m pytest pbr/test_pbr.py -s` (or `python -m unittest
pbr.test_pbr -v`); `-s` shows the throughput lines. Uses drawn test cards only, never photos."""
import importlib.util
import math
import tempfile
import time
import unittest
from pathlib import Path

HAVE = all(importlib.util.find_spec(m) is not None for m in ("torch", "numpy", "cv2"))

if HAVE:
    import cv2
    import numpy as np
    import torch

    from pbr import geometry as G
    from pbr import materials as M
    from pbr import scene as S
    from pbr.render import pick_device, render_batch

SIZE = (213, 160)
CLEAN = {"pile_count": 0, "pile_over": False, "finger": False, "flash": 0.0}


def make_cards(n=3):
    rng = np.random.default_rng(42)
    out = []
    for k in range(n):
        img = np.full((680, 488, 3), 18, np.uint8)
        img[40:380, 30:458] = rng.integers(40, 230, 3)
        cv2.circle(img, (244, 210), 90, tuple(int(v) for v in rng.integers(0, 255, 3)), -1)
        img[400:620, 30:458] = 225
        cv2.putText(img, f"TEST {k}", (70, 520), cv2.FONT_HERSHEY_SIMPLEX, 2.2, (20, 20, 20), 5)
        out.append(img)
    return out


def devices():
    out = [torch.device("cpu")]
    if torch.cuda.is_available():
        out.append(torch.device("cuda"))
    if getattr(torch.backends, "mps", None) and torch.backends.mps.is_available():
        out.append(torch.device("mps"))
    return out


def edge_corners(alpha, quad):
    """The card's corners found from the rendered coverage alone: the coverage's 0.5 crossings along the
    middle of each edge, a line fitted to each, and neighbouring lines intersected."""
    h, w = alpha.shape
    centre = quad.mean(0)
    lines = []
    for e in range(4):
        a, b = quad[e], quad[(e + 1) % 4]
        d = (b - a) / np.linalg.norm(b - a)
        n = np.array([-d[1], d[0]])
        if np.dot(n, (a + b) / 2 - centre) < 0:
            n = -n
        pts = []
        for t in np.linspace(0.25, 0.75, 21):
            m = a + t * (b - a)
            s = np.arange(-4, 4, 0.02)
            xy = (m[None] + s[:, None] * n[None]).astype(np.float32)
            v = cv2.remap(alpha, xy[:, 0][None], xy[:, 1][None], cv2.INTER_LINEAR)[0]
            k = np.nonzero((v[:-1] >= 0.5) & (v[1:] < 0.5))[0]
            if len(k):
                i = k[0]
                f = (v[i] - 0.5) / max(v[i] - v[i + 1], 1e-6)
                pts.append(m + (s[i] + f * 0.02) * n)
        pts = np.float32(pts)
        vx, vy, x0, y0 = cv2.fitLine(pts, cv2.DIST_L2, 0, 0.01, 0.01).ravel()
        lines.append((np.array([x0, y0]), np.array([vx, vy])))
    corners = []
    for e in range(4):  # corner e is where edge e-1 (ending there) meets edge e
        (p1, d1), (p2, d2) = lines[(e - 1) % 4], lines[e]
        A = np.array([d1, -d2]).T
        t = np.linalg.solve(A, p2 - p1)
        corners.append(p1 + t[0] * d1)
    return np.float32(corners)


@unittest.skipUnless(HAVE, "needs torch, numpy and OpenCV")
class Geometry(unittest.TestCase):
    def test_flat_trace_is_the_homography_of_the_corners(self):
        H, W = 300, 220
        pose = G.Pose.make(pitch=[20.0, -35.0], yaw=[-10.0, 25.0], roll=[5.0, 140.0], fov=[60.0, 50.0],
                           distance=[220.0, 260.0], shift_x=[4.0, -8.0], shift_y=[-6.0, 3.0])
        tr = G.trace(pose, H, W)
        q = G.quad(pose, H, W).numpy()
        src = np.float32([[-G.CARD_W / 2, -G.CARD_H / 2], [G.CARD_W / 2, -G.CARD_H / 2],
                          [G.CARD_W / 2, G.CARD_H / 2], [-G.CARD_W / 2, G.CARD_H / 2]])
        ys, xs = np.mgrid[0:H, 0:W]
        for b in range(2):
            Hm = cv2.getPerspectiveTransform(src, q[b])
            inside = (tr.x[b].abs() < G.CARD_W / 2) & (tr.y[b].abs() < G.CARD_H / 2) & tr.hit[b]
            m = inside.numpy()
            self.assertGreater(m.sum(), 1000)
            pts = np.stack([tr.x[b].numpy()[m], tr.y[b].numpy()[m]], -1).astype(np.float32)
            proj = cv2.perspectiveTransform(pts[None], Hm)[0]
            err = np.abs(proj - np.stack([xs[m], ys[m]], -1)).max()
            self.assertLess(err, 0.05, f"pose {b}: {err:.4f} px")

    def test_curled_trace_reprojects_to_its_pixel(self):
        H, W = 240, 180
        pose = G.Pose.make(pitch=[30.0, -50.0], yaw=[15.0, 20.0], roll=[0.0, -30.0], fov=[55.0, 65.0],
                           distance=[200.0, 150.0], curl=[0.004, -0.004], pringle=[0.0, 0.001])
        tr = G.trace(pose, H, W)
        for b in range(2):
            m = tr.hit[b] & (tr.x[b].abs() < 40) & (tr.y[b].abs() < 50)
            z, _, _ = G.surface_height(tr.x[b][m], tr.y[b][m], pose.curl[b], pose.pringle[b])
            pts = torch.stack([tr.x[b][m], tr.y[b][m], z], -1)[None]
            sub = G.Pose(**{k: getattr(pose, k)[b:b + 1] for k in pose.__dataclass_fields__})
            pix = G.project(pts, sub, H, W)[0]
            ys, xs = torch.nonzero(m, as_tuple=True)
            err = (pix - torch.stack([xs, ys], -1).float()).abs().max().item()
            self.assertLess(err, 0.02, f"pose {b}: {err:.4f} px")
            self.assertTrue(torch.isfinite(tr.normal[b]).all())

    def test_rendered_card_edges_meet_at_the_labelled_corners(self):
        """Corner reprojection accuracy on the actual output: under 1 px, at the scene's scale."""
        poses = [{"pitch": 0, "yaw": 0, "roll": 4}, {"pitch": 35, "yaw": -12, "roll": -20},
                 {"pitch": -25, "yaw": 30, "roll": 160}, {"pitch": 50, "yaw": 10, "roll": 80}]
        cards = make_cards(len(poses))
        ov = [{**CLEAN, **p, "sleeve": "bare", "foil": "none", "curl": 0.0, "pringle": 0.0, "fill": 0.55,
               "shift_x": 0.0, "shift_y": 0.0} for p in poses]
        r = render_batch(cards, seed=9, device="cpu", size=(320, 240), level=0.0, overrides=ov, return_alpha=True)
        for b in range(len(poses)):
            found = edge_corners(r.card_alpha[b].astype(np.float32), r.card_quad[b])
            err = np.linalg.norm(found - r.card_quad[b], axis=1).max()
            self.assertLess(err, 1.0, f"pose {poses[b]}: {err:.3f} px")

    def test_quads_are_tl_tr_br_bl_and_the_sleeve_surrounds_the_card(self):
        r = render_batch(make_cards(2), seed=3, device="cpu", size=SIZE, level=0.0,
                         overrides={**CLEAN, "sleeve": "glossy", "roll": 0.0, "pitch": 0.0, "yaw": 0.0})
        for b in range(2):
            c, s = r.card_quad[b], r.sleeve_quad[b]
            self.assertLess(c[0, 0], c[1, 0]); self.assertLess(c[1, 1], c[2, 1])
            self.assertGreater(c[2, 0], c[3, 0]); self.assertGreater(c[3, 1], c[0, 1])
            self.assertGreater(cv2.contourArea(s), cv2.contourArea(c))


@unittest.skipUnless(HAVE, "needs torch, numpy and OpenCV")
class Rendering(unittest.TestCase):
    def check(self, r, n):
        self.assertEqual(r.scene.shape, (n, *SIZE, 3))
        self.assertEqual(r.scene.dtype, np.uint8)
        self.assertEqual(r.crop.shape, (n, 224, 224, 3))
        self.assertTrue(np.isfinite(r.card_quad).all() and np.isfinite(r.sleeve_quad).all())
        for b in range(n):
            self.assertGreater(r.scene[b].std(), 3.0)   # not blank
            self.assertLess((r.scene[b] == 0).mean(), 0.6)

    def test_same_seed_same_picture_other_seed_other_picture(self):
        cards = make_cards(2)
        a = render_batch(cards, seed=11, device="cpu", size=SIZE)
        b = render_batch(cards, seed=11, device="cpu", size=SIZE)
        c = render_batch(cards, seed=12, device="cpu", size=SIZE)
        np.testing.assert_array_equal(a.scene, b.scene)
        np.testing.assert_array_equal(a.card_quad, b.card_quad)
        self.assertEqual(a.meta, b.meta)
        self.assertFalse(np.array_equal(a.scene, c.scene))

    def test_every_foil_and_sleeve(self):
        combos = [(f, s) for f in M.FOILS for s in M.SLEEVES]
        cards = make_cards(len(combos))
        ov = [{**CLEAN, "foil": f, "sleeve": s, "flash": 1.0 if k % 4 == 0 else 0.0} for k, (f, s) in enumerate(combos)]
        r = render_batch(cards, seed=5, device="cpu", size=SIZE, overrides=ov)
        self.check(r, len(combos))
        self.assertEqual([(m["foil"], m["sleeve"]) for m in r.meta], combos)

    def test_foils_change_the_card(self):
        cards = make_cards(1) * len(M.FOILS)
        ov = [{**CLEAN, "foil": f, "sleeve": "bare", "room": "office"} for f in M.FOILS]
        r = render_batch(cards, seeds=[7] * len(M.FOILS), device="cpu", size=SIZE, level=0.0, overrides=ov)
        plain = r.crop[0].astype(np.float32)
        for k in range(1, len(M.FOILS)):
            self.assertGreater(np.abs(r.crop[k].astype(np.float32) - plain).mean(), 2.0, M.FOILS[k])

    def test_backgrounds_piles_fingers_and_a_texture_folder(self):
        with tempfile.TemporaryDirectory() as d:
            tex = (np.random.default_rng(1).random((64, 96, 3)) * 255).astype(np.uint8)
            cv2.imwrite(str(Path(d) / "surface.png"), tex)
            kinds = list(S.BACKGROUNDS)
            cards = make_cards(len(kinds))
            ov = [{"background": k, "pile_count": 4, "pile_over": i % 2 == 0, "finger": i % 3 == 0}
                  for i, k in enumerate(kinds)]
            r = render_batch(cards, seed=2, device="cpu", size=SIZE, overrides=ov, backgrounds_dir=d)
        self.check(r, len(kinds))
        self.assertEqual([m["background"] for m in r.meta], kinds)
        alone = render_batch(cards[:1], seed=2, device="cpu", size=SIZE, level=0.0,
                             overrides={**CLEAN, "background": "paper", "fill": 0.4})
        piled = render_batch(cards[:1], seed=2, device="cpu", size=SIZE, level=0.0,
                             overrides={**CLEAN, "background": "paper", "fill": 0.4, "pile_count": 5})
        self.assertGreater(np.abs(alone.scene.astype(int) - piled.scene.astype(int)).mean(), 2.0)

    def test_an_hdri_room(self):
        with tempfile.TemporaryDirectory() as d:
            eq = np.full((64, 128, 3), 0.2, np.float32)
            eq[4:12, 50:70] = 40.0                               # a panel near the zenith
            eq[30:34, 10:14] = [80.0, 60.0, 30.0]                # a warm lamp
            path = str(Path(d) / "room.hdr")
            self.assertTrue(cv2.imwrite(path, eq[..., ::-1]))
            r = render_batch(make_cards(2), seed=4, device="cpu", size=SIZE, overrides=CLEAN, hdri=path)
        self.check(r, 2)
        self.assertTrue(all(m["room"].startswith("hdri:") for m in r.meta))

    def test_no_nans_or_infs_anywhere(self):
        cards = make_cards(8)
        ov = [{"pitch": 60, "yaw": 50, "curl": 0.0045}, {"pitch": -60, "curl": -0.0045, "fill": 0.88},
              {"fill": 0.88, "shift_x": 40.0}, {}, {}, {}, {}, {}]
        r = render_batch(cards, seed=21, device="cpu", size=SIZE, overrides=ov)
        self.check(r, 8)

    def test_devices_agree_and_throughput(self):
        cards = make_cards(4)
        ref = None
        for dev in devices():
            render_batch(cards[:1], seed=1, device=dev, size=SIZE)  # warm up
            t = time.time()
            r = render_batch(cards, seed=1, device=dev, size=(853, 640))
            dt = time.time() - t
            print(f"\n[pbr] {dev.type}: {len(cards) / dt:.2f} captures/s at 853x640 (work 1706x1280)")
            self.assertTrue(np.isfinite(r.card_quad).all())
            if ref is None:
                ref = r
            else:
                np.testing.assert_allclose(r.card_quad, ref.card_quad, atol=0.05)
                self.assertLess(np.abs(r.scene.astype(int) - ref.scene.astype(int)).mean(), 6.0)
        self.assertIsNotNone(ref)

    def test_pick_device(self):
        self.assertIn(pick_device().type, {"cpu", "cuda", "mps"})
        self.assertEqual(pick_device("cpu").type, "cpu")
        self.assertTrue(math.isfinite(G.fit_pose(0.5, 60, 800, 600)))


if __name__ == "__main__":
    unittest.main()
