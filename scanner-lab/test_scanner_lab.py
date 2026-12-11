"""Checks on the scanner lab's scripts that need no model, data or third-party package.
Run from any directory: python3 -m unittest discover -s scanner-lab -p 'test_*.py'"""
import ast
import os
import re
import sys
import unittest
from pathlib import Path

LAB = Path(__file__).resolve().parent
SCRIPTS = sorted(p for p in LAB.glob("*.py") if p.name != Path(__file__).name)
# The v2 lab (whole-card models, LiteRT export) has its own imports (torch, litert-torch, ai-edge-quantizer).
V2_SCRIPTS = sorted((LAB / "v2").glob("*.py"))
# Import names to the requirements.txt distributions that provide them.
THIRD_PARTY = {"numpy": "numpy", "cv2": "opencv-python-headless", "onnx": "onnx", "onnxruntime": "onnxruntime",
               "torch": "torch", "torchvision": "torchvision"}


def imports(path):
    names = set()
    for node in ast.walk(ast.parse(path.read_text(), str(path))):
        if isinstance(node, ast.Import):
            names |= {a.name.split(".")[0] for a in node.names}
        elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
            names.add(node.module.split(".")[0])
    return names


class ScannerLab(unittest.TestCase):
    def test_every_script_compiles(self):
        self.assertTrue(SCRIPTS and V2_SCRIPTS)
        for path in SCRIPTS + V2_SCRIPTS:
            with self.subTest(path.name):
                compile(path.read_text(), str(path), "exec")

    def test_imports_are_the_lab_the_standard_library_or_requirements(self):
        local = {p.stem for p in SCRIPTS}
        required = {re.split(r"[=<>~ ]", line, maxsplit=1)[0].lower()
                    for line in (LAB / "requirements.txt").read_text().splitlines() if line and not line.startswith("#")}
        for path in SCRIPTS:
            for name in imports(path):
                with self.subTest(script=path.name, module=name):
                    if name in local or name in sys.stdlib_module_names:
                        continue
                    # Anything else must be a listed package, never CollectorVision (AGPL) or
                    # its benchmark (cv_bench.py), which stay out of this repository.
                    self.assertIn(name, THIRD_PARTY, f"{path.name} imports {name}")
                    self.assertIn(THIRD_PARTY[name], required)

    def test_no_collectorvision_and_no_machine_paths(self):
        for path in sorted(LAB.iterdir()) + V2_SCRIPTS:
            if path.is_file() and path.suffix in {".py", ".sh", ".md", ".txt"} and path.name != Path(__file__).name:
                text = path.read_text()
                with self.subTest(path.name):
                    self.assertNotRegex(text.lower(), r"import\s+collectorvision|from\s+collectorvision|cv_bench")
                    self.assertNotRegex(text, r"/Users/|/home/[a-z]|\.agent-tasks")

    @unittest.skipUnless(__import__("importlib.util").util.find_spec("numpy"), "numpy is not installed")
    def test_a_v2_gallery_survives_the_ygv2_round_trip(self):
        import tempfile
        import numpy as np
        sys.path.insert(0, str(LAB / "v2"))
        try:
            gallery = __import__("gallery")
        finally:
            sys.path.remove(str(LAB / "v2"))
        G = np.random.default_rng(1).normal(size=(5, 256)).astype(np.float32)
        G /= np.linalg.norm(G, axis=1, keepdims=True)
        pen = np.linspace(-0.01, 0.02, 5).astype(np.float32)
        rows = [[f"id{i}", f"Card {i}", "abc", str(i), f"ill{i}", "normal", 1] for i in range(5)]
        with tempfile.TemporaryDirectory() as d:
            gallery.write_ygv2(os.path.join(d, "g.ygv2"), rows, G, pen, 0.5)
            head, q, scale, got = gallery.read_ygv2(os.path.join(d, "g.ygv2"))
        self.assertEqual((head["count"], head["dim"], head["rows"]), (5, 256, rows))
        np.testing.assert_allclose(got, pen)
        back = q.astype(np.float32) * scale[:, None]
        self.assertGreater(((back * G).sum(1) / np.linalg.norm(back, axis=1)).min(), 0.999)

    def test_the_corpus_pull_script_parses(self):
        import subprocess
        subprocess.run(["sh", "-n", str(LAB / "corpus_pull.sh")], check=True)

    def test_a_pulled_export_merges_one_line_per_photo_the_newest(self):
        import json
        import tempfile
        sys.path.insert(0, str(LAB))
        from corpus_merge import merge
        with tempfile.TemporaryDirectory() as dest, tempfile.TemporaryDirectory() as incoming:
            Path(dest, "a.jpg").write_bytes(b"old a")
            Path(dest, "manifest.jsonl").write_text(json.dumps({"id": "a", "kind": "wrong", "created_at": "2026-11-22T01:00:00Z"}) + "\n")
            lines = [{"id": "a", "kind": "corrected", "label_name": "Westvale Abbey", "created_at": "2026-11-22T01:00:00Z"},
                     {"id": "b", "kind": "unconfirmed", "created_at": "2026-11-22T02:00:00Z"}]
            Path(incoming, "manifest.jsonl").write_text("".join(json.dumps(r) + "\n" for r in lines))
            for name in ["a.jpg", "b.jpg", "b.card.jpg", "b.strip.jpg", "notes.txt"]:
                Path(incoming, name).write_bytes(name.encode())
            # c was deleted on the server since the last pull: it isn't shared any more.
            Path(dest, "manifest.jsonl").write_text(Path(dest, "manifest.jsonl").read_text() + json.dumps({"id": "c", "kind": "added"}) + "\n")
            Path(dest, "c.jpg").write_bytes(b"c")
            Path(dest, "c.card.jpg").write_bytes(b"c")
            Path(incoming, "shared_ids.txt").write_text("a\nb\n")
            new, updated, removed, total, kinds = merge(dest, incoming)
            self.assertEqual((new, updated, removed, total), (1, 1, 1, 2))
            self.assertEqual(kinds, {"corrected": 1, "unconfirmed": 1})
            rows = [json.loads(line) for line in Path(dest, "manifest.jsonl").read_text().splitlines()]
            self.assertEqual([(r["id"], r["kind"]) for r in rows], [("a", "corrected"), ("b", "unconfirmed")])
            self.assertEqual(Path(dest, "a.jpg").read_bytes(), b"a.jpg")
            self.assertTrue(Path(dest, "b.card.jpg").exists())
            self.assertFalse(Path(dest, "c.jpg").exists() or Path(dest, "c.card.jpg").exists())
            # Only what the export writes is moved.
            self.assertFalse(Path(dest, "notes.txt").exists())

    def test_an_export_cut_short_is_refused_and_nothing_merged(self):
        import json
        import tempfile
        sys.path.insert(0, str(LAB))
        from corpus_merge import merge
        with tempfile.TemporaryDirectory() as dest, tempfile.TemporaryDirectory() as incoming:
            row = {"id": "a", "kind": "added", "crops": [{"name": "card", "file": "a.card.jpg"}]}
            Path(incoming, "manifest.jsonl").write_text(json.dumps(row) + "\n")
            Path(incoming, "a.jpg").write_bytes(b"a")
            Path(incoming, "shared_ids.txt").write_text("a\n")
            with self.assertRaises(SystemExit):
                merge(dest, incoming)
            self.assertEqual(sorted(os.listdir(dest)), [])
            # Every file there, but no list of what the server still shares: refused too.
            Path(incoming, "a.card.jpg").write_bytes(b"a")
            Path(incoming, "shared_ids.txt").unlink()
            with self.assertRaises(SystemExit):
                merge(dest, incoming)
            self.assertEqual(sorted(os.listdir(dest)), [])

    @unittest.skipUnless(
        __import__("importlib.util").util.find_spec("numpy") and __import__("importlib.util").util.find_spec("cv2"),
        "numpy/cv2 not installed",
    )
    def test_eval_private_path_never_collides(self):
        sys.path.insert(0, str(LAB / "v2"))
        try:
            ev = __import__("eval")
        finally:
            sys.path.remove(str(LAB / "v2"))
        self.assertEqual(ev.private_path("/tmp/out.json"), "/tmp/out.private.json")
        self.assertEqual(ev.private_path("/tmp/out"), "/tmp/out.private.json")
        self.assertEqual(ev.private_path("/tmp/dir.json/report"), "/tmp/dir.json/report.private.json")
        self.assertNotEqual(os.path.abspath(ev.private_path("/tmp/out")), os.path.abspath("/tmp/out"))

    @unittest.skipUnless(
        all(__import__("importlib.util").util.find_spec(m) for m in ("torch", "numpy", "cv2")),
        "torch/numpy/cv2 not installed",
    )
    def test_v2_items_frame_mix_only_samples_allowed_donors(self):
        import cv2
        import numpy as np
        import tempfile
        sys.path.insert(0, str(LAB / "v2"))
        try:
            train_mod = __import__("train")
            aug_mod = __import__("aug")
        finally:
            sys.path.remove(str(LAB / "v2"))
        with tempfile.TemporaryDirectory() as d:
            p0 = os.path.join(d, "train.png")
            p1 = os.path.join(d, "excluded.png")
            cv2.imwrite(p0, np.full((64, 64, 3), 20, np.uint8))
            cv2.imwrite(p1, np.full((64, 64, 3), 240, np.uint8))
            rows = [{"image": p0}, {"image": p1}]
            seen_others = []
            orig_quick = aug_mod.quick_item
            def spy(card, rng, bg=None, other=None):
                seen_others.append(None if other is None else int(other[0, 0, 0]))
                return orig_quick(card, rng, bg, other)
            aug_mod.quick_item = spy
            try:
                ds = train_mod.Items(rows, [(0, 0)] * 40, [], [], [p0], 123, donor_rows=np.array([0]))
                for idx in range(len(ds)):
                    ds[idx]
            finally:
                aug_mod.quick_item = orig_quick
            self.assertIn(20, seen_others)
            self.assertNotIn(240, seen_others)

    @unittest.skipUnless(
        all(__import__("importlib.util").util.find_spec(m) for m in ("torch", "numpy")),
        "torch/numpy not installed",
    )
    def test_v2_export_exits_nonzero_after_writing_failed_parity_report(self):
        import json
        import tempfile
        sys.path.insert(0, str(LAB / "v2"))
        try:
            export_mod = __import__("export")
        finally:
            sys.path.remove(str(LAB / "v2"))
        orig = (export_mod.load_net, export_mod.samples, export_mod.export_onnx, export_mod.parity, sys.argv)
        with tempfile.TemporaryDirectory() as d:
            out = os.path.join(d, "model")
            export_mod.load_net = lambda *_: object()
            export_mod.samples = lambda *a, **k: None
            export_mod.export_onnx = lambda *a, **k: ["Conv"]
            export_mod.parity = lambda *a, **k: {"file": "model.onnx", "bytes": 1, "min_cosine": 0.5, "mean_cosine": 0.5, "max_norm_err": 0.0, "floor": 0.99, "pass": False}
            sys.argv = ["export.py", "ckpt.pt", out, "--onnx"]
            try:
                with self.assertRaises(SystemExit) as cm:
                    export_mod.main()
                self.assertEqual(cm.exception.code, 1)
                self.assertFalse(json.loads(Path(out + ".parity.json").read_text())["onnx"]["pass"])
                # An invocation whose own requested format passes exits 0 even if another stored format failed earlier.
                Path(out + ".parity.json").write_text(json.dumps({"tflite_fp16": {"pass": False}}))
                export_mod.parity = lambda *a, **k: {"file": "model.onnx", "bytes": 1, "min_cosine": 1.0, "mean_cosine": 1.0, "max_norm_err": 0.0, "floor": 0.99, "pass": True}
                sys.argv = ["export.py", "ckpt.pt", out, "--onnx"]
                export_mod.main()
                saved = json.loads(Path(out + ".parity.json").read_text())
                self.assertTrue(saved["onnx"]["pass"])
                self.assertFalse(saved["tflite_fp16"]["pass"])
            finally:
                export_mod.load_net, export_mod.samples, export_mod.export_onnx, export_mod.parity, sys.argv = orig

    @unittest.skipUnless(
        all(__import__("importlib.util").util.find_spec(m) for m in ("torch", "numpy", "cv2")),
        "torch/numpy/cv2 not installed",
    )
    def test_v2_export_calibration_excludes_holdout_artworks_and_names(self):
        import cv2
        import json
        import numpy as np
        import tempfile
        sys.path.insert(0, str(LAB / "v2"))
        try:
            export_mod = __import__("export")
            aug_mod = __import__("aug")
            common_mod = __import__("common")
        finally:
            sys.path.remove(str(LAB / "v2"))
        hold_ill = next(f"ill-{i}" for i in range(1000) if common_mod.synth_holdout({"id": "h", "illustration_id": f"ill-{i}"}))
        ok_ills = [ill for ill in (f"ill-{k}" for k in range(1000)) if not common_mod.synth_holdout({"id": "ok", "illustration_id": ill})][:4]
        with tempfile.TemporaryDirectory() as d:
            p_hold = os.path.join(d, "hold.png")
            p_ill = os.path.join(d, "ill.png")
            p_name = os.path.join(d, "name.png")
            p_ok0 = os.path.join(d, "ok0.png")
            p_ok1 = os.path.join(d, "ok1.png")
            for p, val in ((p_hold, 10), (p_ill, 20), (p_name, 30), (p_ok0, 40), (p_ok1, 50)):
                cv2.imwrite(p, np.full((64, 64, 3), val, np.uint8))
            ex_path = os.path.join(d, "exclude.json")
            Path(ex_path).write_text(json.dumps({"illustration_ids": [ok_ills[0]], "names": ["Real Photo Card"]}))
            fake_rows = [
                {"id": "h", "illustration_id": hold_ill, "name": "Synth Card", "image": p_hold},
                {"id": "t0", "illustration_id": ok_ills[0], "name": "Other Card", "image": p_ill},
                {"id": "t1", "illustration_id": ok_ills[1], "name": "Real Photo Card // Back", "image": p_name},
                {"id": "t2", "illustration_id": ok_ills[2], "name": "Allowed Card A", "image": p_ok0},
                {"id": "t3", "illustration_id": ok_ills[3], "name": "Allowed Card B", "image": p_ok1},
            ]
            seen = []
            orig_read = aug_mod.read_rgb
            orig_rows = export_mod.gallery_rows
            def spy_read(path):
                seen.append(path)
                return orig_read(path)
            aug_mod.read_rgb = spy_read
            export_mod.gallery_rows = lambda: fake_rows
            try:
                batch = export_mod.samples(n=2, seed=1, train=True, exclude=ex_path)
            finally:
                aug_mod.read_rgb = orig_read
                export_mod.gallery_rows = orig_rows
            self.assertEqual(batch.shape, (2, 224, 224, 3))
            self.assertEqual(set(seen), {p_ok0, p_ok1})

    @unittest.skipUnless(
        all(__import__("importlib.util").util.find_spec(m) for m in ("torch", "torchvision", "numpy", "cv2")),
        "torch/torchvision/numpy/cv2 not installed",
    )
    def test_v2_corners_export_exits_nonzero_on_parity_failure(self):
        sys.path.insert(0, str(LAB / "v2"))
        try:
            ce = __import__("corners_export_v2")
        finally:
            sys.path.remove(str(LAB / "v2"))
        ce.check_parity_exit({"onnx": {"pass": True}, "tflite_fp16": {"pass": True}, "tflite_int8": {"pass": True}})
        with self.assertRaises(SystemExit) as cm:
            ce.check_parity_exit({"onnx": {"pass": True}, "tflite_fp16": {"pass": False}, "tflite_int8": {"pass": True}})
        self.assertEqual(cm.exception.code, 1)

    @unittest.skipUnless(
        all(__import__("importlib.util").util.find_spec(m) for m in ("torch", "numpy")),
        "torch/numpy not installed",
    )
    def test_v2_export_rejects_missing_explicit_exclude_file(self):
        import tempfile
        sys.path.insert(0, str(LAB / "v2"))
        try:
            export_mod = __import__("export")
        finally:
            sys.path.remove(str(LAB / "v2"))
        orig = (export_mod.load_net, export_mod.samples, sys.argv)
        called = False
        def fail_if_called(*a, **k):
            nonlocal called
            called = True
        with tempfile.TemporaryDirectory() as d:
            missing = os.path.join(d, "missing-exclude.json")
            export_mod.load_net = lambda *_: object()
            export_mod.samples = fail_if_called
            sys.argv = ["export.py", "ckpt.pt", os.path.join(d, "model"), "--int8", "--exclude", missing]
            try:
                with self.assertRaises(SystemExit) as cm:
                    export_mod.main()
            finally:
                export_mod.load_net, export_mod.samples, sys.argv = orig
            self.assertEqual(cm.exception.code, 2)
            self.assertFalse(called)

    @unittest.skipUnless(
        all(__import__("importlib.util").util.find_spec(m) for m in ("torch", "numpy")),
        "torch/numpy not installed",
    )
    def test_v2_warp_whole_zeroes_degenerate_and_singular_quads(self):
        import numpy as np
        sys.path.insert(0, str(LAB / "v2"))
        try:
            common_mod = __import__("common")
        finally:
            sys.path.remove(str(LAB / "v2"))
        white = np.full((8, 8, 3), 255, np.uint8)
        for quad in ([[1, 1], [1, 1], [1, 1], [1, 1]], [[1, 1], [1, 1], [3, 3], [1, 3]]):
            warped = common_mod.warp_whole(white, quad, side=8)
            self.assertEqual(warped.shape, (8, 8, 3))
            self.assertTrue((warped == 0).all())
            norm = common_mod.normalise(warped)
            for c in range(3):
                expected = float(-common_mod.MEAN[c] / common_mod.STD[c])
                np.testing.assert_allclose(norm[c], expected, atol=1e-6)


if __name__ == "__main__":
    unittest.main()
