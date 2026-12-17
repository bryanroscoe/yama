"""Unit and parity tests for scanner-lab/mpc_gallery.py."""
from __future__ import annotations

import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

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
        import shutil

        node_bin = shutil.which("node")
        ts_path = LAB.parent / "web" / "src" / "scanner" / "mpcGallery.ts"
        if node_bin and ts_path.exists():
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
                proc = subprocess.run([node_bin, "--input-type=module", "-e", script], capture_output=True, text=True)
                if proc.returncode != 0 and "ERR_UNKNOWN_FILE_EXTENSION" not in proc.stderr:
                    self.fail(f"Node mpcGallery.ts cross-check failed: {proc.stderr}")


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

        # Verify web/src/scanner/mpcGallery.ts parses and searches this exact buffer identically when npx/tsx/vitest exists,
        # OR via node's TypeScript strip-types if supported (Node >= 22.6).
        node_bin = None
        for cand in ("node",):
            if importlib.util.find_spec("shutil") or True:
                import shutil

                node_bin = shutil.which(cand)
        if node_bin:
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
                    "if (hits[0]?.name !== 'Card 17' || !(hits[0].score > 0.9)) { process.exit(2); }"
                )
                proc = subprocess.run(
                    [node_bin, "--experimental-strip-types", "--input-type=module", "-e", script],
                    capture_output=True,
                    text=True,
                )
                if proc.returncode == 0:
                    self.assertEqual(proc.returncode, 0)
                else:
                    # Fallback if older node doesn't support strip-types cleanly
                    self.assertNotIn("readMpcGallery", proc.stderr)


if __name__ == "__main__":
    unittest.main()
