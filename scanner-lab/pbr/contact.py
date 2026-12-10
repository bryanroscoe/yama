"""A contact sheet of the renderer's looks, for checking it by eye.

    python -m pbr.contact OUT.jpg --plain A.jpg --dark B.jpg --traditional C.jpg --surge D.jpg --etched E.jpg

Each tile is one capture with its true card corners (green) and sleeve corners (cyan) drawn on, and the
224 px whole-card crop beside it: bare, glossy sleeve lamp glare, matte sleeve haze, traditional foil, surge
foil at 35 degrees, etched foil, a steep 3D angle, and a card on a pile with another across it. Use public
card images (Scryfall's), never people's scan photos; keep the sheet out of the repository.
"""
from __future__ import annotations

import argparse

import cv2
import numpy as np

from .render import pick_device, render_batch

TILES = [
    ("bare card", "plain", {"foil": "none", "sleeve": "bare", "pitch": 8, "yaw": -4, "roll": 3, "pile_count": 0, "pile_over": False,
                            "finger": False, "background": "wood", "room": "home", "fill": 0.7}),
    ("glossy sleeve, lamp glare", "plain", {"foil": "none", "sleeve": "glossy", "pitch": 4, "roll": -8, "room": "home",
                                            "occ_dark": 0.3, "coat_rough": 0.01,
                                           "pile_count": 0, "pile_over": False, "finger": False, "background": "playmat", "fill": 0.6}),
    ("matte sleeve haze", "dark", {"foil": "none", "sleeve": "matte", "pitch": -6, "roll": 5, "room": "desk", "veil": 0.16,
                                   "sparkle": 1.2, "coat_rough": 0.15,
                                   "pile_count": 0, "pile_over": False, "finger": False, "background": "granite", "fill": 0.72}),
    ("traditional foil", "traditional", {"foil": "traditional", "sleeve": "bare", "pitch": 18, "roll": 4, "room": "desk",
                                         "pile_count": 0, "pile_over": False, "finger": False, "background": "paper", "fill": 0.72}),
    ("surge foil, 35 deg tilt", "surge", {"foil": "surge", "sleeve": "bare", "pitch": 35, "roll": 2, "room": "home",
                                          "pile_count": 0, "pile_over": False, "finger": False, "background": "playmat", "fill": 0.72}),
    ("etched foil", "etched", {"foil": "etched", "sleeve": "bare", "pitch": -14, "yaw": 10, "roll": -6, "room": "desk",
                               "pile_count": 0, "pile_over": False, "finger": False, "background": "wood", "fill": 0.72}),
    ("steep 3D angle, curl", "plain", {"foil": "none", "sleeve": "glossy", "pitch": 50, "yaw": 24, "roll": -20,
                                       "curl": 0.003, "pile_count": 0, "pile_over": False, "finger": False, "background": "deckbox", "fill": 0.6}),
    ("pile, card across, finger", "dark", {"foil": "none", "sleeve": "matte", "pitch": 6, "pile_count": 5,
                                           "pile_over": True, "finger": True, "background": "granite", "fill": 0.5}),
]


def draw(scene, quad, colour):
    q = np.round(quad * 4).astype(np.int32)
    cv2.polylines(scene, [q], True, colour, 1, cv2.LINE_AA, shift=2)
    cv2.circle(scene, tuple(int(v) for v in np.round(quad[0])), 4, colour, -1, cv2.LINE_AA)


def main(argv=None):
    ap = argparse.ArgumentParser(prog="python -m pbr.contact")
    ap.add_argument("out")
    for k in ("plain", "dark", "traditional", "surge", "etched"):
        ap.add_argument(f"--{k}", required=True, help=f"the card image for the {k} tiles")
    ap.add_argument("--device", default="auto")
    ap.add_argument("--seed", type=int, default=3)
    ap.add_argument("--level", type=float, default=0.6)
    a = ap.parse_args(argv)
    imgs = {k: cv2.cvtColor(cv2.imread(getattr(a, k)), cv2.COLOR_BGR2RGB) for k in ("plain", "dark", "traditional", "surge", "etched")}
    cards = [imgs[t[1]] for t in TILES]
    r = render_batch(cards, seed=a.seed, device=pick_device(a.device), size=(853, 640), level=a.level,
                     overrides=[t[2] for t in TILES])
    tiles = []
    for k, (label, _, _) in enumerate(TILES):
        sc = r.scene[k].copy()
        if r.meta[k]["sleeve"] != "bare":
            draw(sc, r.sleeve_quad[k], (0, 220, 255))
        draw(sc, r.card_quad[k], (0, 255, 0))
        crop = cv2.resize(r.crop[k], (224, 224))
        side = np.full((sc.shape[0], 240, 3), 24, np.uint8)
        side[8:232, 8:232] = crop
        tile = np.concatenate([sc, side], 1)
        cv2.rectangle(tile, (0, 0), (tile.shape[1], 34), (0, 0, 0), -1)
        cv2.putText(tile, label, (10, 24), cv2.FONT_HERSHEY_SIMPLEX, 0.75, (255, 255, 255), 2, cv2.LINE_AA)
        tiles.append(tile)
    rows = [np.concatenate(tiles[i:i + 4], 1) for i in range(0, len(tiles), 4)]
    sheet = np.concatenate(rows, 0)
    cv2.imwrite(a.out, cv2.cvtColor(sheet, cv2.COLOR_RGB2BGR), [cv2.IMWRITE_JPEG_QUALITY, 90])
    print(f"wrote {a.out} ({sheet.shape[1]}x{sheet.shape[0]})")


if __name__ == "__main__":
    main()
