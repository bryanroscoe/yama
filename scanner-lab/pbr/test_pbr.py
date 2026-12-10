"""Checks on the physically based renderer. Needs torch, numpy and OpenCV; skipped without them (the lab's
CI step has none). Run from the lab folder: `python -m pytest pbr/test_pbr.py -s` (or `python -m unittest
pbr.test_pbr -v`); `-s` shows the throughput lines. Uses drawn test cards only, never photos."""
import importlib.util
import json
import math
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

HAVE = all(importlib.util.find_spec(m) is not None for m in ("torch", "numpy", "cv2"))

if HAVE:
    import cv2
    import numpy as np
    import torch

    from pbr import geometry as G
    from pbr import materials as M
    from pbr import render as Rn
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

    def test_a_grazing_view_never_loses_the_card_to_the_infinite_surface(self):
        """Pitch -59.78, yaw -49.45 with a strong curl: the infinite quadric meets the ray to card point
        (3.0, 10.8) mm first far outside the sheet; the tracer must skip that root and find the card."""
        pose = G.Pose.make(pitch=[-59.78], yaw=[-49.45], fov=[60.0], distance=[260.0], curl=[-0.0045])
        R, t = G.rotation(pose), G.translation(pose)
        o = -(R.transpose(1, 2) @ t[..., None])[..., 0][0]
        P = G.sheet_points(pose, torch.tensor([3.0]), torch.tensor([10.8]))[0, 0]
        d = (P - o) / (P - o).norm()
        # The regression: the nearest positive root of the infinite surface is off the sheet.
        c = -0.0045
        A = 0.5 * c * d[0] ** 2; Bq = c * o[0] * d[0] - d[2]; C = 0.5 * c * o[0] ** 2 - o[2]
        disc = (Bq * Bq - 4 * A * C).sqrt()
        near = min(r for r in ((-Bq - disc) / (2 * A), (-Bq + disc) / (2 * A)) if r > 0)
        self.assertGreater(float((o + near * d)[0].abs()), G.SHEET_HALF[0])
        s, found = G.intersect(o, d, torch.tensor(-0.0045), torch.tensor(0.0))
        self.assertTrue(bool(found))
        hit = o + s * d
        self.assertLess(float((hit[:2] - P[:2]).abs().max()), 1e-3)
        # And in the traced image: the pixel the point projects to traces back to it, on the card.
        H, W = 240, 180
        tr = G.trace(pose, H, W)
        px = G.project(P[None, None], pose, H, W)[0, 0]
        i, j = int(round(float(px[1]))), int(round(float(px[0])))
        self.assertTrue(bool(tr.hit[0, i, j]))
        self.assertLess(abs(float(tr.x[0, i, j]) - 3.0), 2.0)
        self.assertLess(abs(float(tr.y[0, i, j]) - 10.8), 2.0)
        # Every front-facing point of the printed face (well inside its edges) is seen where it projects.
        gx, gy = torch.meshgrid(torch.linspace(-26, 26, 14), torch.linspace(-38, 38, 18), indexing="ij")
        pts = G.sheet_points(pose, gx.reshape(-1), gy.reshape(-1))
        pix = G.project(pts, pose, H, W)[0].round().long()
        ok = (pix[:, 0] >= 0) & (pix[:, 0] < W) & (pix[:, 1] >= 0) & (pix[:, 1] < H)
        self.assertGreater(int(ok.sum()), 100)
        a = G.coverage(G.rounded_rect_sdf(tr.x, tr.y, 0.0, 0.0, G.CARD_W, G.CARD_H, G.CARD_RADIUS), tr.pix_mm) * tr.hit
        seen = a[0][pix[ok, 1], pix[ok, 0]]
        self.assertTrue(bool((seen > 0.99).all()), f"{int((seen <= 0.99).sum())} card points lost")

    def test_quads_are_tl_tr_br_bl_and_the_sleeve_surrounds_the_card(self):
        r = render_batch(make_cards(2), seed=3, device="cpu", size=SIZE, level=0.0,
                         overrides={**CLEAN, "sleeve": "glossy", "roll": 0.0, "pitch": 0.0, "yaw": 0.0})
        for b in range(2):
            c, s = r.card_quad[b], r.sleeve_quad[b]
            self.assertLess(c[0, 0], c[1, 0]); self.assertLess(c[1, 1], c[2, 1])
            self.assertGreater(c[2, 0], c[3, 0]); self.assertGreater(c[3, 1], c[0, 1])
            self.assertGreater(cv2.contourArea(s), cv2.contourArea(c))


    def test_a_wide_sleeve_is_traced_to_its_edges(self):
        """sleeve_w 80 reaches x = +-40 mm, past the standard sheet's +-36: the trace follows the sleeve."""
        pose = G.Pose.make(pitch=[10.0], yaw=[-8.0], fov=[60.0], distance=[200.0], curl=[0.002])
        H, W = 240, 180
        half = G.sheet_half([80.0], [91.0], [0.0], [0.0])
        self.assertGreaterEqual(float(half[0][0]), 40.0)
        tr = G.trace(pose, H, W, half=half)
        narrow = G.trace(pose, H, W)
        for x in (-39.5, -37.0, 37.0, 39.5):
            px = G.project(G.sheet_points(pose, torch.tensor([x]), torch.tensor([5.0])), pose, H, W)[0, 0]
            i, j = int(round(float(px[1]))), int(round(float(px[0])))
            self.assertTrue(bool(tr.hit[0, i, j]), x)
            self.assertLess(abs(float(tr.x[0, i, j]) - x), 1.5)
            self.assertFalse(bool(narrow.hit[0, i, j]), x)     # what the fixed bounds clipped
        # And in a render: the whole 80 mm sleeve is drawn, so its coverage reaches its own outline.
        ov = {**CLEAN, "sleeve": "matte", "sleeve_w": 80.0, "sleeve_dx": 0.0, "sleeve_dy": 0.0, "pitch": 0.0,
              "yaw": 0.0, "roll": 0.0, "curl": 0.0, "pringle": 0.0, "shift_x": 0.0, "shift_y": 0.0,
              "sleeve_r": 0.9, "sleeve_g": 0.9, "sleeve_b": 0.9, "background": "wood", "fill": 0.5}
        seen = {}
        real_trace = G.trace
        with mock.patch.object(Rn.G, "trace", side_effect=lambda *a, **k: seen.update(k) or real_trace(*a, **k)):
            r = render_batch(make_cards(1), seed=2, device="cpu", size=(320, 240), level=0.0, overrides=ov)
        self.assertGreaterEqual(float(seen["half"][0][0]), 40.0)
        q = r.sleeve_quad[0]
        self.assertAlmostEqual(float(q[1, 0] - q[0, 0]) / float(r.card_quad[0][1, 0] - r.card_quad[0][0, 0]), 80 / 63, 2)
        mid = (q[0] + q[3]) / 2 * 0.05 + (q[1] + q[2]) / 2 * 0.95           # x = 36 mm: sleeve, past the card
        edge = (q[1] + q[2]) / 2 + ((q[0] + q[3]) / 2 - (q[1] + q[2]) / 2) * 0.01   # 0.8 mm in from its edge
        a = r.scene[0][int(round(mid[1])), int(round(mid[0]))].astype(int)
        b = r.scene[0][int(round(edge[1])), int(round(edge[0]))].astype(int)
        self.assertLess(np.abs(a - b).max(), 25, (a, b))

    def test_the_fit_keeps_the_whole_printed_face_front_facing(self):
        """fill 0.88, pitch -60, yaw -50, roll 45, curl 0.0045, saddle 0.002, shift (22, -25): the old fit
        left 16,143 of the crop grid's samples facing away; none may now."""
        ov = {**CLEAN, "fill": 0.88, "pitch": -60.0, "yaw": -50.0, "roll": 45.0, "curl": 0.0045, "pringle": 0.002,
              "shift_x": 22.0, "shift_y": -25.0, "sleeve": "bare"}
        for fov in (48.0, 60.0, 70.0):
            r = render_batch(make_cards(1), seed=1, device="cpu", size=SIZE, level=0.0, overrides={**ov, "fov": fov})
            m = r.meta[0]
            pose = G.Pose.make(**{k: [m[k]] for k in Rn.POSE_KEYS})
            gx, gy, on = G.card_grid(224)
            self.assertEqual(int(G.facing_failures(pose, gx[on], gy[on])[0]), 0, m)
            self.assertEqual(int(G.facing_failures(pose, gx[on], gy[on], orthographic=True)[0]), 0)
            self.assertEqual((m["curl"], m["pringle"]), (0.0045, 0.002))   # no damping was needed here
            H, W = SIZE
            cm = r.crop_map[0]
            self.assertTrue(((cm[..., 0] >= 0) & (cm[..., 0] <= W - 1) & (cm[..., 1] >= 0) & (cm[..., 1] <= H - 1)).all())
        # A bend no distance can show from the front is damped until it can be.
        q = Rn.sample_params(np.random.default_rng(0), 1.0, SIZE, 2.0, False,
                             {**ov, "pitch": -75.0, "yaw": -55.0, "curl": 0.02})
        self.assertLess(abs(q["curl"]), 0.02)
        self.assertEqual(Rn.facing_failures(q), 0)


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

    def test_an_hdri_is_processed_once_and_turned_on_the_host(self):
        from pbr import lighting as Lt
        with tempfile.TemporaryDirectory() as d:
            eq = np.full((64, 128, 3), 0.2, np.float32)
            eq[20:26, 30:36] = [80.0, 60.0, 30.0]                # one lamp, 45 degrees up
            path = str(Path(d) / "lamp.hdr")
            self.assertTrue(cv2.imwrite(path, eq[..., ::-1]))
            real = Lt._hdri_keys
            with mock.patch.object(Lt, "_hdri_keys", side_effect=real) as found:
                a = Lt.hdri_environment([path, path, path], "cpu", turns=[0.0, 1.0, 2.5], gains=[1.0, 1.0, 2.0])
                Lt.hdri_environment([path], "cpu", turns=[0.3])
            self.assertEqual(found.call_count, 1)
            dirs, omega = Lt.map_dirs(Lt.MAP_SIZE, "cpu")
            t_eq = torch.as_tensor(np.ascontiguousarray(eq), device="cpu").permute(2, 0, 1)[None]
            direct_keys = Lt._hdri_keys(Lt._turned(t_eq, dirs, 1.0), dirs, omega, 6)
        np.testing.assert_allclose(a.key_dir[1, 0].numpy(), direct_keys[0][0], atol=0.05)
        np.testing.assert_allclose(a.key_rgb[2, 0].numpy(), 2 * a.key_rgb[0, 0].numpy(), rtol=1e-5)
        self.assertTrue(torch.isfinite(a.maps).all() and torch.isfinite(a.sh).all())

    def test_hdri_room_cache_resolves_unindexed_cuda_device(self):
        from pbr import lighting as Lt
        with tempfile.TemporaryDirectory() as d:
            eq = np.full((16, 32, 3), 0.3, np.float32)
            path = str(Path(d) / "gpu.hdr")
            self.assertTrue(cv2.imwrite(path, eq[..., ::-1]))
            uploaded = []
            real_as_tensor = Lt.torch.as_tensor

            def fake_as_tensor(arr, device=None):
                uploaded.append(str(device))
                return real_as_tensor(arr, device="cpu")

            Lt._HDRI_ROOMS.clear()
            with mock.patch.object(Lt.torch.cuda, "current_device", side_effect=[0, 1]), \
                 mock.patch.object(Lt.torch, "as_tensor", side_effect=fake_as_tensor), \
                 mock.patch.object(Lt, "map_dirs", return_value=Lt.map_dirs(32, "cpu")):
                Lt._hdri_room(path, "cuda", 32, 6)
                Lt._hdri_room(path, "cuda", 32, 6)
            Lt._HDRI_ROOMS.clear()
            self.assertEqual(uploaded, ["cuda:0", "cuda:1"])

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

    def test_chunk_size_never_changes_a_picture(self):
        """Piles, the card across and binder pockets show the same cards whatever the chunking, and the
        pixels are the same too, on every backend this machine has (CPU, and CUDA or MPS)."""
        cards = make_cards(4)
        for dev in devices():
            for bg in ("playmat", "binder"):
                ov = [{"background": bg, "pile_count": 3, "pile_over": k % 2 == 0, "finger": False} for k in range(4)]
                a = render_batch(cards, seed=8, device=dev, size=SIZE, overrides=ov, chunk=1)
                b = render_batch(cards, seed=8, device=dev, size=SIZE, overrides=ov, chunk=4)
                msg = f"{dev.type} {bg}"
                np.testing.assert_array_equal(a.scene, b.scene, err_msg=msg)
                np.testing.assert_array_equal(a.crop, b.crop, err_msg=msg)
                np.testing.assert_array_equal(a.card_quad, b.card_quad, err_msg=msg)
                self.assertEqual(a.meta, b.meta)

    def test_rendering_a_subset_by_id_matches_the_whole_run(self):
        cards = make_cards(4)
        ov = [{"background": "binder", "pile_count": 3, "pile_over": True, "finger": False}] * 4
        whole = render_batch(cards, seed=8, device="cpu", size=SIZE, overrides=ov)
        part = render_batch(cards, seed=8, device="cpu", size=SIZE, overrides=ov[:2], ids=[3, 1])
        np.testing.assert_array_equal(part.scene, whole.scene[[3, 1]])
        np.testing.assert_array_equal(part.crop, whole.crop[[3, 1]])
        with self.assertRaises(ValueError):
            render_batch(cards, seed=8, device="cpu", size=SIZE, ids=[4])

    def test_impossible_fit_raises(self):
        with self.assertRaises(ValueError):
            render_batch(make_cards(1), seed=1, device="cpu", size=SIZE, overrides={**CLEAN, "pitch": 100.0})

    def test_pick_device(self):
        self.assertIn(pick_device().type, {"cpu", "cuda", "mps"})
        self.assertEqual(pick_device("cpu").type, "cpu")
        self.assertTrue(math.isfinite(G.fit_pose(0.5, 60, 800, 600)))


