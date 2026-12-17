"""Unit and parity tests for scanner-lab/mpc_gallery.py."""
from __future__ import annotations

import hashlib
import importlib.util
import json
import os
import shutil
import sqlite3
import struct
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

LAB = Path(__file__).resolve().parent
sys.path.insert(0, str(LAB))
import mpc_gallery as mg  # noqa: E402


class PureStdlibMpcGalleryTests(unittest.TestCase):
    def test_classify_frame_matches_server_sql_and_avoids_retrofitter_false_positive(self):
        self.assertEqual(mg.classify_frame([], "Retrofitter Foundry"), "modern")
        self.assertEqual(mg.classify_frame([], "Retrofitter Foundry.png"), "modern")
        self.assertEqual(mg.classify_frame([], "Sol Ring (Retro Frame)"), "old")
        self.assertEqual(mg.classify_frame([], "Dark Ritual (Retro).png"), "old")
        self.assertEqual(mg.classify_frame(["Retro"], "Sol Ring"), "old")
        self.assertEqual(mg.classify_frame(["Extended-Art"], "Sol Ring"), "extended")
        self.assertEqual(mg.classify_frame(["Full Art"], "Forest"), "extended")
        self.assertEqual(mg.classify_frame([], "Arcane Signet (Borderless)"), "extended")

    def test_bleed_px_and_art_box_pixels(self):
        self.assertEqual(mg.bleed_px(630.0, 880.0), 0.0)
        # 816x1110 standard MPC 300 DPI size (~36 px bleed each side)
        b = mg.bleed_px(816.0, 1110.0)
        self.assertGreater(b, 30.0)
        self.assertLess(b, 42.0)
        x0, y0, x1, y1 = mg.art_box_pixels(816, 1110, "modern")
        self.assertGreater(x1, x0)
        self.assertGreater(y1, y0)
        ex0, _ey0, ex1, _ey1 = mg.art_box_pixels(816, 1110, "extended")
        self.assertLess(ex0, x0)
        self.assertGreater(ex1, x1)

    def test_retry_backoff_schedule_caps_and_honors_retry_after(self):
        self.assertEqual(mg.retry_backoff_seconds(1), 2.0)
        self.assertEqual(mg.retry_backoff_seconds(2), 4.0)
        self.assertEqual(mg.retry_backoff_seconds(10), 60.0)
        self.assertEqual(mg.retry_backoff_seconds(1, retry_after=12.5), 12.5)
        self.assertEqual(mg.parse_retry_after(" 15 "), 15.0)
        self.assertIsNone(mg.parse_retry_after("Thu, 01 Jan 2026"))

    def test_build_search_batches_respects_max_queries_with_split_cards(self):
        todo = [(f"Front {i} // Back {i}", 0) for i in range(250)]
        batches = mg.build_search_batches(todo, max_queries=300)
        self.assertEqual(len(batches), 2)
        for items, payload in batches:
            self.assertLessEqual(len(payload), 300)
            self.assertTrue(len(items) > 0)

    def test_ympc_binary_alignment_and_structure(self):
        # 4-byte padded empty header + minimal 1-row manual block
        import struct

        card_idx = struct.pack("<I", 0)
        offsets = struct.pack("<II", 0, 1)
        centroids = struct.pack("<" + "f" * 128, *([1.0] + [0.0] * 127))
        scale = struct.pack("<f", 1.0 / 127.0)
        penalty = struct.pack("<f", 0.02)
        q = bytes([127] + [0] * 127)
        blk = mg.IvfBlockData(
            frame=0,
            centroids_bytes=centroids,
            offsets_bytes=offsets,
            card_idx_bytes=card_idx,
            scale_bytes=scale,
            penalty_bytes=penalty,
            q_bytes=q,
            k=1,
            rows=1,
        )
        blob = mg.write_ympc_bytes(
            model="gallery-test/embed",
            dim=128,
            frame_names=["modern"],
            n_probe=1,
            cards=[["Sol Ring", "sr-id", "c21", "263"]],
            blocks=[blk],
        )
        self.assertEqual(blob[:4], b"YMPC")
        self.assertEqual(len(blob) % 4, 0)
        hlen = struct.unpack("<I", blob[4:8])[0]
        hdr = json.loads(blob[8 : 8 + hlen].decode("utf-8"))
        self.assertEqual(hdr["count"], 1)
        self.assertEqual(hdr["cards"], [["Sol Ring", "sr-id", "c21", "263"]])

        # Cross-check exact Python bytes against web/src/scanner/mpcGallery.ts when Node supports TS stripping.
        node_bin = shutil.which("node")
        ts_path = LAB.parent / "web" / "src" / "scanner" / "mpcGallery.ts"
        if node_bin and ts_path.exists():
            probe = subprocess.run([node_bin, "--help"], capture_output=True, text=True)
            if "--experimental-strip-types" not in probe.stdout:
                self.skipTest("Node does not support --experimental-strip-types")
            with tempfile.NamedTemporaryFile(suffix=".ympc") as tmp:
                tmp.write(blob)
                tmp.flush()
                script = (
                    "import fs from 'node:fs';"
                    f"import {{ readMpcGallery, searchMpcGallery }} from {json.dumps(ts_path.as_uri())};"
                    f"const g = readMpcGallery(new Uint8Array(fs.readFileSync({json.dumps(tmp.name)})));"
                    "const e = new Float32Array(128); e[0] = 1;"
                    "const hits = searchMpcGallery(g, e, ['modern'], 3);"
                    "if (hits[0]?.name !== 'Sol Ring' || Math.abs(hits[0].score - 0.98) > 0.01) {"
                    "  console.error('bad hits', hits); process.exit(2);"
                    "}"
                )
                proc = subprocess.run(
                    [node_bin, "--experimental-strip-types", "--input-type=module", "-e", script],
                    capture_output=True,
                    text=True,
                )
                self.assertEqual(proc.returncode, 0, proc.stderr)

    def test_fetch_shared_scan_samples_requires_shared_one_before_limit(self):
        db = sqlite3.connect(":memory:")
        db.row_factory = sqlite3.Row
        db.executescript(
            """
            CREATE TABLE scan_samples (
                id TEXT PRIMARY KEY, owner_id TEXT, kind TEXT, shared INTEGER,
                label_name TEXT, label_scryfall_id TEXT, quad TEXT, image BLOB, created_at TEXT
            );
            INSERT INTO scan_samples VALUES ('s1', 'u1', 'added', 0, 'Sol Ring', 'id1', '[[0,0]]', X'00', '2026-12-16T03:00:00Z');
            INSERT INTO scan_samples VALUES ('s2', 'u1', 'added', 1, 'Arcane Signet', 'id2', '[[0,0]]', X'00', '2026-12-16T02:00:00Z');
            INSERT INTO scan_samples VALUES ('s3', 'u2', 'corrected', 0, 'Black Lotus', 'id3', '[[0,0]]', X'00', '2026-12-16T01:00:00Z');
            """
        )
        rows = mg.fetch_shared_scan_samples(db, max_samples=1)
        db.close()
        self.assertEqual([r["id"] for r in rows], ["s2"])

    def test_primary_settles_mirrors_recognizer_thresholds_and_same_card_rule(self):
        # Score 0.72 >= 0.70 with distinct-card lead 0.12 >= 0.10 settles even below legacy 0.82.
        settles, best, lead = mg.primary_settles_and_best([("Sol Ring", 0.72), ("Arcane Signet", 0.60)])
        self.assertTrue(settles)
        self.assertAlmostEqual(best, 0.72)
        self.assertAlmostEqual(lead, 0.12)

        # Multiple illustrations of the same card are not rivals, falling back to lowest listed.
        settles_same, _, _ = mg.primary_settles_and_best([("Forest", 0.75), ("Forest", 0.70), ("Arcane Signet", 0.62)])
        self.assertTrue(settles_same)

        # Below 0.70 or tight distinct rival does NOT settle primary -> goes to fallback evaluation.
        self.assertFalse(mg.primary_settles_and_best([("Sol Ring", 0.69), ("Arcane Signet", 0.40)])[0])
        self.assertFalse(mg.primary_settles_and_best([("Sol Ring", 0.85), ("Mana Crypt", 0.80)])[0])

    def test_open_work_db_migrates_legacy_images_table_with_model_id(self):
        with tempfile.TemporaryDirectory() as td:
            wd = Path(td)
            legacy = sqlite3.connect(str(wd / "mpc_work.sqlite"))
            legacy.executescript(
                """
                CREATE TABLE images (
                    drive_id TEXT NOT NULL, frame TEXT NOT NULL, canonical_name TEXT NOT NULL,
                    label TEXT, source TEXT, tags TEXT, rank_in_card INTEGER NOT NULL DEFAULT 0,
                    priority INTEGER NOT NULL, vec BLOB, tries INTEGER NOT NULL DEFAULT 0,
                    error TEXT, failed_at TEXT, updated_at TEXT NOT NULL,
                    PRIMARY KEY (drive_id, frame)
                );
                """
            )
            legacy.close()
            migrated = mg.open_work_db(wd)
            cols = {r[1] for r in migrated.execute("PRAGMA table_info(images)").fetchall()}
            self.assertIn("model_id", cols)
            migrated.close()

    def test_resolve_catalog_priorities_uses_only_public_tables_and_ranks_edhrec(self):
        with tempfile.TemporaryDirectory() as td:
            dbp = Path(td) / "public.sqlite"
            db = sqlite3.connect(str(dbp))
            db.executescript(
                """
                CREATE TABLE cards (oracle_id TEXT PRIMARY KEY, name TEXT NOT NULL, layout TEXT, edhrec_rank INTEGER);
                CREATE TABLE printings (
                    scryfall_id TEXT PRIMARY KEY, oracle_id TEXT NOT NULL, lang TEXT, digital INTEGER,
                    set_type TEXT, set_code TEXT, collector_number TEXT, promo_types TEXT, border_color TEXT, released_at TEXT
                );
                INSERT INTO cards VALUES ('o1', 'Sol Ring', 'normal', 1);
                INSERT INTO cards VALUES ('o2', 'Arcane Signet', 'normal', 2);
                INSERT INTO cards VALUES ('o3', 'Colossal Dreadmaw', 'normal', NULL);
                INSERT INTO printings VALUES ('s1', 'o1', 'en', 0, 'commander', 'c21', '263', '[]', 'black', '2021-04-23');
                INSERT INTO printings VALUES ('s2', 'o2', 'en', 0, 'commander', 'cmr', '297', '[]', 'black', '2020-11-20');
                INSERT INTO printings VALUES ('s3a', 'o3', 'en', 0, 'expansion', 'm21', '176', '[]', 'black', '2020-07-03');
                INSERT INTO printings VALUES ('s3b', 'o3', 'en', 0, 'expansion', 'xln', '180', '[]', 'black', '2017-09-29');
                """
            )
            db.close()
            rows = mg.resolve_catalog_priorities(dbp, staples_limit=1, popular_limit=1)
            self.assertEqual([(r[0], r[5]) for r in rows], [("Sol Ring", 0), ("Arcane Signet", 1), ("Colossal Dreadmaw", 2)])


