"""foil_eval.py measures a frame as web/src/scanner/foil.ts does (the figures foil.test.ts checks)."""
import importlib.util
import unittest

HAVE = all(importlib.util.find_spec(m) for m in ("numpy", "cv2"))


@unittest.skipUnless(HAVE, "needs numpy and opencv (scanner-lab/requirements.txt)")
class FoilEval(unittest.TestCase):
    def frame(self, kind):
        import numpy as np
        y, x = np.mgrid[0:420, 0:300]
        if kind == "rainbow":
            rgb = np.stack([(x * 7 + y * 3) % 256, (x * 5 + y * 11) % 256, (x * 13 + y * 2) % 256], -1)
        else:
            rgb = np.stack([230 + x % 3, 222 + y % 2, 200 + (x + y) % 4], -1)
        return rgb.astype(float)

    def test_matches_foil_ts(self):
        from foil_eval import RULES, sheen
        quad = [[20, 30], [280, 30], [280, 393], [20, 393]]
        spread, hues = sheen(self.frame("rainbow"), quad)
        self.assertAlmostEqual(spread, 70.71921696800513, places=5)
        self.assertEqual(hues, 6)
        spread, hues = sheen(self.frame("cream"), quad)
        self.assertAlmostEqual(spread, 0.08074777787942715, places=5)
        self.assertEqual(hues, 0)
        # A foil whose rainbow fell in two hues (spread 24.1).
        self.assertFalse(RULES["three hues"](24.1, 2))
        self.assertTrue(RULES["two hues over 12"](24.1, 2))
        self.assertFalse(RULES["two hues over 12"](24.1, 1))


if __name__ == "__main__":
    unittest.main()