@unittest.skipUnless(HAVE, "needs torch, numpy and OpenCV")
class Crops(unittest.TestCase):
    def test_a_turned_card_at_full_fill_stays_in_frame(self):
        """fill 0.88 at roll 45: the camera backs off until every corner (and the crop) is in frame."""
        H, W = SIZE
        for sleeve in ("bare", "matte"):
            ov = {**CLEAN, "fill": 0.88, "roll": 45.0, "pitch": 0.0, "yaw": 0.0, "shift_x": 0.0, "shift_y": 0.0,
                  "sleeve": sleeve, "curl": 0.0, "pringle": 0.0}
            r = render_batch(make_cards(1), seed=1, device="cpu", size=SIZE, level=0.0, overrides=ov)
            for q in (r.card_quad[0], r.sleeve_quad[0]):
                self.assertTrue(((q[:, 0] >= 0) & (q[:, 0] <= W - 1) & (q[:, 1] >= 0) & (q[:, 1] <= H - 1)).all(), (sleeve, q))
            m = r.crop_map[0]
            self.assertTrue(((m[..., 0] >= 0) & (m[..., 0] <= W - 1) & (m[..., 1] >= 0) & (m[..., 1] <= H - 1)).all())
            self.assertGreater(r.crop[0].reshape(-1, 3).max(1).min(), 0)  # no black fill from outside the frame
        # A fixed distance is the caller's: it is not moved.
        r = render_batch(make_cards(1), seed=1, device="cpu", size=SIZE, level=0.0,
                         overrides={**CLEAN, "fill": 0.88, "roll": 45.0, "distance": 123.0})
        self.assertEqual(r.meta[0]["distance"], 123.0)

    def test_a_curled_card_loses_no_printed_pixel(self):
        """The surface crop samples every pixel the printed face covers; the corner homography doesn't."""
        H, W = 320, 240
        ov = {**CLEAN, "sleeve": "bare", "foil": "surge", "curl": 0.0045, "pitch": 35.0, "yaw": 20.0, "roll": 10.0,
              "fill": 0.75, "shift_x": 0.0, "shift_y": 0.0}
        cards = make_cards(1)
        r = render_batch(cards, seed=3, device="cpu", size=(H, W), level=0.0, overrides=ov, return_alpha=True)
        q = render_batch(cards, seed=3, device="cpu", size=(H, W), level=0.0, overrides=ov, crop_mode="quad")
        np.testing.assert_array_equal(r.scene, q.scene)
        alpha = r.card_alpha[0] > 0.5

        def lost(poly):
            mask = np.zeros((H, W), np.uint8)
            cv2.fillPoly(mask, [np.round(poly * 16).astype(np.int32)], 1, cv2.LINE_8, 4)
            mask = cv2.dilate(mask, np.ones((3, 3), np.uint8))
            return int((alpha & (mask == 0)).sum())
        m = r.crop_map[0]
        ring = np.concatenate([m[0, :], m[:, -1], m[-1, ::-1], m[::-1, 0]])
        self.assertEqual(lost(ring), 0)
        self.assertGreater(lost(r.card_quad[0]), 20)   # what the homography would have cut off
        # The crop's middle is the same print either way; its edges differ where the card bows.
        self.assertEqual(r.crop.shape, q.crop.shape)

    def test_crop_mode_is_checked(self):
        with self.assertRaises(ValueError):
            render_batch(make_cards(1), seed=1, device="cpu", size=SIZE, crop_mode="nope")