@unittest.skipUnless(importlib.util.find_spec("numpy") is not None, "numpy is not installed")
class NumpyMpcGalleryTests(unittest.TestCase):
    def test_scryfall_and_intra_card_dedup(self):
        import numpy as np

        rng = np.random.default_rng(7)
        base = rng.normal(size=(3, 128)).astype(np.float32)
        base /= np.linalg.norm(base, axis=1, keepdims=True)
        # v0 duplicates scry[0] (>0.99); v1 and v2 are duplicates of each other (~0.99); v3 is distinct
        v0 = base[0] + 0.01 * rng.normal(size=128).astype(np.float32)
        v1 = base[1]
        v2 = base[1] + 0.02 * rng.normal(size=128).astype(np.float32)
        v3 = base[2]
        vecs = np.vstack([v0, v1, v2, v3]).astype(np.float32)
        vecs /= np.linalg.norm(vecs, axis=1, keepdims=True)

        scry = base[[0]]
        mask = mg.dedup_against_scryfall(vecs, scry, threshold=0.90)
        self.assertEqual(mask.tolist(), [False, True, True, True])

        rem = vecs[mask]
        kept = mg.dedup_intra_card(rem, [(10,), (10,), (10,)], threshold=0.93)
        self.assertEqual(kept, [0, 2])

    def test_ympc_export_read_and_search_roundtrip(self):
        import numpy as np

        rng = np.random.default_rng(42)
        G = rng.normal(size=(90, 128)).astype(np.float32)
        G /= np.linalg.norm(G, axis=1, keepdims=True)
        cards = [[f"Card {i}", f"id-{i}", "set", str(i + 1)] for i in range(90)]
        blob, stats = mg.build_ympc_from_frames(
            model="gallery-20261106T183001884398Z/embed",
            cards=cards,
            frame_vectors={"modern": (G, list(range(90)))},
        )
        self.assertEqual(stats["output_rows"], 90)
        ympc = mg.read_ympc(blob)
        head, blocks = ympc
        self.assertEqual(head["count"], 90)
        self.assertGreaterEqual(blocks[0]["k"], 2)

        # Query row 17 using search_ympc_python across 3-frame input
        emb = np.zeros((3, 128), dtype=np.float32)
        emb[0] = G[17]
        hits = mg.search_ympc_python(ympc, emb, ["modern", "old", "extended"], top_k=3)
        self.assertEqual(hits[0]["name"], "Card 17")
        self.assertGreater(hits[0]["score"], 0.90)

        # Cross-check exact Python bytes against web/src/scanner/mpcGallery.ts when Node supports TS stripping.
        node_bin = shutil.which("node")
        if node_bin:
            probe = subprocess.run([node_bin, "--help"], capture_output=True, text=True)
            if "--experimental-strip-types" not in probe.stdout:
                self.skipTest("Node does not support --experimental-strip-types")
            with tempfile.NamedTemporaryFile(suffix=".ympc") as tmp:
                tmp.write(blob)
                tmp.flush()
                ts_path = LAB.parent / "web" / "src" / "scanner" / "mpcGallery.ts"
                script = (
                    "import fs from 'node:fs';"
                    f"import {{ readMpcGallery, searchMpcGallery }} from {json.dumps(ts_path.as_uri())};"
                    f"const buf = new Uint8Array(fs.readFileSync({json.dumps(tmp.name)}));"
                    "const g = readMpcGallery(buf);"
                    "const e = new Float32Array(3 * 128);"
                    f"e.set({json.dumps([float(x) for x in G[17]])}, 0);"
                    "const hits = searchMpcGallery(g, e, ['modern', 'old', 'extended'], 3);"
                    "if (hits[0]?.name !== 'Card 17' || !(hits[0].score > 0.9)) { console.error(hits); process.exit(2); }"
                )
                proc = subprocess.run(
                    [node_bin, "--experimental-strip-types", "--input-type=module", "-e", script],
                    capture_output=True,
                    text=True,
                )
                self.assertEqual(proc.returncode, 0, proc.stderr)

    def test_read_ympc_rejects_corrupt_centroid_scale_penalty_and_duplicate_frame(self):
        import numpy as np

        def one_row_ympc(centroid0=1.0, scale_val=1.0 / 127.0, penalty_val=0.0, q0=127, dup_frame=False):
            dim = 4
            ivf = [{"frame": 0, "k": 1, "rows": 1}]
            if dup_frame:
                ivf.append({"frame": 0, "k": 1, "rows": 1})
            head = json.dumps(
                {
                    "version": 1,
                    "model": "test/embed",
                    "dim": dim,
                    "count": len(ivf),
                    "frame_names": ["modern", "old"],
                    "n_probe": 1,
                    "cards": [["Sol Ring", "sr-1", "c21", "263"]],
                    "ivf": ivf,
                }
            ).encode("utf-8")
            parts = [b"YMPC", struct.pack("<I", len(head)), head, b"\x00" * ((-(8 + len(head))) % 4)]
            for _ in ivf:
                c = struct.pack("<4f", centroid0, 0.0, 0.0, 0.0)
                off = struct.pack("<2I", 0, 1)
                cid = struct.pack("<I", 0)
                sc = struct.pack("<f", scale_val)
                pen = struct.pack("<f", penalty_val)
                q = struct.pack("<4b", q0, 0, 0, 0)
                blk = c + off + cid + sc + pen + q
                parts.append(blk + b"\x00" * ((-len(blk)) % 4))
            return b"".join(parts)

        mg.read_ympc(one_row_ympc())
        for kwargs in (
            {"centroid0": 5.0},
            {"scale_val": 1.0},
            {"penalty_val": -0.01},
            {"penalty_val": -2.0},
            {"q0": 0},
            {"dup_frame": True},
        ):
            with self.assertRaises(ValueError, msg=f"Should reject {kwargs}"):
                mg.read_ympc(one_row_ympc(**kwargs))

    def test_bundle_model_id_and_export_mismatch_rejection(self):
        import numpy as np

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            bdir = root / "bundle"
            bdir.mkdir()
            (bdir / "manifest.json").write_text(json.dumps({"version": "v-test", "constants": {"frame_names": ["modern"]}}))
            (bdir / "embed.onnx").write_bytes(b"fake-onnx-bytes")
            mid = mg.bundle_model_id(bdir)
            self.assertEqual(mid, f"v-test/embed:{hashlib.sha256(b'fake-onnx-bytes').hexdigest()[:16]}")

            wdir = root / "work"
            conn = mg.open_work_db(wdir)
            vec = np.zeros(mg.DIM, dtype="<f2")
            vec[0] = np.float16(1.0)
            conn.execute(
                "INSERT INTO cards VALUES ('Sol Ring', 'oid', 'sid', 'c21', '263', 0, 1, 'now')"
            )
            conn.execute(
                "INSERT INTO images VALUES ('drive123456789012345678', 'modern', 'Sol Ring', '', '', '[]', 0, 0, ?, NULL, 0, NULL, NULL, 'now')",
                (vec.tobytes(),),
            )
            conn.commit()
            conn.close()

            g_arr = np.zeros((1, mg.DIM), dtype=np.float32)
            g_arr[0, 1] = 1.0
            fake_gallery = (
                "v-test/embed",
                {"modern": g_arr},
                g_arr,
                np.array([0], dtype=np.int64),
                np.array([0.0], dtype=np.float32),
                ["Dummy"],
                {"version": "v-test", "constants": {"frame_names": ["modern"]}},
            )
            ns = type(
                "Args",
                (),
                {
                    "work_dir": str(wdir),
                    "bundle_dir": str(bdir),
                    "out_dir": str(root / "out"),
                    "publish": False,
                    "max_per_card": 12,
                    "max_bytes": 32_000_000,
                    "validate_db": None,
                    "samples_dir": None,
                    "max_samples": 300,
                    "query_model": None,
                },
            )()
            with mock.patch.object(mg, "load_scryfall_gallery", return_value=fake_gallery):
                with self.assertRaises(SystemExit):
                    mg.cmd_export(ns)

    def test_compute_hub_penalties_excludes_same_card_and_is_non_negative(self):
        import numpy as np

        rng = np.random.default_rng(9)
        shared_dir = np.zeros(mg.DIM, dtype=np.float32)
        shared_dir[0] = 1.0
        vecs = []
        cids = []
        # Card 0 has 12 versions all clustering in the same region; cards 1..3 are orthogonal/distinct.
        for _ in range(12):
            v = shared_dir + 0.02 * rng.normal(size=mg.DIM).astype(np.float32)
            vecs.append(v / np.linalg.norm(v))
            cids.append(0)
        for cid in (1, 2, 3):
            v = np.zeros(mg.DIM, dtype=np.float32)
            v[cid] = 1.0
            vecs.append(v)
            cids.append(cid)
        pen = mg.compute_hub_penalties(np.vstack(vecs), card_ids=cids, k=5)
        self.assertTrue(bool(np.all(pen >= 0.0)))
        # Card 0 rows have orthogonal neighbors outside card 0, so their penalty stays 0 despite 12 self versions.
        self.assertAlmostEqual(float(pen[0]), 0.0, places=5)

    def test_build_ympc_enforces_max_per_card_and_max_bytes(self):
        import numpy as np

        rng = np.random.default_rng(11)
        # 20 distinct directions for card 0 + 1 direction each for cards 1..5
        G = rng.normal(size=(25, mg.DIM)).astype(np.float32)
        G /= np.linalg.norm(G, axis=1, keepdims=True)
        cards = [[f"Card {i}", f"id-{i}", "set", str(i + 1)] for i in range(6)]
        cids = [0] * 20 + [1, 2, 3, 4, 5]
        blob, stats = mg.build_ympc_from_frames(
            model="test/embed",
            cards=cards,
            frame_vectors={"modern": (G, cids)},
            intra_card_dedup_floor=0.99,
            max_per_card=4,
            max_bytes=16_000,
        )
        self.assertLessEqual(len(blob), 16_000)
        self.assertEqual(stats["output_rows"], 9)
        self.assertGreaterEqual(stats["dropped_cap"], 16)


if __name__ == "__main__":
    unittest.main()
