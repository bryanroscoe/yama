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

    def test_chunk_size_never_changes_a_picture(self):
        """Piles, the card across and binder pockets show the same cards whatever the chunking."""
        cards = make_cards(4)
        for bg in ("playmat", "binder"):
            ov = [{"background": bg, "pile_count": 3, "pile_over": k % 2 == 0, "finger": False} for k in range(4)]
            a = render_batch(cards, seed=8, device="cpu", size=SIZE, overrides=ov, chunk=1)
            b = render_batch(cards, seed=8, device="cpu", size=SIZE, overrides=ov, chunk=4)
            np.testing.assert_array_equal(a.scene, b.scene, err_msg=bg)
            np.testing.assert_array_equal(a.crop, b.crop, err_msg=bg)
            np.testing.assert_array_equal(a.card_quad, b.card_quad)
            self.assertEqual(a.meta, b.meta)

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
        for k, c in enumerate(make_cards(2)):
            self.cards.append(str(self.d / f"card{k}.png"))
            cv2.imwrite(self.cards[-1], cv2.cvtColor(c, cv2.COLOR_RGB2BGR))
        self.out = self.d / "out"

    def tearDown(self):
        self.tmp.cleanup()

    def run_cli(self, *extra, count=2):
        Rn.main([*self.cards, "--out", str(self.out), "--count", str(count), "--size", "64x48", "--work-scale", "1",
                 "--level", "0", "--device", "cpu", "--seed", "5", *extra])

    def rows(self):
        return [json.loads(line) for line in (self.out / "labels.jsonl").read_text().splitlines()]

    def test_refuses_a_populated_folder_then_overwrites_it(self):
        self.run_cli()
        self.assertEqual([r["id"] for r in self.rows()], [0, 1])
        with self.assertRaises(SystemExit):
            self.run_cli()
        self.assertEqual([r["id"] for r in self.rows()], [0, 1])       # untouched
        (self.out / "scene_000007.jpg").write_bytes(b"stale")
        self.run_cli("--overwrite", count=1)
        self.assertEqual([r["id"] for r in self.rows()], [0])
        self.assertEqual(sorted(p.name for p in self.out.iterdir()), ["crop_000000.jpg", "labels.jsonl", "scene_000000.jpg"])
        with self.assertRaises(SystemExit):
            self.run_cli("--overwrite", "--resume")

    def test_resume_keeps_valid_rows_and_fills_the_gaps(self):
        self.run_cli(count=3)
        full = {r["id"]: r for r in self.rows()}
        lines = (self.out / "labels.jsonl").read_text().splitlines()
        # A crash: row 1 was never written, row 2's line is torn, an orphan temp file is left behind.
        (self.out / "labels.jsonl").write_text(lines[0] + "\n" + lines[2][:40])
        (self.out / ".scene_000002.tmp.jpg").write_bytes(b"partial")
        self.run_cli("--resume", count=4)
        rows = self.rows()
        ids = [r["id"] for r in rows]
        self.assertEqual(sorted(ids), [0, 1, 2, 3])
        self.assertEqual(len(ids), len(set(ids)))
        for r in rows:
            self.assertTrue((self.out / f"scene_{r['id']:06d}.jpg").is_file())
            if r["id"] in full:
                self.assertEqual(r["meta"], full[r["id"]]["meta"])    # the same capture as an unbroken run
        self.assertFalse(list(self.out.glob(".*.tmp.jpg")))

    def test_a_failed_write_adds_no_row(self):
        with mock.patch.object(Rn.cv2, "imwrite", return_value=False):
            with self.assertRaises(RuntimeError):
                self.run_cli()
        self.assertEqual((self.out / "labels.jsonl").read_text(), "")
        self.assertFalse(list(self.out.glob("*.jpg")) + list(self.out.glob(".*.tmp.jpg")))


if __name__ == "__main__":
    unittest.main()