class _Counting(list):
    """A card list that records which items are read."""
    def __init__(self, items):
        super().__init__(items)
        self.reads = []

    def __getitem__(self, k):
        self.reads.append(k)
        return list.__getitem__(self, k)


@unittest.skipUnless(HAVE, "needs torch, numpy and OpenCV")
class Streaming(unittest.TestCase):
    def test_a_chunk_holds_only_the_cards_it_shows(self):
        B, chunk = 10, 2
        cards = _Counting(make_cards(B))
        ov = [{**CLEAN, "pile_count": 1, "background": "paper", "foil": "textured" if k == 3 else "none"} for k in range(B)]
        uploads, embossed = [], []
        real_prepare, real_emboss = Rn.prepare_cards, M.emboss_from
        with mock.patch.object(Rn, "prepare_cards", side_effect=lambda c, d, *a, **k: uploads.append(len(c)) or real_prepare(c, d, *a, **k)), \
             mock.patch.object(Rn.M, "emboss_from", side_effect=lambda t: embossed.append(t.shape[0]) or real_emboss(t)):
            r = render_batch(cards, seed=4, device="cpu", size=SIZE, overrides=ov, chunk=chunk)
        self.assertEqual(len(uploads), B // chunk)
        self.assertLessEqual(max(uploads), chunk + 1)      # its own cards and the next one, in its pile
        self.assertEqual(embossed, [1])                    # the one textured foil
        self.assertLessEqual(len(cards.reads), B + 1)      # each card decoded about once, not per chunk
        whole = render_batch(make_cards(B), seed=4, device="cpu", size=SIZE, overrides=ov, chunk=B)
        np.testing.assert_array_equal(r.scene, whole.scene)

    def test_paths_and_a_tensor_stream_too(self):
        cards = make_cards(3)
        with tempfile.TemporaryDirectory() as d:
            paths = []
            for k, c in enumerate(cards):
                paths.append(Path(d) / f"c{k}.png")
                cv2.imwrite(str(paths[-1]), cv2.cvtColor(c, cv2.COLOR_RGB2BGR))
            a = render_batch(paths, seed=6, device="cpu", size=SIZE, overrides=CLEAN, chunk=1)
        b = render_batch(cards, seed=6, device="cpu", size=SIZE, overrides=CLEAN, chunk=2)
        np.testing.assert_array_equal(a.scene, b.scene)
        t = torch.as_tensor(np.stack(cards)).permute(0, 3, 1, 2).float() / 255
        c = render_batch(t, seed=6, device="cpu", size=SIZE, overrides=CLEAN, chunk=2)
        self.assertEqual(c.scene.shape, b.scene.shape)


@unittest.skipUnless(HAVE, "needs torch, numpy and OpenCV")
class Dataset(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.d = Path(self.tmp.name)
        self.cards = []
        for k, c in enumerate(make_cards(4)):
            self.cards.append(str(self.d / f"card{k}.png"))
            cv2.imwrite(self.cards[-1], cv2.cvtColor(c, cv2.COLOR_RGB2BGR))
        self.out = self.d / "out"

    def tearDown(self):
        self.tmp.cleanup()

    def run_cli(self, *extra, count=2, cards=2):
        Rn.main([*self.cards[:cards], "--out", str(self.out), "--count", str(count), "--size", "64x48",
                 "--work-scale", "1", "--level", "0", "--device", "cpu", "--seed", "5", *extra])

    def rows(self):
        return [json.loads(line) for line in (self.out / "labels.jsonl").read_text().splitlines()]

    def test_refuses_a_populated_folder_then_overwrites_it(self):
        self.run_cli()
        self.assertEqual([r["id"] for r in self.rows()], [0, 1])
        with self.assertRaises(SystemExit):
            self.run_cli()
        self.assertEqual([r["id"] for r in self.rows()], [0, 1])       # untouched
        (self.out / "scene_000007.jpg").write_bytes(b"stale")
        (self.out / ".pbr_tmp_x1y2.jpg").write_bytes(b"partial")
        theirs = {"scene_reference.jpg": b"mine", ".unrelated.tmp.jpg": b"also mine", "crop_7.jpg": b"keep",
                  "notes.txt": b"keep", "scene_000001.jpg.bak": b"keep"}
        for name, data in theirs.items():
            (self.out / name).write_bytes(data)
        self.run_cli("--overwrite", count=1)
        self.assertEqual([r["id"] for r in self.rows()], [0])
        self.assertEqual(sorted(p.name for p in self.out.iterdir()),
                         sorted(["crop_000000.jpg", "dataset.json", "labels.jsonl", "scene_000000.jpg", *theirs]))
        for name, data in theirs.items():                               # what we didn't write, untouched
            self.assertEqual((self.out / name).read_bytes(), data)
        with self.assertRaises(SystemExit):
            self.run_cli("--overwrite", "--resume")

    def test_refuses_manifest_symlink(self):
        target = self.d / "outside.txt"
        target.write_bytes(b"precious")
        self.out.mkdir(parents=True, exist_ok=True)
        (self.out / "labels.jsonl").symlink_to(target)
        for flag in ("--overwrite", "--resume"):
            with self.assertRaises(SystemExit):
                self.run_cli(flag, count=1)
            self.assertEqual(target.read_bytes(), b"precious")
            self.assertTrue((self.out / "labels.jsonl").is_symlink())

    def test_resume_rejects_mismatched_dataset_without_rewriting_manifest(self):
        self.run_cli(count=4)
        before = (self.out / "labels.jsonl").read_bytes()
        for bad in (
            ("--resume",),                              # count=2 (default in run_cli) != 4
            ("--resume", "--set", "foil=surge"),        # changed overrides
        ):
            with self.assertRaises(SystemExit):
                self.run_cli(*bad, count=6 if bad == ("--resume",) else 4)
            self.assertEqual((self.out / "labels.jsonl").read_bytes(), before)
        with self.assertRaises(SystemExit):
            self.run_cli("--resume", count=4, cards=3)  # changed card list
        self.assertEqual((self.out / "labels.jsonl").read_bytes(), before)
        with mock.patch.object(Rn, "pick_device", return_value=torch.device("mps")), self.assertRaises(SystemExit):
            self.run_cli("--resume", count=4)           # changed rendering backend
        self.assertEqual((self.out / "labels.jsonl").read_bytes(), before)

    def test_overwrite_refuses_unrelated_dataset_json(self):
        self.out.mkdir(parents=True, exist_ok=True)
        (self.out / "dataset.json").write_bytes(b'{"project": "unrelated"}\n')
        (self.out / "scene_000000.jpg").write_bytes(b"keep")
        with self.assertRaises(SystemExit):
            self.run_cli("--overwrite", count=1)
        self.assertEqual((self.out / "dataset.json").read_bytes(), b'{"project": "unrelated"}\n')
        self.assertEqual((self.out / "scene_000000.jpg").read_bytes(), b"keep")

    def test_resume_recovers_after_interrupted_initial_spec_write(self):
        self.out.mkdir(parents=True, exist_ok=True)
        (self.out / ".pbr_tmp_crash01.json").write_bytes(b'{"partial": ')
        (self.out / "notes.txt").write_bytes(b"keep")
        self.run_cli("--resume", count=2)
        self.assertEqual([r["id"] for r in self.rows()], [0, 1])
        self.assertFalse(list(self.out.glob(".pbr_tmp_*")))
        self.assertEqual((self.out / "notes.txt").read_bytes(), b"keep")

    def test_resume_keeps_valid_rows_and_fills_the_gaps(self):
        self.run_cli(count=4)
        full = {r["id"]: r for r in self.rows()}
        lines = (self.out / "labels.jsonl").read_text().splitlines()
        # A crash: row 1 was never written, row 2's line is torn, row 3 omitted, an orphan temp file is left behind.
        (self.out / "labels.jsonl").write_text(lines[0] + "\n" + lines[2][:40])
        (self.out / ".pbr_tmp_ab12cd.jpg").write_bytes(b"partial")
        (self.out / ".pbr_tmp_ef34gh.jsonl").write_bytes(b"partial")
        (self.out / ".unrelated.tmp.jpg").write_bytes(b"not ours")
        (self.out / "scene_reference.jpg").write_bytes(b"not ours either")
        self.run_cli("--resume", count=4)
        rows = self.rows()
        ids = [r["id"] for r in rows]
        self.assertEqual(sorted(ids), [0, 1, 2, 3])
        self.assertEqual(len(ids), len(set(ids)))
        for r in rows:
            self.assertTrue((self.out / f"scene_{r['id']:06d}.jpg").is_file())
            if r["id"] in full:
                self.assertEqual(r["meta"], full[r["id"]]["meta"])    # the same capture as an unbroken run
        self.assertFalse(list(self.out.glob(".pbr_tmp_*")))
        self.assertEqual((self.out / ".unrelated.tmp.jpg").read_bytes(), b"not ours")
        self.assertEqual((self.out / "scene_reference.jpg").read_bytes(), b"not ours either")

    def test_a_resumed_capture_is_byte_identical_to_the_unbroken_one(self):
        """Four distinct cards, binder pages and piles: a capture's neighbours come from the whole dataset,
        so the captures a resume renders (in a different batching) are the same bytes."""
        sets = ["--set", "background=binder", "--set", "pile_count=3", "--set", "pile_over=true",
                "--set", "finger=false"]
        self.run_cli(*sets, "--batch", "8", count=6, cards=4)
        full = {p.name: p.read_bytes() for p in self.out.glob("*_0000*.jpg")}
        self.assertEqual(len(full), 12)
        lines = (self.out / "labels.jsonl").read_text().splitlines()
        keep = [ln for ln in lines if json.loads(ln)["id"] in (0, 2, 5)]
        (self.out / "labels.jsonl").write_text("\n".join(keep) + "\n")
        for k in (1, 3, 4):
            (self.out / f"scene_{k:06d}.jpg").unlink()
        self.run_cli(*sets, "--resume", "--batch", "2", count=6, cards=4)
        self.assertEqual(sorted(r["id"] for r in self.rows()), list(range(6)))
        for name, data in full.items():
            self.assertEqual((self.out / name).read_bytes(), data, name)
        # The pile and the binder really do show other cards: a scene differs from the same seed alone.
        alone = render_batch(self.cards[:1], seeds=[5 * 1_000_003 + 3], device="cpu", size=(64, 48),
                             work_scale=1, level=0, overrides={"background": "binder", "pile_count": 3,
                                                               "pile_over": True, "finger": False})
        piled = render_batch([self.cards[k % 4] for k in range(6)], ids=[3], seeds=[5 * 1_000_003 + 3],
                             device="cpu", size=(64, 48), work_scale=1, level=0,
                             overrides={"background": "binder", "pile_count": 3, "pile_over": True, "finger": False})
        self.assertGreater(np.abs(alone.scene.astype(int) - piled.scene.astype(int)).mean(), 1.0)

    def test_a_failed_write_adds_no_row(self):
        with mock.patch.object(Rn.cv2, "imwrite", return_value=False):
            with self.assertRaises(RuntimeError):
                self.run_cli()
        self.assertEqual((self.out / "labels.jsonl").read_text(), "")
        self.assertFalse(list(self.out.glob("*.jpg")) + list(self.out.glob(".pbr_tmp_*")))


if __name__ == "__main__":
    unittest.main()
